import AppKit
import QuartzCore

/// 宠物控制器：把协议消息、动画内核、窗口与绘制缝在一起。
///
/// 线程模型：stdin 读取在后台队列，所有 UI 变更都回到主线程串行执行，
/// 因此动画状态只有一个写入者，不需要锁。
///
/// 几何算式在 PetMetrics（纯逻辑，可单测），协议编解码在 PetProtocol ——
/// 这里只保留"需要真的有个窗口"的部分：生命周期、绘制、菜单、协议分发。
/// 右键「切换形象 ▸」菜单项模型（由宿主 `skins` 协议下发）。
struct PetSkinMenuOption: Equatable {
    let id: String
    let name: String
    let builtin: Bool

    static func parseList(from message: [String: Any]) -> [PetSkinMenuOption] {
        guard let rawList = message["skins"] as? [[String: Any]] else { return [] }
        var seen: Set<String> = []
        var result: [PetSkinMenuOption] = []
        for item in rawList {
            guard let id = PetProtocol.stringValue(item["id"]), !seen.contains(id) else { continue }
            seen.insert(id)
            let name = PetProtocol.stringValue(item["name"]) ?? id
            let builtin = (item["builtin"] as? Bool) ?? (id == "builtin")
            result.append(PetSkinMenuOption(id: id, name: name, builtin: builtin))
        }
        return result
    }
}

final class PetController: NSObject {
    // MARK: - 依赖

    private var manifest: PetManifest
    private let animation: PetAnimation
    private var frames: FrameStore
    private let builtinManifestURL: URL?
    private var window: PetWindow?
    private let view = PetView(frame: .zero)
    private let layout: PetLayoutStore
    /// 输出通道：生产走 stdout，自检可以换成内存缓冲
    private let channel: PetOutbound

    // MARK: - 配置（可被 config 消息与原生菜单修改）

    private var bubbleTheme: BubbleTheme = .light
    private var scale: Double
    /// 记录用户是否显式调过缩放；未手动调过时允许采用新形象包的 `defaultScale`
    private var scaleCustomizedByUser: Bool
    private var bubbleEnabled: Bool
    private var reducedMotion: Bool
    private var soundEnabled: Bool
    /// 自动互动：自己找点事做（间隔秒数；开关关掉即等价于 0）
    private var autoInteract = true
    private var autoInteractSeconds = 10
    private var canvasSize: NSSize
    private var currentSkinId: String
    private var availableSkins: [PetSkinMenuOption] = []

    /// 当前几何参数（scale / 气泡开关 / 配色 / 通知条数 → 一份不可变快照）
    private var metrics: PetMetrics {
        PetMetrics(
            scale: scale,
            bubbleEnabled: bubbleEnabled,
            theme: bubbleTheme,
            band: manifest.bubbleBand,
            noticeCount: animation.notices.count
        )
    }

    // MARK: - 位置

    private var petX: Double
    private var petY: Double
    private(set) var isDragging = false

    // MARK: - 循环

    /// tick 的最短间隔。
    ///
    /// 内核可能报出 0 或 1（事件刚好到期），不设下限就会退化成忙循环。
    /// 8ms 远小于素材的最小帧间隔（manifest 里 frameMs 被夹到 >= 16），
    /// 所以正常运行下这个地板永远不会生效。
    private static let minTickMs = 8
    /// 完全没有待办事件时的巡检间隔。
    ///
    /// 1Hz 的唤醒成本约等于零，换来的是不必为"将来可能发生的每一种变化"各排一个定时器：
    /// 所有状态变更都会走 `apply(_:)`，那里会立刻重排 tick。
    private static let idleTickSeconds: TimeInterval = 1

    private var tickTimer: Timer?
    private var lastTickAt = CACurrentMediaTime()
    /// 会话不可见（锁屏 / 息屏 / 切换用户）
    private var sessionInactive = false
    /// 循环是否已停摆。停摆时不持有任何定时器。
    private var suspended = false
    private var workspaceObservers: [NSObjectProtocol] = []
    /// 我们自己把窗口收起来了（菜单「本次隐藏」/ 宿主 hide 命令）。
    ///
    /// 单独记一个标志，而不是去问 `panel.isVisible`：start() 里那次 orderFront
    /// 发生在 NSApp.run() 之前，那时 isVisible 还不一定翻了 true ——
    /// 按它判定会把循环永久停住。
    private var hiddenByRequest = false

    // MARK: - 文案

    /// 称呼：优先取形象包 `selfName`，未设置时退回宿主 hello 的 `label`。
    private var hostLabel = "宠物"
    private var selfName: String { manifest.selfName ?? hostLabel }
    private var bubbleMessage: String?
    /// 气泡第二行。**必须和 bubbleMessage 一起做快照**：窗口高度是按它们实测出来的，
    /// 只更新 message 会让高度停在旧值（测量与绘制同源，见 PetMetrics 的说明）。
    private var bubbleDetail: String?
    /// 上一次真正画出去的气泡签名（文案 + 明细）
    private var lastDrawnBubble: String?

    private var lastDrawnClip: String?
    private var lastDrawnFrame: String?
    private var needsFullRedraw = true
    /// 气泡实测尺寸的记忆化槽（见 measuredBubbleSize()）
    private var cachedBubbleSize: (key: String, size: NSSize)?
    /// 上一次重排窗口时的通知条数（用来发现"兜底过期"这种自己发生的变化）
    private var lastNoticeCount = 0
    /// 宿主下发的小助理多对话快照（用于右键快捷打开会话窗口 & 快速回复）
    private var assistantSessions: PetAssistantSessionsSnapshot = .empty
    /// 单击互动防抖计时器：给双击触发自动回复留出判定窗口，避免双击前先闪一次摸头/戳一下
    private var pendingSingleClick: DispatchWorkItem?

    init(
        manifest: PetManifest,
        root: URL,
        layout: PetLayoutStore,
        channel: PetOutbound = StdoutChannel(),
        builtinManifestURL: URL? = nil
    ) {
        self.manifest = manifest
        self.animation = PetAnimation(manifest: manifest)
        self.layout = layout
        self.channel = channel
        self.builtinManifestURL = builtinManifestURL
        self.canvasSize = manifest.canvas
        self.frames = FrameStore(root: root, baseSize: canvasSize.width)
        self.currentSkinId = manifest.id == "pack" ? "builtin" : manifest.id

        let saved = layout.load()
        self.scaleCustomizedByUser = saved?.scale != nil
        self.scale = PetConfigRules.scale(saved?.scale ?? manifest.defaultScale ?? PetLayoutSnapshot.defaultScale)
        self.bubbleEnabled = saved?.bubbleEnabled ?? true
        self.reducedMotion = saved?.reducedMotion ?? false
        self.soundEnabled = saved?.soundEnabled ?? false
        self.bubbleTheme = saved?.theme ?? .light
        let screen = NSScreen.main?.visibleFrame ?? PetMetrics.fallbackScreenFrame
        self.petX = saved?.x ?? (screen.maxX - canvasSize.width - 24)
        self.petY = saved?.y ?? (screen.minY + 24)

        super.init()
        view.controller = self
        view.setRenderMode(manifest.renderMode)
        animation.applyState(.idle, message: nil, detail: nil)
        // 先用内置默认值（10 秒 / 开）喂内核；宿主随后发来的 config 会覆盖它
        applyAutoInteract()
    }

