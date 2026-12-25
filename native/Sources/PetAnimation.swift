import Foundation

/// 动画内核：纯逻辑、无 AppKit，可在 `npm run test:swift` 里直接验证。
///
/// 负责：
///   1. **状态层**：六个耐久状态之一，决定播放哪段序列帧/静图；
///   2. **脉冲层**：一次性的庆祝/报错，ttl 到期自动回落到状态；
///   3. **浮层**：互动动作（摸头/戳一下/投喂/夸夸…）或试播预览，优先级最高；
///   4. **加权无放回洗牌袋**：全量已启用动画、各状态与各互动均按 `weight` 无放回轮播，
///      每轮 100% 覆盖全部启用片段后再重洗，且尽量避开当前正在播的片段；
///   5. **多状态定时轮换**：在 IDLE / THINKING / WORKING / WAITING 耐久状态停留超间隔时自动换图；
///   6. **循环模式**：支持 `loop`（循环）、`pingpong`（往返）、`once`（播完停末帧）；
///   7. **热切换形象**：`replaceManifest(_:)` 保留当前状态、气泡文案与未读通知，并重置洗牌袋。
final class PetAnimation {
    /// 完成通知：**独立于状态气泡**的一层。
    struct Notice: Equatable {
        let id: String
        let project: String
        let state: PetState
        let title: String
        let detail: String
        let action: String?
        let sessionId: String?

        var clickAction: NoticeClick {
            if let sessionId, !sessionId.isEmpty { return .openSession(sessionId) }
            return .dismiss
        }
    }

    enum NoticeClick: Equatable {
        case openSession(String)
        case dismiss
    }

    struct Frame {
        let file: String
        let root: URL
        /// 内容顶边（气泡据此贴合）。
        let top: CGFloat

        var cacheKey: String { "\(root.standardizedFileURL.path)\u{1}\(file)" }
    }

    /// 自动互动（自己找点事做）载荷：带出具体片段 `clip` 与归属互动 `action`（纯状态片段为 `"auto"`）。
    struct AutoInteraction: Equatable {
        let action: String
        let clip: String?
    }

    private struct Layer {
        let clipName: String
        let message: String?
        let deadlineMs: Int
    }

    /// 加权无放回洗牌袋：按 `weight` 抽取，每轮无重复覆盖 100% 候选后再重洗，
    /// 且在不丢弃袋内待播项的前提下尽量避开当前正在播的片段。
    private struct WeightedShuffleBag {
        private var remaining: [String] = []

        mutating func reset() {
            remaining.removeAll()
        }

        mutating func draw(
            from candidates: [String],
            avoiding avoided: Set<String> = [],
            secondaryAvoid: Set<String> = [],
            weightOf: (String) -> Double,
            random: () -> Double
        ) -> String? {
            guard !candidates.isEmpty else {
                remaining.removeAll()
                return nil
            }
            if candidates.count == 1 {
                remaining.removeAll()
                return candidates[0]
            }

            let validSet = Set(candidates)
            remaining = remaining.filter { validSet.contains($0) }
            if remaining.isEmpty {
                remaining = candidates
            }

            // 优先同时避开 avoided 与 secondaryAvoid；无可用项时退到仅避开 avoided；
            // 若袋中仅剩当前片段则直接抽出，保证一轮严格清袋、100% 覆盖不漏项。
            let combinedAvoid = avoided.union(secondaryAvoid)
            var eligibleIndices = remaining.indices.filter { !combinedAvoid.contains(remaining[$0]) }
            if eligibleIndices.isEmpty && !avoided.isEmpty {
                eligibleIndices = remaining.indices.filter { !avoided.contains(remaining[$0]) }
            }
            if eligibleIndices.isEmpty {
                eligibleIndices = Array(remaining.indices)
            }

            let pickedIndex: Int
            if eligibleIndices.count == 1 {
                pickedIndex = eligibleIndices[0]
            } else {
                var total = 0.0
                for idx in eligibleIndices {
                    total += max(0.01, weightOf(remaining[idx]))
                }
                let r = min(max(0.0, random()), 0.999999999)
                let target = r * total
                var acc = 0.0
                var chosen = eligibleIndices.last!
                for idx in eligibleIndices {
                    acc += max(0.01, weightOf(remaining[idx]))
                    if target < acc {
                        chosen = idx
                        break
                    }
                }
                pickedIndex = chosen
            }

            return remaining.remove(at: pickedIndex)
        }
    }