    // MARK: - 生命周期

    func start() {
        // 初始尺寸走同一套计算（之前直接给 canvasSize，首帧会明显不对）
        window = PetWindow(size: windowSize(), origin: NSPoint(x: petX, y: petY))
        view.frame = NSRect(origin: .zero, size: canvasSize)
        window?.panel.contentView = view
        window?.panel.setAccessibilityLabel("DSH小助手")
        window?.show()
        // tick 的基准时间必须在窗口建好之后取：初始化与首个 tick 之间夹着
        // 素材解析、建窗、首帧解码，能差出几百毫秒甚至几秒 ——
        // 那段时间会被当成"已经过去"，第一帧直接跳格、通知也可能被瞬间判过期。
        lastTickAt = CACurrentMediaTime()
        observeSessionVisibility()
        refreshSuspension()
        // 首帧也要交给图层：它不走 draw(_:)，所以没有"第一次重绘"能顺带把它画出来
        refreshPetLayer()
        scheduleTick()
        emit(["kind": "ready"])
    }

    func stop(reason: String) {
        cancelPendingSingleClick()
        tickTimer?.invalidate()
        tickTimer = nil
        for observer in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
        }
        workspaceObservers.removeAll()
        window?.close()
        window = nil
        emit(["kind": "closed", "reason": reason])
    }

    // MARK: - 停摆（看不见的时候不烧 CPU）

    /// 锁屏 / 息屏 / 切换用户时整个循环停掉。
    ///
    /// 桌面宠物最常见的状态就是"没人在看它"，而旧实现无论看不看得见都满速跑。
    /// 停在 `NSWorkspace` 的会话通知上（而不是轮询）—— 这些事件本来就由系统广播。
    private func observeSessionVisibility() {
        let center = NSWorkspace.shared.notificationCenter
        let asleep: [Notification.Name] = [
            NSWorkspace.sessionDidResignActiveNotification,
            NSWorkspace.screensDidSleepNotification,
        ]
        let awake: [Notification.Name] = [
            NSWorkspace.sessionDidBecomeActiveNotification,
            NSWorkspace.screensDidWakeNotification,
        ]
        for name in asleep {
            workspaceObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.sessionInactive = true
                self?.refreshSuspension()
            })
        }
        for name in awake {
            workspaceObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.sessionInactive = false
                self?.refreshSuspension()
            })
        }
    }

    /// 重新判定该不该跑。
    ///
    /// 刻意**不**去问 AppKit "窗口可见吗"：`start()` 里那次 `orderFrontRegardless()`
    /// 发生在 `NSApp.run()` 之前，那一刻 `isVisible` 还不一定是 true ——
    /// 按它判定会把循环永久停住，宠物再也不动。窗口是不是在屏上，只有 AppKit 说了算，
    /// 而它没有"已上屏/已下屏"的通知（`NSWindowDidOrderOnScreenNotification` 在
    /// AppKit 里并不存在），所以这里只认两件我们自己确定的事：
    ///   ① 会话不可见（锁屏 / 息屏）；② 我们自己把窗口收起来了。
    private func refreshSuspension() {
        setSuspended(sessionInactive || hiddenByRequest)
    }

    private func setSuspended(_ value: Bool) {
        guard suspended != value else { return }
        suspended = value
        if value {
            tickTimer?.invalidate()
            tickTimer = nil
        } else {
            // 别把停摆的这段时间当成"已经过去"：否则一恢复就跳帧，通知还会被瞬间判过期
            //（与 start() 里首次取基准时间是同一个理由）
            lastTickAt = CACurrentMediaTime()
            scheduleTick()
        }
    }

    // MARK: - 心跳循环

    /// 排**一次** tick。
    ///
    /// 旧实现是固定重复定时器，间隔取帧间隔的一半（30ms/帧 → 每 15ms 一次，
    /// 每秒 66 次），其中一半以上的唤醒什么都没做，静图段也每秒白醒四次。
    /// 现在只在"内核说的下一个事件到点"时醒一次：序列帧段 = 1× 帧率，静图段 = 真有事件才醒。
    ///
    /// `fireNow` 给协议消息用：消息刚到、画面可能变了，早看一眼别等到下一个帧边界。
    private func scheduleTick(fireNow: Bool = false) {
        guard !suspended else { return }
        tickTimer?.invalidate()
        let interval = fireNow ? 0 : nextTickInterval()
        let timer = Timer(timeInterval: interval, repeats: false) { [weak self] _ in
            self?.tick()
        }
        // .common 模式：拖动窗口 / 打开菜单时 run loop 切到事件跟踪模式，
        // 普通 .default 模式的定时器会停，宠物就卡住了。
        RunLoop.main.add(timer, forMode: .common)
        tickTimer = timer
    }

    private func nextTickInterval() -> TimeInterval {
        guard let dueMs = animation.nextEventMs() else { return Self.idleTickSeconds }
        return max(Double(Self.minTickMs) / 1000, Double(dueMs) / 1000)
    }

    private func tick() {
        tickTimer?.invalidate()
        tickTimer = nil
        guard !suspended else { return }

        let now = CACurrentMediaTime()
        // 四舍五入而不是截断：一次性定时器正好卡在帧边界上时，
        // 截断会把不到 1ms 的差额算成"还差 1ms 不够翻帧"，于是白醒一次再排一次。
        let elapsedMs = Int(((now - lastTickAt) * 1000).rounded())
        lastTickAt = now
        // 返回值（"画面变了"）不再用来决定重绘：换帧走图层、状态变化走下面的
        // 片段/通知/气泡三处判断，各自都能独立说清自己为什么需要重绘。
        animation.advance(elapsedMs: elapsedMs)
        // 自己找点事做：状态维持够久、骰子也中了 —— 从全量启用动画洗牌袋抽下一段报给宿主。
        // 归属互动动作时带出 action + clip（宿主附俏皮台词）；纯状态片段上报 action="auto" + clip（宿主仅轻量播片段、不改任务气泡）。
        // 窗口收起来时不发：对着一个看不见的宠物演戏没有意义。
        if let auto = animation.takeAutoInteractionPayload(), window?.panel.isVisible == true {
            var payload: [String: Any] = ["kind": "interaction", "source": "auto", "action": auto.action]
            if let clip = auto.clip, !clip.isEmpty {
                payload["clip"] = clip
            }
            emit(payload)
        }
        // 本地过期/挤掉的通知要回报宿主，否则两边的"还挂着几条"永远对不上
        let dropped = animation.takeDroppedNoticeIds()
        if !dropped.isEmpty {
            emit(["kind": "interaction", "source": "notice", "action": "notice-dropped", "ids": dropped])
        }
        var petChanged = false
        if animation.clipName != lastDrawnClip {
            lastDrawnClip = animation.clipName
            resizeForCurrentClip()
            petChanged = true
        }
        if let frame = animation.currentFrame, frame.cacheKey != lastDrawnFrame {
            lastDrawnFrame = frame.cacheKey
            frames.prefetch(frame.file, in: frame.root)
            if let next = animation.nextFrameFile { frames.prefetch(next, in: animation.nextFrameRoot) }
            petChanged = true
        }
        // 换帧只动图层内容，不碰 view.needsDisplay —— 这正是省下那几毫秒的地方
        if petChanged { refreshPetLayer() }
        refreshBubble()
        // 通知条数变了（新增 / 被点掉 / 兜底过期）→ 窗口要向上长或缩，并且重绘。
        // 兜底过期走的是 advance()，原来这条路径从不重排窗口，通知带会一直占着高度。
        if animation.notices.count != lastNoticeCount {
            resizeWindow()
        }
        // 只有气泡/通知/窗口变化时才重绘（宠物本体已经交给图层了）。
        // lastDrawnBubble 在这里收敛：文案变了就重绘一次并记下，下一 tick 条件即为假
        //（之前 refreshBubble 把旧值记进 lastDrawnBubble，导致这个条件**永远为真**，
        //  每个 tick 都在强制重绘）。
        if needsFullRedraw || bubbleSignature != lastDrawnBubble {
            needsFullRedraw = false
            lastDrawnBubble = bubbleSignature
            view.needsDisplay = true
        }
        // 一次性定时器：每次醒完重新按"下一个事件"排下一次。
        // 换片段不再需要单独重排（旧实现要靠 tickIntervalIsStale 判断）。
        scheduleTick()
    }

    /// 气泡的签名：文案或明细任何一个变了，实测高度都会变 → 必须重排窗口并重绘。
    ///
    /// 旧实现只比 `bubbleMessage`，明细单独变化时窗口高度停在旧值 ——
    /// 第二行会被挤掉，或者底下多留一截空白。
    private var bubbleSignature: String? {
        guard let message = bubbleMessage, !message.isEmpty else { return nil }
        return message + "\u{1}" + (bubbleDetail ?? "")
    }

    // MARK: - 窗口与位置

    private func windowSize() -> NSSize {
        metrics.windowSize(
            clip: animation.currentClip,
            canvas: canvasSize,
            message: bubbleMessage,
            // 用本地快照而不是 animation.bubbleDetail：窗口是按这个值量出来的，
            // 绘制也必须读同一个值，否则测量与绘制会漂移。
            detail: bubbleDetail
        )
    }

    /// 换图时调整窗口：保持「底边中心」不动，只改尺寸 —— 宠物不会跳位置。
    private func resizeForCurrentClip() {
        guard let window else { return }
        let size = windowSize()
        let frame = window.panel.frame
        guard frame.size != size else { return }
        let originX = clampX(frame.midX - size.width / 2, width: size.width)
        let bottomY = frame.minY
        petX = Double(originX)
        petY = Double(bottomY)
        window.setFrame(origin: NSPoint(x: originX, y: bottomY), size: size)
        view.frame = NSRect(origin: .zero, size: size)
        // 视图尺寸变了 → 角色矩形也变了 → 图层要跟着挪
        refreshPetLayer()
    }

    /// 位置重排（气泡文案变化 / 通知增减时用）。
    private func resizeWindow() {
        let size = windowSize()
        petX = Double(clampX(CGFloat(petX), width: size.width))
        petY = Double(clampY(CGFloat(petY), height: size.height))
        window?.setFrame(origin: NSPoint(x: petX, y: petY), size: size)
        view.frame = NSRect(origin: .zero, size: size)
        lastNoticeCount = animation.notices.count
        needsFullRedraw = true
        refreshPetLayer()
    }

    /// 把 x 夹进"宠物完整可见"的范围。屏幕比窗口还窄时退回屏幕左边缘，
    /// 而不是算出比 minX 更小的值（那会把宠物整只推出屏幕）。
    private func clampX(_ value: CGFloat, width: CGFloat) -> CGFloat {
        let screen = screenVisibleFrame()
        let upper = max(screen.minX, screen.maxX - width)
        return min(max(value, screen.minX), upper)
    }

    private func clampY(_ value: CGFloat, height: CGFloat) -> CGFloat {
        let screen = screenVisibleFrame()
        let upper = max(screen.minY, screen.maxY - height)
        return min(max(value, screen.minY), upper)
    }

    /// 宠物所在的屏幕：优先"包含宠物当前位置的屏幕"，其次主屏。
    ///
    /// 不能用 `NSScreen.main`：对无边框非激活面板它可能返回 nil 或另一块屏，
    /// 于是"回到原位"会把宠物丢到屏幕外（实测 x=3168, y=-74）。
    private func screenVisibleFrame() -> NSRect {
        NSScreen.screens.first { $0.visibleFrame.contains(NSPoint(x: petX, y: petY)) }?.visibleFrame
            ?? NSScreen.main?.visibleFrame
            ?? PetMetrics.fallbackScreenFrame
    }

    /// 宠物所在的屏幕（按窗口相交判定，菜单/复位用）。
    private func currentScreen() -> NSScreen? {
        let frame = window?.panel.frame ?? .zero
        if frame.width > 0, let hit = NSScreen.screens.first(where: { $0.frame.intersects(frame) }) {
            return hit
        }
        return NSScreen.screens.first ?? NSScreen.main
    }

    /// 回到原位：当前屏幕的右下角、离边缘 24pt（菜单与宿主命令共用这一份实现）。
    /// 已经隐藏时也把窗口放回来 —— 否则「藏起来」就成了单向操作。
    private func resetToHomePosition() {
        window?.show()
        hiddenByRequest = false
        refreshSuspension()
        guard let screen = currentScreen() else { return }
        let visible = screen.visibleFrame
        let size = windowSize()
        let margin: CGFloat = 24
        let targetX = visible.maxX - size.width - margin
        let targetY = visible.minY + margin
        petX = Double(min(max(visible.minX, targetX), max(visible.minX, visible.maxX - size.width)))
        petY = Double(min(max(visible.minY, targetY), max(visible.minY, visible.maxY - size.height)))
        window?.setFrame(origin: NSPoint(x: petX, y: petY), size: size)
        needsFullRedraw = true
        persistLayout()
    }

    private func hidePet() {
        // 走 PetWindow.hide()：它会记下"用户主动藏的"，否则 keepFrontTimer
        // 两秒后就把窗口又顶上来了（「本次隐藏」等于没藏）。
        window?.hide()
        hiddenByRequest = true
        // 藏起来之后整个循环停摆 —— 旧实现仍然满速给一个没人看的窗口逐帧重绘。
        refreshSuspension()
    }

    /**
     把 DSH 应用本身带到前台。

     为什么必须由原生端做：**浏览器里的 JS 无权激活一个在后台的应用** ——
     macOS 的应用激活需要授权，而授权握在"用户刚刚点过的那个窗口"所属的进程手里，
     也就是这里（helper）。客户端那边只能 `window.focus()`，那只管应用内部的窗口。

     目标进程 = **父进程**：宿主插件跑在 DSH 的 Electron 主进程里，helper 由它 spawn
     （实测 helper 的 ppid 就是 Electron 主进程的 pid）。
     拿不到可激活的进程（headless / 父进程不是 GUI 应用）时安静跳过。
     */
    private func activateHostApp() {
        guard let host = NSRunningApplication(processIdentifier: getppid()) else { return }

        // ① 直接请求激活（macOS 14 起是协作式的：调用方在前台时才一定生效）
        if #available(macOS 14.0, *) {
            if host.activate() { return }
        } else if host.activate(options: [.activateAllWindows]) {
            return
        }

        // ② 兜底：交给 LaunchServices —— 等价于系统层面的"把这个 App 调到前台"
        //    （和点 Dock 图标同一套机制），不新建实例、只激活已在跑的那个。
        //
        //    为什么不只用 ①：宠物面板是 non-activating 的，点它**不会**让 helper 成为
        //    前台应用，所以 ① 可能被系统按协作规则拒绝；LaunchServices 这条路不依赖
        //    调用方是否在前台。
        guard let url = host.bundleURL else { return }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        config.createsNewApplicationInstance = false
        NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
            if let error {
                FileHandle.standardError.write(
                    Data("dsh-assistant: 激活宿主应用失败: \(error)\n".utf8))
            }
        }
    }

    private func refreshBubble() {
        let nextMessage = bubbleEnabled ? animation.bubbleMessage : nil
        let nextDetail = bubbleEnabled ? animation.bubbleDetail : nil
        // 明细也算"文案"：它变了，气泡实测高度就变，窗口必须跟着重排。
        // （旧版只比 message，明细单独变化时窗口高度会停在旧值 —— 第二行被压掉或留白。）
        guard nextMessage != bubbleMessage || nextDetail != bubbleDetail else { return }
        bubbleMessage = nextMessage
        bubbleDetail = nextDetail
        // 文案变了 → 气泡实测高度会变 → 窗口必须重排。
        // 漏这一步的症状：刚打开时窗口还是"没有气泡"的高度，气泡被压扁成一条
        // （绘制时会被 clamp 到 24pt），要等下一次换片段才恢复。
        resizeWindow()
        view.setAccessibilityValue(animation.accessibilitySummary)
        view.needsDisplay = true
    }

    // MARK: - 协议消息

    func apply(_ message: [String: Any]) {
        switch PetProtocol.stringValue(message["kind"]) ?? "" {
        case "hello":
            // 宿主在 hello 里给的是 label（旧版叫 selfName，两边曾经对不上）
            if let name = PetProtocol.stringValue(message["label"]) { hostLabel = name }
        case "skin":
            applySkin(message)
        case "skins":
            applySkinsList(message)
        case "state":
            let state = PetState(rawValue: PetProtocol.stringValue(message["state"]) ?? "") ?? .idle
            animation.applyState(state, message: PetProtocol.stringValue(message["message"]),
                                 detail: PetProtocol.stringValue(message["detail"]))
            if soundEnabled, state == .error { NSSound.beep() }
        case "pulse":
            let state = PetState(rawValue: PetProtocol.stringValue(message["state"]) ?? "") ?? .success
            animation.applyPulse(
                state: state,
                ttlMs: PetProtocol.intValue(message["ttlMs"]) ?? 2000,
                message: PetProtocol.stringValue(message["message"]),
                resumeState: PetState(rawValue: PetProtocol.stringValue(message["resumeState"]) ?? "")
            )
            if soundEnabled, state == .error || state == .success { NSSound.beep() }
        case "overlay":
            // 宿主发的互动浮层只带 action（pat/poke/feed/praise），不带具体片段名 ——
            // 曾经这里硬要求 clip，导致菜单里的"投喂点心/戳一下/夸夸它/摸摸头"全被丢掉。
            // 现在两种都收：有 clip 用 clip，只有 action 就从素材表里按动作挑一段。
            let clip = PetProtocol.stringValue(message["clip"])
            let action = PetProtocol.stringValue(message["action"])
            guard clip != nil || action != nil else { return }
            animation.applyOverlay(
                clip: clip,
                action: action,
                message: PetProtocol.stringValue(message["message"]),
                ttlMs: PetProtocol.intValue(message["ttlMs"]) ?? 2000
            )
        case "notice":
            handleNotice(message)
        case "notice-clear":
            handleNoticeClear(message)
        case "sessions":
            assistantSessions = PetAssistantSessionsSnapshot.parse(message)
        case "config":
            applyConfig(message)
        case "command":
            handleCommand(PetProtocol.stringValue(message["action"]) ?? "")
        case "ping":
            emit(["kind": "pong"])
        case "shutdown":
            stop(reason: "host-shutdown")
            NSApp.terminate(nil)
        default:
            break
        }
        // 不在这里无条件 `view.needsDisplay = true`：那样连 ping/pong、hello、
        // summary 回执都要走一次整窗重绘，而它们一个像素都没改。
        // 画面到底变没变由 tick 里那一处判断统一收口（片段 / 帧 / 气泡签名 + needsFullRedraw），
        // 这里只负责"别等到下一个帧边界才看一眼"。
        scheduleTick(fireNow: true)
    }

    private func applyConfig(_ message: [String: Any]) {
        // 字段白名单 + 范围/精度归一化都在 PetConfigRules 里（与 PetHeadless 共用一份，
        // 以前两处各写一遍，同一个 scale 输入能跑出不同的值）
        let patch = PetConfigRules.patch(from: message)
        if let value = patch.scale {
            scale = value
            scaleCustomizedByUser = true
        }
        if let value = patch.bubbleEnabled { bubbleEnabled = value }
        if let value = patch.reducedMotion {
            reducedMotion = value
            if value { frames.purge() }
        }
        if let value = patch.soundEnabled { soundEnabled = value }
        if let raw = patch.bubbleTheme, let theme = BubbleTheme(rawValue: raw) {
            bubbleTheme = theme
        }
        // 自动互动：开关关掉就等价于间隔 0（内核里 <=0 即彻底关闭）
        if let value = patch.autoInteract { autoInteract = value }
        if let value = patch.autoInteractSeconds { autoInteractSeconds = value }
        applyAutoInteract()
        resizeWindow()
        persistLayout()
    }

    /// 热切换宠物形象：保留当前窗口底边中心位置、状态、气泡与未读通知；加载失败时自动回退内置形象。
    private func applySkin(_ message: [String: Any]) {
        let requestedId = PetProtocol.stringValue(message["id"]) ?? "builtin"
        let fallbackURL = PetProtocol.stringValue(message["fallbackManifestPath"]).map { URL(fileURLWithPath: $0) }
            ?? builtinManifestURL
        let targetURL = PetProtocol.stringValue(message["manifestPath"]).map { URL(fileURLWithPath: $0) }
            ?? fallbackURL

        guard let targetURL else {
            FileHandle.standardError.write(Data("dsh-assistant: skin hot-swap skipped (missing manifestPath)\n".utf8))
            return
        }

        if installSkin(from: targetURL, skinId: requestedId, fallbackURL: fallbackURL) {
            return
        }

        // 加载或首帧解码失败 → 自动回退内置形象，确保宠物绝不消失
        if let fallbackURL, fallbackURL.standardizedFileURL != targetURL.standardizedFileURL {
            FileHandle.standardError.write(
                Data("dsh-assistant: skin '\(requestedId)' failed to load, falling back to builtin\n".utf8)
            )
            _ = installSkin(from: fallbackURL, skinId: "builtin", fallbackURL: nil)
        }
    }

    @discardableResult
    private func installSkin(from url: URL, skinId: String, fallbackURL: URL?) -> Bool {
        let loaded: (manifest: PetManifest, root: URL)
        do {
            loaded = try PetManifest.load(from: url, fallbackManifestURL: fallbackURL)
        } catch {
            FileHandle.standardError.write(Data("dsh-assistant: failed to load skin '\(skinId)' at \(url.path): \(error)\n".utf8))
            return false
        }

        let nextStore = FrameStore(root: loaded.root, baseSize: loaded.manifest.canvas.width)
        guard hasDecodableFrame(in: loaded.manifest, using: nextStore) else {
            FileHandle.standardError.write(Data("dsh-assistant: skin '\(skinId)' has no decodable image frames\n".utf8))
            nextStore.purge()
            return false
        }

        frames.purge()
        manifest = loaded.manifest
        canvasSize = loaded.manifest.canvas
        frames = nextStore
        currentSkinId = skinId
        view.setRenderMode(loaded.manifest.renderMode)
        if !scaleCustomizedByUser {
            scale = PetConfigRules.scale(loaded.manifest.defaultScale ?? PetLayoutSnapshot.defaultScale)
        }

        animation.replaceManifest(loaded.manifest)
        lastDrawnClip = nil
        lastDrawnFrame = nil
        cachedBubbleSize = nil
        needsFullRedraw = true

        resizeForCurrentClip()
        refreshPetLayer()
        refreshBubble()
        view.setAccessibilityValue(animation.accessibilitySummary)
        return true
    }

    private func hasDecodableFrame(in candidate: PetManifest, using store: FrameStore) -> Bool {
        let preferred = candidate.variants(forState: animation.state) + candidate.variants(forState: .idle)
        var checked: Set<String> = []
        for clipName in preferred {
            if checked.contains(clipName) { continue }
            checked.insert(clipName)
            guard let clip = candidate.clip(clipName) else { continue }
            let path = clip.frames.first ?? clip.file
            if store.cgImage(for: path, in: clip.root) != nil { return true }
        }
        return false
    }

    private func applySkinsList(_ message: [String: Any]) {
        let list = PetSkinMenuOption.parseList(from: message)
        if !list.isEmpty { availableSkins = list }
        if let active = PetProtocol.stringValue(message["active"]) {
            currentSkinId = active
        }
    }

    /// 把两个设置换算成内核的判定间隔。宿主只发用户设过的字段，
    /// 没设过就保持原生端的内置默认（10 秒 / 开），与 schema 默认值一致。
    private func applyAutoInteract() {
        animation.autoInteractMs = autoInteract ? autoInteractSeconds * 1000 : 0
    }

    /// 处理完成通知相关的协议消息。
    private func handleNotice(_ message: [String: Any]) {
        let changed = animation.applyNotice(
            id: PetProtocol.stringValue(message["id"]) ?? "",
            project: PetProtocol.stringValue(message["project"]) ?? "会话",
            state: PetState(rawValue: PetProtocol.stringValue(message["state"]) ?? "") ?? .success,
            title: PetProtocol.stringValue(message["title"]) ?? "任务完成了",
            detail: PetProtocol.stringValue(message["detail"]) ?? "",
            // action 决定"点一下之后干什么"：open-summary = 打开总结弹窗，
            // 为空则只是"已查看"消失。**漏传这个字段就会点不开弹窗**（踩过）。
            action: PetProtocol.stringValue(message["action"]),
            sessionId: PetProtocol.stringValue(message["sessionId"])
        )
        guard changed else { return }
        resizeWindow()          // 通知带出现 → 窗口向上长，宠物位置不动
        needsFullRedraw = true
    }

    private func handleNoticeClear(_ message: [String: Any]) {
        let changed = animation.clearNotices(
            id: PetProtocol.stringValue(message["id"]),
            project: PetProtocol.stringValue(message["project"])
        )
        guard changed else { return }
        resizeWindow()
        needsFullRedraw = true
    }

    /// 宿主下发的命令。
    ///
    /// `home` / `hide` 是宿主（设置面板按钮）用的名字，`reset-position` 是菜单自己的叫法，
    /// 两者指向同一件事 —— 历史上只认后者，于是设置面板那两个按钮点了没反应。
    /// `where` 是排查用的自报坐标/尺寸，只给 `npm run probe -- --where` 用。
    private func handleCommand(_ action: String) {
        switch action {
        case "home", "reset-position":
            resetToHomePosition()
        case "hide":
            hidePet()
        case "where":
            emit(["kind": "interaction", "source": "probe", "action": "where", "position": positionSummary])
        default:
            break
        }
    }

    /// 供宿主/探针查询窗口位置、屏幕信息与**气泡实测尺寸**（排查定位/可读性问题用）。
    var positionSummary: [String: Any] {
        let screen = currentScreen()
        let size = windowSize()
        return [
            "x": petX,
            "y": petY,
            "scale": scale,
            "skin": currentSkinId,
            "renderMode": manifest.renderMode.rawValue,
            "clip": animation.clipName,
            "bubbleEnabled": bubbleEnabled,
            "bubbleTheme": bubbleTheme.rawValue,
            "bubbleScale": Double(metrics.bubbleScale),
            "bubbleBand": Double(metrics.bubbleBand),
            "bubbleMinWidth": Double(metrics.minimumBubbleWidth),
            "bubbleTitleFont": Double(metrics.titleFont.pointSize),
            "bubbleDetailFont": Double(metrics.detailFont.pointSize),
            "noticeRowHeight": Double(metrics.noticeRowHeight),
            "noticeCount": animation.notices.count,
            // 自动互动的**实际生效值**（排查"设置改了没反应"用）：0 = 已关闭
            "autoInteractMs": animation.autoInteractMs,
            "autoInteractChance": animation.autoInteractChance,
            "dwellMs": animation.dwellMs,
            "windowWidth": Double(size.width),
            "windowHeight": Double(size.height),
            // 角色/气泡各自的实际矩形：排查"宠物画歪了""气泡和角色对不上"用
            //（视图坐标是 flipped，y 越小越靠上）
            "petRect": NSStringFromRect(petRect()),
            "noticeCountShown": lastNoticeCount,
            "screenCount": NSScreen.screens.count,
            "visibleFrame": screen.map { NSStringFromRect($0.visibleFrame) } ?? "nil",
        ]
    }

    // MARK: - 鼠标

    private func cancelPendingSingleClick() {
        pendingSingleClick?.cancel()
        pendingSingleClick = nil
    }

    func beginDrag() {
        cancelPendingSingleClick()
        isDragging = true
    }

    func updateDrag() {
        guard let origin = window?.panel.frame.origin else { return }
        petX = Double(origin.x)
        petY = Double(origin.y)
    }

    func endDrag() {
        isDragging = false
        persistLayout()
    }

    func handleClick(at point: NSPoint, clickCount: Int) {
        // 先看是不是点在完成通知上 —— 点一下即视为「已查看」，通知消失并回报宿主
        for (notice, rect) in noticeRects() where rect.contains(point) {
            cancelPendingSingleClick()
            animation.clearNotices(id: notice.id)
            resizeWindow()
            // 三种点法都要回报 noticeId（宿主侧的通知账本才不会一直挂着）。
            // 具体是哪种由 Notice.clickAction 判断（纯逻辑，单测覆盖）。
            switch notice.clickAction {
            case .openSession(let sessionId):
                // 用户点通知的意图是"我要去看那个任务" → 先把 DSH 拉到前台，
                // 剩下的切会话交给宿主+客户端（它们才拿得到 DSH 的界面接口）
                activateHostApp()
                emit(["kind": "interaction", "source": "click", "action": "notice-open-session",
                      "noticeId": notice.id, "sessionId": sessionId])
            case .dismiss:
                emit(["kind": "interaction", "source": "click", "action": "notice-dismiss", "noticeId": notice.id])
            }
            return
        }

        let rect = petRect()
        // flipped 视图：point.y 越小越靠上，所以相对 y 直接用减法即可
        let relativeY = max(0, point.y - rect.minY)
        let relativeX = max(0, point.x - rect.minX)
        let zone: ClickZone
        if relativeY < rect.height * manifest.clickZones.headRatio { zone = .head }
        else if relativeX > rect.width * manifest.clickZones.tailRatio { zone = .tail }
        else { zone = .body }

        // 双击宠物：直接触发最近发送消息的小助理会话 AI 自动回复，并拉起宿主跳转到对应会话界面
        if clickCount == 2 {
            cancelPendingSingleClick()
            activateHostApp()
            emit([
                "kind": "interaction",
                "source": "click",
                "action": "quick-reply-recent",
                "zone": zone.rawValue,
                "clickCount": 2,
            ])
            return
        }
        // 三连击以上不再重复触发自动回复
        if clickCount > 2 {
            cancelPendingSingleClick()
            return
        }

        // 单击：短延迟后触发「戳一下」动画并打开小助理最近会话窗口；若紧接着变成双击则取消
        cancelPendingSingleClick()
        let delay = min(max(NSEvent.doubleClickInterval, 0.18), 0.28)
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.pendingSingleClick = nil
            self.activateHostApp()
            self.emit([
                "kind": "interaction",
                "source": "click",
                "action": "poke",
                "zone": zone.rawValue,
                "clickCount": 1,
            ])
        }
        pendingSingleClick = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// 悬浮窗分区（宿主把 head/tail 都映射成"摸头"，body 映射成"戳一下"）。
    enum ClickZone: String {
        case head
        case tail
        case body
        /// 上半部分算头（点击头部是主要互动方式）
        static let headRatio: CGFloat = 0.45
        /// 右侧 28% 算尾巴
        static let tailRatio: CGFloat = 0.72
    }

    // MARK: - 菜单

    func showMenu(with event: NSEvent) {
        cancelPendingSingleClick()
        guard let contentView = window?.panel.contentView else { return }
        NSMenu.popUpContextMenu(buildMenu(), with: event, for: contentView)
    }

    /// 右键菜单。顶部保留小助理「新建会话」入口；设置项状态从当前配置读，改完立刻回写宿主（emitSettings）。
    private func buildMenu() -> NSMenu {
        let menu = NSMenu(title: selfName)

        appendAssistantMenuItems(to: menu)
        menu.addItem(.separator())

        let sizeMenu = NSMenu(title: "大小")
        for (label, value) in [("迷你 40%", 0.4), ("小 55%", 0.55), ("中 70%", 0.7), ("原尺寸 100%", 1.0)] {
            let item = NSMenuItem(title: label, action: #selector(changeScale(_:)), keyEquivalent: "")
            item.target = self
            item.tag = Int(value * 100)
            item.state = abs(scale - value) < 0.05 ? .on : .off
            sizeMenu.addItem(item)
        }
        menu.addItem(submenu("大小", sizeMenu))

        let skinMenu = NSMenu(title: "切换形象")
        let skinChoices = availableSkins.isEmpty
            ? [PetSkinMenuOption(id: currentSkinId, name: manifest.name, builtin: currentSkinId == "builtin")]
            : availableSkins
        for option in skinChoices {
            let item = NSMenuItem(title: option.name, action: #selector(changeSkin(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = option.id
            item.state = option.id == currentSkinId ? .on : .off
            skinMenu.addItem(item)
        }
        menu.addItem(submenu("切换形象", skinMenu))

        menu.addItem(checkable("显示气泡", #selector(toggleBubble(_:)), on: bubbleEnabled))

        let themeMenu = NSMenu(title: "气泡配色")
        for theme in BubbleTheme.allCases {
            let item = NSMenuItem(title: theme.menuTitle, action: #selector(changeBubbleTheme(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = theme.rawValue
            item.state = bubbleTheme == theme ? .on : .off
            themeMenu.addItem(item)
        }
        menu.addItem(submenu("气泡配色", themeMenu))

        menu.addItem(checkable("减少动效", #selector(toggleReducedMotion(_:)), on: reducedMotion))
        menu.addItem(checkable("提示音", #selector(toggleSound(_:)), on: soundEnabled))

        menu.addItem(.separator())

        for (label, action) in [("投喂点心", "feed"), ("戳一下", "poke"), ("夸夸它", "praise"), ("摸摸头", "pat")] {
            menu.addItem(interaction(label, action: action))
        }

        let homeItem = NSMenuItem(title: "回到原位", action: #selector(resetPosition(_:)), keyEquivalent: "")
        homeItem.target = self
        menu.addItem(homeItem)

        menu.addItem(.separator())
        let hideItem = NSMenuItem(title: "本次隐藏", action: #selector(hidePet(_:)), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)
        return menu
    }

    private func appendAssistantMenuItems(to menu: NSMenu) {
        let newItem = NSMenuItem(
            title: "新建会话",
            action: #selector(createAssistantSession(_:)),
            keyEquivalent: ""
        )
        newItem.target = self
        menu.addItem(newItem)
    }

    @objc private func createAssistantSession(_ sender: NSMenuItem) {
        activateHostApp()
        emit([
            "kind": "interaction",
            "source": "menu",
            "action": "new-assistant-session",
        ])
    }

    private func submenu(_ title: String, _ submenu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.submenu = submenu
        return item
    }

    private func checkable(_ title: String, _ action: Selector, on: Bool) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.state = on ? .on : .off
        return item
    }

    private func interaction(_ title: String, action: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(requestAction(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = action
        return item
    }

    @objc private func changeScale(_ sender: NSMenuItem) {
        scale = PetConfigRules.scale(Double(sender.tag) / 100.0)
        scaleCustomizedByUser = true
        resizeWindow()
        persistLayout()
        emitSettings(["scale": scale])
    }

    @objc private func changeSkin(_ sender: NSMenuItem) {
        guard let skinId = sender.representedObject as? String, !skinId.isEmpty else { return }
        emitSettings(["skin": skinId])
    }

    @objc private func toggleBubble(_ sender: NSMenuItem) {
        bubbleEnabled.toggle()
        refreshBubble()
        persistLayout()
        emitSettings(["bubbleEnabled": bubbleEnabled])
    }

    @objc private func changeBubbleTheme(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let theme = BubbleTheme(rawValue: raw) else { return }
        bubbleTheme = theme
        persistLayout()
        emitSettings(["bubbleTheme": theme.rawValue])
        view.needsDisplay = true
    }

    @objc private func toggleReducedMotion(_ sender: NSMenuItem) {
        reducedMotion.toggle()
        persistLayout()
        emitSettings(["reducedMotion": reducedMotion])
    }

    @objc private func toggleSound(_ sender: NSMenuItem) {
        soundEnabled.toggle()
        persistLayout()
        emitSettings(["soundEnabled": soundEnabled])
    }

    @objc private func requestAction(_ sender: NSMenuItem) {
        emit([
            "kind": "interaction",
            "source": "menu",
            "action": (sender.representedObject as? String) ?? "",
        ])
    }

    @objc private func resetPosition(_ sender: NSMenuItem) {
        resetToHomePosition()
    }

    @objc private func hidePet(_ sender: NSMenuItem) {
        hidePet()
    }

    // MARK: - 绘制

    /// 角色绘制矩形（没有图时退回整窗，保证点击判定不会崩）。
    private func petRect() -> NSRect {
        let metrics = self.metrics
        return metrics.petRect(
            bounds: view.bounds,
            clip: animation.currentClip,
            bubbleHeight: measuredBubbleSize().height
        )
    }

    /// 气泡实测尺寸（带记忆化）。
    ///
    /// 每次重绘原本要跑 2~3 遍 CoreText 测量：`petRect()`（算角色矩形要用气泡高度）、
    /// `drawBubble()`、以及重排时的 `windowSize()` 各一遍。它在同一份文案 + 同一个宽度下
    /// 是确定值，所以按"会改变它的那几个输入"记一次就够。
    private func measuredBubbleSize() -> NSSize {
        let metrics = self.metrics
        let outerWidth = view.bounds.width
        let key = "\(bubbleSignature ?? "")|\(outerWidth)|\(metrics.bubbleScale)|\(metrics.bubbleEnabled)"
        if let cached = cachedBubbleSize, cached.key == key { return cached.size }
        let size = metrics.bubbleSize(message: bubbleMessage, detail: bubbleDetail, outerWidth: outerWidth)
        cachedBubbleSize = (key: key, size: size)
        return size
    }

    /// 只画气泡与通知。
    ///
    /// 宠物本体不在这里 —— 它是 `view.updatePet()` 交给图层内容的位图。
    /// 于是这条路径只在文案/通知真的变化时走，不再随每一帧跑一遍整窗重绘。
    func draw(in view: NSView) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.clear(view.bounds)

        // 气泡贴「这张图的头顶」而不是窗口顶。
        // 用 clip 的素材像素高算比例（原来是问 NSImage.size），与 petRect 同源。
        let rect = petRect()
        let scaleFactor = clipPixelHeight() > 0 ? rect.height / clipPixelHeight() : 1
        let top = animation.currentFrame?.top ?? 0
        drawBubble(above: rect.minY + top * scaleFactor)

        // 完成通知单独画在最上方 —— 与状态气泡互不干扰
        drawNotices()
    }

    /// 把当前帧交给图层内容（换帧不再触发重绘）；单帧缺失时优雅回落到 IDLE 或内置形象。
    private func refreshPetLayer() {
        guard let frame = animation.currentFrame else {
            view.updatePet(nil, in: .zero)
            return
        }
        if let image = frames.cgImage(for: frame.file, in: frame.root) {
            view.updatePet(image, in: petRect())
            return
        }
        // 当前帧解码失败 → 先尝试同一形象的 IDLE 可用首帧
        for idleName in manifest.variants(forState: .idle) {
            guard let idleClip = manifest.clip(idleName) else { continue }
            let path = idleClip.frames.first ?? idleClip.file
            if let fallbackImage = frames.cgImage(for: path, in: idleClip.root) {
                view.updatePet(fallbackImage, in: petRect())
                return
            }
        }
        // 仍无可用图且当前不是内置形象 → 回退内置形象避免宠物消失
        if currentSkinId != "builtin", let fallbackURL = builtinManifestURL {
            _ = installSkin(from: fallbackURL, skinId: "builtin", fallbackURL: nil)
        }
    }

    /// 当前素材的像素高（气泡定位要用；没有素材时退回 1 免得除零）。
    private func clipPixelHeight() -> CGFloat {
        let height = animation.currentClip?.effectiveHeight ?? 0
        return height > 0 ? height : 1
    }

    /// 双行气泡：第一行是当前动作/并行摘要，第二行是项目与各项目状态。
    ///
    /// 尺寸**只由 PetMetrics 算**（与窗口高度同源），这里只负责画 ——
    /// 两边各算一份的话，窗口按 A 留高度、气泡按 B 画，就会出现压扁或第二行被丢掉。
    private func drawBubble(above characterTop: CGFloat) {
        let metrics = self.metrics
        let message = bubbleMessage
        guard metrics.bubbleEnabled, let message, !message.isEmpty else { return }

        let detail = bubbleDetail
        let outerWidth = view.bounds.width
        let size = measuredBubbleSize()
        let rect = metrics.bubbleRect(size: size, outerWidth: outerWidth, characterTop: characterTop)
        let palette = metrics.theme.palette
        let titleAttributes: [NSAttributedString.Key: Any] = [.font: metrics.titleFont, .foregroundColor: palette.title]
        let detailAttributes: [NSAttributedString.Key: Any] = [.font: metrics.detailFont, .foregroundColor: palette.detail]

        let path = NSBezierPath(roundedRect: rect, xRadius: metrics.cornerRadius, yRadius: metrics.cornerRadius)
        palette.fill.setFill()
        path.fill()
        palette.stroke.setStroke()
        path.lineWidth = 1
        path.stroke()

        let textWidth = rect.width - metrics.textPadding * 2
        var cursorY = rect.minY + metrics.textPadding * 0.7
        (message as NSString).draw(
            in: NSRect(x: rect.minX + metrics.textPadding, y: cursorY, width: textWidth, height: metrics.titleFont.pointSize * 1.3),
            withAttributes: titleAttributes
        )
        cursorY += metrics.titleFont.pointSize * 1.3 + metrics.lineGap
        if let detail, cursorY + metrics.detailFont.pointSize * 1.3 <= rect.maxY {
            (detail as NSString).draw(
                in: NSRect(x: rect.minX + metrics.textPadding, y: cursorY, width: textWidth, height: metrics.detailFont.pointSize * 1.3),
                withAttributes: detailAttributes
            )
        }
    }

    // MARK: - 完成通知（独立一层，钉在宠物上方直到被查看）

    /// 通知栏每条的矩形（flipped 视图：y 越小越靠上）。
    /// 绘制与点击命中都用它，保证「看到的就是能点的」。
    func noticeRects() -> [(notice: PetAnimation.Notice, rect: NSRect)] {
        let notices = animation.notices
        let rects = metrics.noticeRects(ids: notices.map(\.id), viewWidth: view.bounds.width)
        return zip(notices, rects).map { (notice: $0, rect: $1) }
    }

    /// 单条通知卡片：左侧一条状态色竖条 + 标题 + 项目/阶段。
    private func drawNotices() {
        let rows = noticeRects()
        guard !rows.isEmpty else { return }
        let metrics = self.metrics
        let palette = metrics.theme.palette
        let radius = max(5, 8 * metrics.scale)

        for (notice, rect) in rows {
            let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
            palette.fill.setFill()
            path.fill()
            palette.stroke.setStroke()
            path.lineWidth = 1
            path.stroke()

            // 状态色竖条：完成=绿，出错=红，等你确认=橙
            // （等你确认还没结束，比"完成"更需要人搭手，用最跳的颜色）
            let accent: NSColor
            switch notice.state {
            case .error: accent = .systemRed
            case .waiting: accent = .systemOrange
            default: accent = .systemGreen
            }
            accent.setFill()
            let bar = NSRect(x: rect.minX + 2, y: rect.minY + 3, width: max(3, 3.5 * metrics.bubbleScale),
                             height: rect.height - 6)
            NSBezierPath(roundedRect: bar, xRadius: bar.width / 2, yRadius: bar.width / 2).fill()

            let textX = bar.maxX + max(6, 8 * metrics.bubbleScale)
            let textWidth = rect.maxX - textX - metrics.noticePadding
            let titleHeight = metrics.titleFont.pointSize * 1.3
            let detailHeight = metrics.detailFont.pointSize * 1.3
            var cursorY = rect.minY + metrics.noticePadding * 0.7
            (notice.title as NSString).draw(
                in: NSRect(x: textX, y: cursorY, width: textWidth, height: titleHeight),
                withAttributes: [.font: metrics.titleFont, .foregroundColor: palette.title]
            )
            cursorY += titleHeight
            if !notice.detail.isEmpty {
                (notice.detail as NSString).draw(
                    in: NSRect(x: textX, y: cursorY, width: textWidth, height: detailHeight),
                    withAttributes: [.font: metrics.detailFont, .foregroundColor: palette.detail]
                )
            }
        }
    }

    var accessibilitySummary: String {
        let name = selfName
        if let message = bubbleMessage, !message.isEmpty { return "\(name)，\(animation.state.rawValue)，\(message)" }
        return "\(name)，\(animation.state.rawValue)"
    }

    // MARK: - 持久化与协议输出

    private func persistLayout() {
        layout.save(PetLayoutSnapshot(
            x: petX,
            y: petY,
            scale: scale,
            bubbleEnabled: bubbleEnabled,
            reducedMotion: reducedMotion,
            soundEnabled: soundEnabled,
            bubbleTheme: bubbleTheme.rawValue
        ))
    }

    private func emitSettings(_ payload: [String: Any]) {
        var message = payload
        message["kind"] = "settings"
        emit(message)
    }

    private func emit(_ payload: [String: Any]) {
        channel.send(payload)
    }
}