    private(set) var manifest: PetManifest
    /// 可注入的随机源：测试里固定住，行为可复现。
    private let random: () -> Double

    private(set) var state: PetState = .idle
    private(set) var stateMessage: String = ""
    private(set) var stateDetail: String = ""

    private var pulse: Layer?
    private var overlay: Layer?
    private(set) var clipName: String
    /// 序列帧播放位置（静图 clip 永远停在 0）
    private var frameIndex = 0
    /// pingpong 往返方向：+1 正向，-1 反向
    private var frameDirection = 1
    private var frameElapsedMs = 0

    /// 完成通知（最新的在最前）
    private(set) var notices: [Notice] = []
    var maxNotices: Int = 3
    private var droppedNoticeIds: [String] = []
    var noticeTtlMs: Int = 20 * 60 * 1000
    private var noticeAgeMs: [String: Int] = [:]

    /// 耐久状态定时换图间隔（毫秒；保留属性名兼容既有测试）；<=0 表示不换。
    var idleRotateMs: Int = 60000
    private static let rotatableStates: Set<PetState> = [.idle, .thinking, .working, .waiting]
    private var rotateAccumulatorMs = 0
    private var lastUsedByState: [PetState: String] = [:]
    private var lastUsedByAction: [String: String] = [:]
    private var lastAutoClip: String?
    private var stateBags: [PetState: WeightedShuffleBag] = [:]
    private var actionBags: [String: WeightedShuffleBag] = [:]
    private var allClipsBag = WeightedShuffleBag()

    // MARK: - 自动互动（自己找点事做）

    var autoInteractMs: Int = 10_000
    var autoInteractChance: Double = 0.3
    static let autoInteractActions = ["feed", "praise", "pat", "poke"]
    private static let knownActions: Set<String> = ["pat", "poke", "feed", "praise"]
    private(set) var dwellMs = 0
    private var pendingAutoInteraction: AutoInteraction?

    /// 取出待上报的自动互动载荷（含 `action` 与精确 `clip`）。
    func takeAutoInteractionPayload() -> AutoInteraction? {
        defer { pendingAutoInteraction = nil }
        return pendingAutoInteraction
    }

    /// 向后兼容旧调用方：仅取自动互动的 `action` 字符串。
    func takeAutoInteraction() -> String? {
        takeAutoInteractionPayload()?.action
    }

    /// 模拟时钟（毫秒）：脉冲/浮层的到期都以它为准，`advance` 是唯一的推进者。
    private var clockMs = 0

    init(manifest: PetManifest, random: @escaping () -> Double = { Double.random(in: 0..<1) }) {
        self.manifest = manifest
        self.random = random
        self.clipName = manifest.variants(forState: .idle).first ?? ""
    }

    /// 热切换形象清单：保留当前耐久状态、气泡文案与未读通知，立即重置洗牌袋并切换到新形象素材。
    func replaceManifest(_ newManifest: PetManifest) {
        manifest = newManifest
        lastUsedByState.removeAll()
        lastUsedByAction.removeAll()
        lastAutoClip = nil
        stateBags.removeAll()
        actionBags.removeAll()
        allClipsBag.reset()
        pendingAutoInteraction = nil
        overlay = nil
        pulse = nil
        rotateAccumulatorMs = 0
        frameIndex = 0
        frameDirection = 1
        frameElapsedMs = 0
        clipName = ""
        _ = pickVariant(forState: state)
    }

    // MARK: - 完成通知

    @discardableResult
    func applyNotice(id: String, project: String, state: PetState, title: String, detail: String,
                     action: String? = nil, sessionId: String? = nil) -> Bool {
        guard !id.isEmpty else { return false }
        notices.removeAll { $0.id == id }
        notices.insert(Notice(id: id, project: project, state: state, title: title, detail: detail,
                              action: action, sessionId: sessionId), at: 0)
        noticeAgeMs[id] = 0
        if notices.count > maxNotices {
            for dropped in notices.suffix(from: maxNotices) {
                noticeAgeMs[dropped.id] = nil
                droppedNoticeIds.append(dropped.id)
            }
            notices = Array(notices.prefix(maxNotices))
        }
        return true
    }

    func takeDroppedNoticeIds() -> [String] {
        defer { droppedNoticeIds = [] }
        return droppedNoticeIds
    }

    @discardableResult
    func clearNotices(id: String? = nil, project: String? = nil) -> Bool {
        let before = notices.count
        if let id, !id.isEmpty {
            notices.removeAll { $0.id == id }
        } else if let project, !project.isEmpty {
            notices.removeAll { $0.project == project }
        } else {
            notices.removeAll()
        }
        for id in noticeAgeMs.keys where !notices.contains(where: { $0.id == id }) {
            noticeAgeMs[id] = nil
        }
        return notices.count != before
    }

    private func expireNotices(elapsedMs: Int) -> Bool {
        guard noticeTtlMs > 0, !notices.isEmpty, elapsedMs > 0 else { return false }
        var expired: [String] = []
        for notice in notices {
            let age = (noticeAgeMs[notice.id] ?? 0) + elapsedMs
            noticeAgeMs[notice.id] = age
            if age > noticeTtlMs { expired.append(notice.id) }
        }
        guard !expired.isEmpty else { return false }
        for id in expired { noticeAgeMs[id] = nil }
        notices.removeAll { expired.contains($0.id) }
        droppedNoticeIds.append(contentsOf: expired)
        return true
    }

    // MARK: - 状态变更

    func applyState(_ state: PetState, message: String?, detail: String?) {
        let changed = self.state != state
        self.state = state
        if let message { stateMessage = message }
        if let detail { stateDetail = detail }
        pulse = nil
        if changed {
            dwellMs = 0
            rotateAccumulatorMs = 0
        }
        guard overlay == nil else { return }
        if changed || clipName.isEmpty {
            _ = pickVariant(forState: state)
        }
    }

    func applyPulse(state: PetState, ttlMs: Int, message: String?, resumeState: PetState?) {
        guard ttlMs > 0 else { return }
        if let resumeState {
            if resumeState != self.state {
                dwellMs = 0
                rotateAccumulatorMs = 0
            }
            self.state = resumeState
        }
        guard let chosen = pickVariant(forState: state, adopt: false) else { return }
        pulse = Layer(clipName: chosen, message: message, deadlineMs: clockMs + ttlMs)
        setClip(chosen)
    }

    func applyOverlay(clip: String? = nil, action: String? = nil, message: String?, ttlMs: Int) {
        guard ttlMs > 0 else { return }
        let chosen: String?
        if let clip, manifest.clip(clip) != nil {
            // 显式指定 clip（设置页「试播」或 autoInteract 精确片段）：直接播放
            chosen = clip
        } else if let action {
            let actionCandidates = manifest.variants(forAction: action)
            if !actionCandidates.isEmpty {
                chosen = pickVariant(forAction: action, candidates: actionCandidates)
            } else if Self.knownActions.contains(action) {
                // 自定义形象缺省某互动动作时自动回落到该形象 IDLE，不静默丢弃互动
                chosen = pickVariant(forState: .idle, adopt: false)
            } else {
                chosen = nil
            }
        } else {
            chosen = nil
        }
        guard let chosen else { return }
        overlay = Layer(clipName: chosen, message: message, deadlineMs: clockMs + ttlMs)
        setClip(chosen)
    }

    /// 时间推进：序列帧播放（loop / pingpong / once）+ 到期回落 + 多状态定时换图。
    /// 返回 true 表示画面发生了变化（需要重绘）。
    @discardableResult
    func advance(elapsedMs: Int) -> Bool {
        if elapsedMs > 0 { clockMs += elapsedMs }
        var dirty = false
        if expireNotices(elapsedMs: elapsedMs) { dirty = true }
        accumulateAutoInteraction(elapsedMs)

        if let clip = currentClip, clip.isAnimated, clip.frameMs > 0, elapsedMs > 0 {
            frameElapsedMs += elapsedMs
            let count = clip.frames.count
            while frameElapsedMs >= clip.frameMs {
                frameElapsedMs -= clip.frameMs
                switch clip.loopMode {
                case .loop:
                    frameIndex = (frameIndex + 1) % count
                    dirty = true
                case .once:
                    if frameIndex + 1 < count {
                        frameIndex += 1
                        dirty = true
                    } else {
                        frameIndex = count - 1
                        frameElapsedMs = 0
                        return finalizeLayers(elapsedMs: elapsedMs, dirty: dirty)
                    }
                case .pingpong:
                    let next = frameIndex + frameDirection
                    if next >= count {
                        frameDirection = -1
                        frameIndex = max(0, count - 2)
                    } else if next < 0 {
                        frameDirection = 1
                        frameIndex = min(count - 1, 1)
                    } else {
                        frameIndex = next
                    }
                    dirty = true
                }
            }
        }

        return finalizeLayers(elapsedMs: elapsedMs, dirty: dirty)
    }

    /// 当前是否处于可定时轮换的耐久状态（无浮层/脉冲、开启轮换、状态支持轮换且至少有 2 段启用素材）。
    private var canRotateCurrentState: Bool {
        overlay == nil && pulse == nil && idleRotateMs > 0
            && Self.rotatableStates.contains(state)
            && manifest.variants(forState: state).count > 1
    }

    private func finalizeLayers(elapsedMs: Int, dirty initialDirty: Bool) -> Bool {
        var dirty = initialDirty
        var layerExpired = false
        if let layer = overlay, clockMs >= layer.deadlineMs {
            overlay = nil
            layerExpired = true
            rotateAccumulatorMs = 0
            if let pulse {
                setClip(pulse.clipName)
            } else if let next = pickVariant(forState: state, adopt: false) {
                setClip(next)
            }
            dirty = true
        }
        if let layer = pulse, clockMs >= layer.deadlineMs {
            pulse = nil
            layerExpired = true
            rotateAccumulatorMs = 0
            if overlay == nil, let next = pickVariant(forState: state, adopt: false) {
                setClip(next)
                dirty = true
            }
        }

        if !layerExpired, canRotateCurrentState, elapsedMs > 0 {
            rotateAccumulatorMs += elapsedMs
            if rotateAccumulatorMs >= idleRotateMs {
                rotateAccumulatorMs = 0
                if let next = pickVariant(forState: state, adopt: false), next != clipName {
                    setClip(next)
                    dirty = true
                }
            }
        }
        return dirty
    }

    /// 距离「画面下一次真的会变」还有多少毫秒；没有任何待办事件时返回 nil。
    func nextEventMs() -> Int? {
        var candidates: [Int] = []

        if let clip = currentClip, clip.isAnimated, clip.frameMs > 0,
           clip.loopMode != .once || frameIndex + 1 < clip.frames.count {
            candidates.append(clip.frameMs - frameElapsedMs)
        }

        if let overlay { candidates.append(overlay.deadlineMs - clockMs) }
        if let pulse { candidates.append(pulse.deadlineMs - clockMs) }

        if noticeTtlMs > 0, !notices.isEmpty {
            let oldestAge = notices.map { noticeAgeMs[$0.id] ?? 0 }.max() ?? 0
            candidates.append(noticeTtlMs - oldestAge)
        }

        if canRotateCurrentState {
            candidates.append(idleRotateMs - rotateAccumulatorMs)
        }

        if autoInteractMs > 0, pendingAutoInteraction == nil {
            candidates.append(autoInteractMs - dwellMs)
        }

        return candidates.map { max(0, $0) }.min()
    }

    // MARK: - 输出

    var currentClip: PetManifest.Clip? { manifest.clip(clipName) }

    var currentFrame: Frame? {
        guard let clip = currentClip else { return nil }
        if clip.isAnimated {
            let index = min(max(frameIndex, 0), clip.frames.count - 1)
            return Frame(file: clip.frames[index], root: clip.root, top: clip.top)
        }
        return Frame(file: clip.file, root: clip.root, top: clip.top)
    }

    /// 预读下一帧（只对序列帧有意义）。
    var nextFrameFile: String? {
        guard let clip = currentClip, clip.isAnimated else { return nil }
        let count = clip.frames.count
        let nextIndex: Int
        switch clip.loopMode {
        case .loop:
            nextIndex = (frameIndex + 1) % count
        case .once:
            nextIndex = min(count - 1, frameIndex + 1)
        case .pingpong:
            let step = frameIndex + frameDirection
            if step >= count { nextIndex = max(0, count - 2) }
            else if step < 0 { nextIndex = min(count - 1, 1) }
            else { nextIndex = step }
        }
        return clip.frames[nextIndex]
    }

    var nextFrameRoot: URL? {
        currentClip?.root
    }

    /// 气泡第一行：浮层 > 脉冲 > 耐久状态。
    var bubbleMessage: String? {
        if let overlay, let message = overlay.message, !message.isEmpty { return message }
        if let pulse, let message = pulse.message, !message.isEmpty { return message }
        return stateMessage.isEmpty ? nil : stateMessage
    }

    /// 气泡第二行：项目 / 并行摘要。
    var bubbleDetail: String? {
        stateDetail.isEmpty ? nil : stateDetail
    }

    var accessibilitySummary: String {
        var parts = [state.label]
        if let message = bubbleMessage { parts.append(message) }
        if let detail = bubbleDetail { parts.append(detail) }
        return parts.joined(separator: "，")
    }

    // MARK: - 内部

    private func accumulateAutoInteraction(_ elapsedMs: Int) {
        guard elapsedMs > 0, autoInteractMs > 0 else { return }
        dwellMs += elapsedMs
        while dwellMs >= autoInteractMs {
            dwellMs -= autoInteractMs
            if overlay != nil || pendingAutoInteraction != nil { continue }
            guard random() < autoInteractChance else { continue }
            let pool = manifest.enabledClipNames
            guard !pool.isEmpty else { continue }
            guard let chosenClip = allClipsBag.draw(
                from: pool,
                avoiding: clipName.isEmpty ? [] : [clipName],
                secondaryAvoid: lastAutoClip.map { [$0] } ?? [],
                weightOf: { self.manifest.clip($0)?.weight ?? 1.0 },
                random: random
            ) else { continue }
            lastAutoClip = chosenClip
            let matchedAction = actionForClip(chosenClip)
            pendingAutoInteraction = AutoInteraction(action: matchedAction ?? "auto", clip: chosenClip)
        }
    }

    /// 查询某片段是否归属于某个已知互动动作（pat / poke / feed / praise）。
    private func actionForClip(_ name: String) -> String? {
        for action in Self.autoInteractActions {
            if manifest.variants(forAction: action).contains(name) {
                return action
            }
        }
        return nil
    }

    /// 从某个状态的加权洗牌袋里抽取一段（无放回轮播，尽量避开当前与上次该状态用过的）。
    @discardableResult
    private func pickVariant(forState state: PetState, adopt: Bool = true) -> String? {
        let variants = manifest.variants(forState: state)
        guard !variants.isEmpty else { return nil }
        guard variants.count > 1 else {
            lastUsedByState[state] = variants[0]
            if adopt { setClip(variants[0]) }
            return variants[0]
        }
        var bag = stateBags[state] ?? WeightedShuffleBag()
        let chosen = bag.draw(
            from: variants,
            avoiding: clipName.isEmpty ? [] : [clipName],
            secondaryAvoid: lastUsedByState[state].map { [$0] } ?? [],
            weightOf: { self.manifest.clip($0)?.weight ?? 1.0 },
            random: random
        ) ?? variants[0]
        stateBags[state] = bag
        lastUsedByState[state] = chosen
        if adopt { setClip(chosen) }
        return chosen
    }

    /// 从某个互动动作的加权洗牌袋里抽取一段（无放回轮播，尽量避开该动作上次播过的）。
    private func pickVariant(forAction action: String, candidates: [String]) -> String? {
        guard !candidates.isEmpty else { return nil }
        guard candidates.count > 1 else {
            lastUsedByAction[action] = candidates[0]
            return candidates[0]
        }
        var bag = actionBags[action] ?? WeightedShuffleBag()
        let chosen = bag.draw(
            from: candidates,
            avoiding: lastUsedByAction[action].map { [$0] } ?? [],
            weightOf: { self.manifest.clip($0)?.weight ?? 1.0 },
            random: random
        ) ?? candidates[0]
        actionBags[action] = bag
        lastUsedByAction[action] = chosen
        return chosen
    }

    /// 换 clip：播放位置与往返方向归零（同一段再次触发也从头播）。
    private func setClip(_ name: String) {
        frameIndex = 0
        frameDirection = 1
        frameElapsedMs = 0
        clipName = name
    }
}
