import CoreGraphics
import Foundation
import ImageIO

/// 宠物形象与精灵清单（兼容 v4 序列帧与 v5 自定义形象包）。
///
/// 支持两种清单文件名：`pet-skin.json`（优先）与 `pet-manifest.json`；
/// 传入目录且无 JSON 时按 6 状态 / 4 互动子目录约定自动扫描序列帧与静图（`.webp`/`.png`/`.jpg`），
/// 兼容旧版外部形象包的 `DISCONNECTED` 键与 `disconnected/` 子目录（自动并入 `IDLE`）。
///
/// 动画格式（序列帧 + 单帧静图）：
///   · v4 序列帧：`dir + prefix + count`（可选 `ext`，默认按 `file` 扩展名或 `webp`）；
///   · v5 显式帧列表：`frames: ["clips/walk/walk_001.webp", ...]`；
///   · 单帧静图：仅提供 `file`；
///   · 缺失 `width`/`height`/`top` 时自动从首帧像素测算。
struct PetManifest {
    enum LoopMode: String, Equatable {
        case loop
        case pingpong
        case once
    }

    enum RenderMode: String, Equatable {
        case smooth
        case pixel
    }

    struct ClickZones: Equatable {
        let headRatio: CGFloat
        let tailRatio: CGFloat

        static let defaultZones = ClickZones(headRatio: 0.45, tailRatio: 0.72)
    }

    struct Clip {
        /// 首帧/静图文件（相对 clip 所属 `root`）。
        let file: String
        /// 该片段文件所属素材根目录（支持 `extends: "builtin"` 零拷贝复用内置素材）。
        let root: URL
        /// 图片像素尺寸。
        let width: CGFloat
        let height: CGFloat
        /// 内容顶边（气泡贴着它放；裁剪过的图通常为 0）。
        let top: CGFloat
        /// 单动画独立缩放倍率（默认 1.0）。
        let scale: CGFloat

        /// 序列帧相对路径列表（为空 = 单帧静图，只显示 `file`）。
        let frames: [String]
        let frameMs: Int
        let loopMode: LoopMode
        /// 同状态/动作下随机挑选权重（> 0，默认 1.0）。
        let weight: Double
        /// 是否参与状态/动作随机池（false 时仅在显式指定 clip 试播时可用）。
        let enabled: Bool

        var loop: Bool { loopMode != .once }
        var isAnimated: Bool { frames.count > 1 }
        var effectiveWidth: CGFloat { width * scale }
        var effectiveHeight: CGFloat { height * scale }
    }

    static let supportedImageExtensions: Set<String> = ["webp", "png", "jpg", "jpeg"]
    static let manifestFileNames = ["pet-skin.json", "pet-manifest.json"]

    let formatVersion: Int
    let id: String
    let name: String
    let author: String?
    let description: String?
    let selfName: String?
    let extends: String?
    let renderMode: RenderMode
    let defaultScale: Double?
    let clickZones: ClickZones
    let canvas: NSSize
    /// 顶部留白高度：气泡只能画在这条带子里（角色占下方）。
    let bubbleBand: CGFloat
    let clips: [String: Clip]
    let states: [String: [String]]
    let actions: [String: [String]]

    func clip(_ name: String) -> Clip? { clips[name] }

    /// 某状态可用的素材；优先启用态素材，缺失时退回 IDLE，再退回任意可用素材。
    func variants(forState state: PetState) -> [String] {
        if let list = states[state.rawValue] {
            let enabled = list.filter { clips[$0]?.enabled == true }
            if !enabled.isEmpty { return enabled }
        }
        if state != PetState.fallback, let fallbackList = states[PetState.fallback.rawValue] {
            let enabled = fallbackList.filter { clips[$0]?.enabled == true }
            if !enabled.isEmpty { return enabled }
        }
        let allEnabled = clips.keys.filter { clips[$0]?.enabled == true }.sorted()
        if !allEnabled.isEmpty { return allEnabled }
        return Array(clips.keys.sorted())
    }

    /// 素材表里登记过的状态（诊断/自检用）。
    var declaredStates: [String] { states.keys.sorted() }

    /// 全部已启用动画片段名（有序，覆盖全部 6 状态 + 4 互动及清单内所有启用片段）。
    var enabledClipNames: [String] {
        clips.keys.filter { clips[$0]?.enabled == true }.sorted()
    }

    func variants(forAction action: String) -> [String] {
        guard let list = actions[action] else { return [] }
        return list.filter { clips[$0]?.enabled == true }
    }

    /// 校验相对路径安全地落在 `root` 内（禁止绝对路径、`..` 与逃逸出 `root` 的符号链接）。
    static func safeFileURL(root: URL, relativePath: String) -> URL? {
        let trimmed = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0") else { return nil }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        if normalized.hasPrefix("/") { return nil }
        let parts = normalized.split(separator: "/").map(String.init)
        guard !parts.isEmpty, !parts.contains("."), !parts.contains("..") else { return nil }

        let base = root.standardizedFileURL
        var candidate = base
        for part in parts {
            candidate.appendPathComponent(part, isDirectory: false)
        }
        candidate = candidate.standardizedFileURL
        let basePrefix = base.path.hasSuffix("/") ? base.path : base.path + "/"
        guard candidate.path.hasPrefix(basePrefix) else { return nil }

        // 若目标或其现存祖先存在符号链接，确认真实路径仍停留在 realBase 内
        let fm = FileManager.default
        if fm.fileExists(atPath: base.path) {
            let realBase = base.resolvingSymlinksInPath().standardizedFileURL
            let realPrefix = realBase.path.hasSuffix("/") ? realBase.path : realBase.path + "/"
            if fm.fileExists(atPath: candidate.path) || isSymlink(atPath: candidate.path) {
                let realCandidate = candidate.resolvingSymlinksInPath().standardizedFileURL
                guard realCandidate.path.hasPrefix(realPrefix) else { return nil }
            }
        }
        return candidate
    }

    /// 加载清单文件或目录（支持 `pet-skin.json`、`pet-manifest.json`、目录自动扫描与 `extends: "builtin"`）。
    static func load(
        from url: URL,
        fallbackManifestURL: URL? = nil,
        depth: Int = 0
    ) throws -> (manifest: PetManifest, root: URL) {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        let exists = fm.fileExists(atPath: url.path, isDirectory: &isDir)

        if exists && isDir.boolValue {
            for fileName in manifestFileNames {
                let candidate = url.appendingPathComponent(fileName)
                if fm.fileExists(atPath: candidate.path) {
                    return try loadManifestFile(candidate, fallbackManifestURL: fallbackManifestURL, depth: depth)
                }
            }
            let scanned = try scanDirectory(at: url)
            return (scanned, url.standardizedFileURL)
        }

        return try loadManifestFile(url, fallbackManifestURL: fallbackManifestURL, depth: depth)
    }

    private static func loadManifestFile(
        _ url: URL,
        fallbackManifestURL: URL?,
        depth: Int
    ) throws -> (manifest: PetManifest, root: URL) {
        let data = try Data(contentsOf: url)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw PetManifestError.malformed("manifest root is not an object")
        }

        let isSkinFile = url.lastPathComponent == "pet-skin.json"
        let version: Int
        if let rawVersion = (json["formatVersion"] as? NSNumber)?.intValue {
            guard rawVersion == 4 || rawVersion == 5 else {
                throw PetManifestError.malformed("unsupported formatVersion \(rawVersion) (need 4 or 5)")
            }
            version = rawVersion
        } else if isSkinFile {
            version = 5
        } else {
            throw PetManifestError.malformed("unsupported formatVersion (need 4 or 5)")
        }

        let root = url.deletingLastPathComponent().standardizedFileURL
        let extendsId = trimmedString(json["extends"])
        var baseManifest: PetManifest?
        if let extendsId, depth < 2, extendsId == "builtin",
           let fallbackURL = fallbackManifestURL,
           fallbackURL.standardizedFileURL != url.standardizedFileURL {
            baseManifest = try? load(from: fallbackURL, fallbackManifestURL: nil, depth: depth + 1).manifest
        }

        var ownClips: [String: Clip] = [:]
        if let raw = json["clips"] as? [String: Any] {
            for (name, value) in raw {
                guard let entry = value as? [String: Any] else { continue }
                guard let clip = parseClip(entry: entry, root: root) else { continue }
                ownClips[name] = clip
            }
        }

        var mergedClips = baseManifest?.clips ?? [:]
        for (name, clip) in ownClips {
            mergedClips[name] = clip
        }
        guard !mergedClips.isEmpty else {
            throw PetManifestError.malformed("manifest has no clips")
        }

        var ownStates = variantTable(json["states"], clips: mergedClips)
        // 兼容旧版外部形象包里残留的 DISCONNECTED 状态键：自动并入 IDLE，不报错不丢图
        var legacyIdleClips: [String] = []
        for (rawKey, list) in ownStates where rawKey.lowercased() == "disconnected" {
            for name in list where !legacyIdleClips.contains(name) {
                legacyIdleClips.append(name)
            }
            ownStates.removeValue(forKey: rawKey)
        }
        var mergedStates = baseManifest?.states ?? [:]
        for (state, list) in ownStates where !list.isEmpty {
            mergedStates[state] = list
        }
        if !legacyIdleClips.isEmpty {
            var idleList = mergedStates[PetState.idle.rawValue] ?? []
            for name in legacyIdleClips where !idleList.contains(name) {
                idleList.append(name)
            }
            mergedStates[PetState.idle.rawValue] = idleList
        }
        if mergedStates.isEmpty {
            // 没有任何 states 绑定但存在有效 clips 时兜底到 IDLE，避免形象包直接崩溃
            mergedStates[PetState.idle.rawValue] = Array(mergedClips.keys.sorted())
        }

        let ownActions = variantTable(json["actions"], clips: mergedClips)
        var mergedActions = baseManifest?.actions ?? [:]
        for (action, list) in ownActions where !list.isEmpty {
            mergedActions[action] = list
        }

        let renderMode: RenderMode
        if let rawMode = trimmedString(json["renderMode"]), let parsed = RenderMode(rawValue: rawMode) {
            renderMode = parsed
        } else {
            renderMode = baseManifest?.renderMode ?? .smooth
        }

        let clickZones: ClickZones
        if let rawZones = json["clickZones"] as? [String: Any] {
            let head = clampedRatio(rawZones["head"] ?? rawZones["headRatio"], fallback: ClickZones.defaultZones.headRatio)
            let tail = clampedRatio(rawZones["tail"] ?? rawZones["tailRatio"], fallback: ClickZones.defaultZones.tailRatio)
            clickZones = ClickZones(headRatio: head, tailRatio: tail)
        } else {
            clickZones = baseManifest?.clickZones ?? .defaultZones
        }

        let defaultScale: Double?
        if let rawScale = (json["defaultScale"] as? NSNumber)?.doubleValue, rawScale.isFinite {
            defaultScale = PetConfigRules.scale(rawScale)
        } else {
            defaultScale = baseManifest?.defaultScale
        }

        let bubbleBand: CGFloat
        if let rawBand = (json["bubbleBand"] as? NSNumber)?.doubleValue, rawBand.isFinite, rawBand >= 34 {
            bubbleBand = CGFloat(rawBand)
        } else {
            bubbleBand = baseManifest?.bubbleBand ?? 84
        }

        let canvasJSON = json["canvas"] as? [String: Any]
        let computedMaxW = mergedClips.values.map(\.effectiveWidth).max() ?? 448
        let computedMaxH = mergedClips.values.map(\.effectiveHeight).max() ?? 400
        let width = CGFloat((canvasJSON?["width"] as? NSNumber)?.doubleValue ?? Double(baseManifest?.canvas.width ?? computedMaxW))
        let height = CGFloat((canvasJSON?["height"] as? NSNumber)?.doubleValue ?? Double(baseManifest?.canvas.height ?? computedMaxH))

        let id = trimmedString(json["id"]) ?? root.lastPathComponent
        let displayName = trimmedString(json["name"]) ?? id

        let manifest = PetManifest(
            formatVersion: version,
            id: id,
            name: displayName,
            author: trimmedString(json["author"]) ?? baseManifest?.author,
            description: trimmedString(json["description"]) ?? baseManifest?.description,
            selfName: trimmedString(json["selfName"]) ?? baseManifest?.selfName,
            extends: extendsId,
            renderMode: renderMode,
            defaultScale: defaultScale,
            clickZones: clickZones,
            canvas: NSSize(width: max(120, width), height: max(160, height)),
            bubbleBand: bubbleBand,
            clips: mergedClips,
            states: mergedStates,
            actions: mergedActions
        )
        return (manifest, root)
    }

    private static func parseClip(entry: [String: Any], root: URL) -> Clip? {
        var frames: [String] = []
        if let explicitFrames = entry["frames"] as? [String], !explicitFrames.isEmpty {
            let safe = explicitFrames.prefix(512).filter { safeFileURL(root: root, relativePath: $0) != nil }
            if safe.count > 1 {
                frames = Array(safe)
            } else if let only = safe.first, entry["file"] == nil {
                frames = [only]
            }
        } else if let dir = trimmedString(entry["dir"]),
                  let prefix = trimmedString(entry["prefix"]),
                  let count = (entry["count"] as? NSNumber)?.intValue, count > 1 {
            let ext = sequenceExtension(entry: entry)
            let generated = (1...min(count, 512)).map {
                String(format: "%@/%@_%03d.%@", dir, prefix, $0, ext)
            }
            let safe = generated.filter { safeFileURL(root: root, relativePath: $0) != nil }
            if safe.count > 1 { frames = safe }
        }

        let primaryFile: String
        if let rawFile = trimmedString(entry["file"]), safeFileURL(root: root, relativePath: rawFile) != nil {
            primaryFile = rawFile
        } else if let first = frames.first {
            primaryFile = first
        } else {
            return nil
        }

        // 若显式 frames 仅有 1 张，按静图处理（frames 置空）
        if frames.count == 1 { frames = [] }

        var width = CGFloat((entry["width"] as? NSNumber)?.doubleValue ?? 0)
        var height = CGFloat((entry["height"] as? NSNumber)?.doubleValue ?? 0)
        let hasTop = entry["top"] != nil
        var top = CGFloat((entry["top"] as? NSNumber)?.doubleValue ?? 0)

        if (width <= 0 || height <= 0 || !hasTop),
           let firstURL = safeFileURL(root: root, relativePath: frames.first ?? primaryFile),
           FileManager.default.fileExists(atPath: firstURL.path),
           let probed = probeImage(at: firstURL, measureTop: !hasTop) {
            if width <= 0 { width = probed.width }
            if height <= 0 { height = probed.height }
            if !hasTop { top = probed.top }
        }

        let frameMs: Int
        if let rawMs = (entry["frameMs"] as? NSNumber)?.intValue, rawMs > 0 {
            frameMs = max(16, min(5000, rawMs))
        } else if let rawFps = (entry["fps"] as? NSNumber)?.doubleValue, rawFps.isFinite, rawFps > 0 {
            let clampedFps = min(60.0, max(1.0, rawFps))
            frameMs = max(16, Int((1000.0 / clampedFps).rounded()))
        } else {
            frameMs = 90
        }

        let loopMode: LoopMode
        if let rawMode = trimmedString(entry["loopMode"])?.lowercased(), let parsed = LoopMode(rawValue: rawMode) {
            loopMode = parsed
        } else if let rawLoop = entry["loop"] as? Bool {
            loopMode = rawLoop ? .loop : .once
        } else {
            loopMode = .loop
        }

        let rawWeight = (entry["weight"] as? NSNumber)?.doubleValue ?? 1.0
        let weight = rawWeight.isFinite ? min(100.0, max(0.01, rawWeight)) : 1.0
        let rawScale = (entry["scale"] as? NSNumber)?.doubleValue ?? 1.0
        let scale = rawScale.isFinite ? CGFloat(min(8.0, max(0.1, rawScale))) : 1.0
        let enabled = (entry["enabled"] as? Bool) ?? true

        return Clip(
            file: primaryFile,
            root: root,
            width: max(0, width),
            height: max(0, height),
            top: max(0, top),
            scale: scale,
            frames: frames,
            frameMs: frameMs,
            loopMode: loopMode,
            weight: weight,
            enabled: enabled
        )
    }

    private static func sequenceExtension(entry: [String: Any]) -> String {
        if let explicit = trimmedString(entry["ext"])?.lowercased() {
            let clean = explicit.hasPrefix(".") ? String(explicit.dropFirst()) : explicit
            if supportedImageExtensions.contains(clean) { return clean }
        }
        if let file = trimmedString(entry["file"]) {
            let ext = URL(fileURLWithPath: file).pathExtension.lowercased()
            if supportedImageExtensions.contains(ext) { return ext }
        }
        return "webp"
    }

    /// 无 JSON 清单时按 6 状态 / 4 互动子目录约定自动扫描序列帧与静图（兼容旧包 `disconnected/` 自动并入 `IDLE`）。
    static func scanDirectory(at directory: URL) throws -> PetManifest {
        let fm = FileManager.default
        let root = directory.resolvingSymlinksInPath().standardizedFileURL
        guard let topItems = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) else {
            throw PetManifestError.malformed("cannot read skin directory \(root.path)")
        }

        var stateMap: [String: String] = Dictionary(uniqueKeysWithValues: PetState.allCases.map {
            ($0.rawValue.lowercased(), $0.rawValue)
        })
        stateMap["disconnected"] = PetState.idle.rawValue
        let actionSet: Set<String> = ["pat", "poke", "feed", "praise"]

        var clips: [String: Clip] = [:]
        var states: [String: [String]] = [:]
        var actions: [String: [String]] = [:]

        func nextId(_ preferred: String) -> String {
            let clean = preferred.isEmpty ? "clip" : preferred
            if clips[clean] == nil { return clean }
            for i in 2..<999 {
                let candidate = "\(clean)-\(i)"
                if clips[candidate] == nil { return candidate }
            }
            return "\(clean)-\(UUID().uuidString.prefix(6))"
        }

        func registerSingle(fileURL: URL, rel: String, clipId: String, stateKey: String?, actionKey: String?) {
            let probed = probeImage(at: fileURL, measureTop: true)
            let clip = Clip(
                file: rel,
                root: root,
                width: probed?.width ?? 240,
                height: probed?.height ?? 240,
                top: probed?.top ?? 0,
                scale: 1,
                frames: [],
                frameMs: 90,
                loopMode: .loop,
                weight: 1,
                enabled: true
            )
            clips[clipId] = clip
            if let stateKey { states[stateKey, default: []].append(clipId) }
            if let actionKey { actions[actionKey, default: []].append(clipId) }
        }

        func registerSequence(files: [(url: URL, rel: String)], clipId: String, stateKey: String?, actionKey: String?) {
            guard let first = files.first else { return }
            let probed = probeImage(at: first.url, measureTop: true)
            let rels = files.count > 1 ? files.map(\.rel) : []
            let clip = Clip(
                file: first.rel,
                root: root,
                width: probed?.width ?? 240,
                height: probed?.height ?? 240,
                top: probed?.top ?? 0,
                scale: 1,
                frames: rels,
                frameMs: 83,
                loopMode: .loop,
                weight: 1,
                enabled: true
            )
            clips[clipId] = clip
            if let stateKey { states[stateKey, default: []].append(clipId) }
            if let actionKey { actions[actionKey, default: []].append(clipId) }
        }

        let sortedTop = topItems.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }
        for item in sortedTop {
            let values = try? item.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            if values?.isSymbolicLink == true { continue }
            let lower = item.lastPathComponent.lowercased()

            if values?.isDirectory == true {
                let stateKey = stateMap[lower]
                let actionKey = actionSet.contains(lower) ? lower : nil
                guard stateKey != nil || actionKey != nil else { continue }
                guard let subItems = try? fm.contentsOfDirectory(
                    at: item,
                    includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
                    options: [.skipsHiddenFiles]
                ) else { continue }
                let sortedSub = subItems.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }

                var directImages: [URL] = []
                for sub in sortedSub {
                    let subVals = try? sub.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                    if subVals?.isSymbolicLink == true { continue }
                    if subVals?.isDirectory == true {
                        let seqFiles = imageFiles(in: sub, relativeTo: root)
                        if !seqFiles.isEmpty {
                            registerSequence(
                                files: seqFiles,
                                clipId: nextId("\(lower)-\(sub.lastPathComponent)"),
                                stateKey: stateKey,
                                actionKey: actionKey
                            )
                        }
                    } else if supportedImageExtensions.contains(sub.pathExtension.lowercased()) {
                        directImages.append(sub)
                    }
                }

                // 将同目录内按 prefix_001 命名的图片聚合成序列帧
                var grouped: [String: [URL]] = [:]
                var singles: [URL] = []
                for img in directImages {
                    if let prefix = sequencePrefix(of: img) {
                        grouped[prefix, default: []].append(img)
                    } else {
                        singles.append(img)
                    }
                }
                for prefix in grouped.keys.sorted() {
                    let group = (grouped[prefix] ?? []).sorted {
                        $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending
                    }
                    let pairs = group.map { ($0, relativePath(of: $0, from: root)) }
                    registerSequence(files: pairs, clipId: nextId("\(lower)-\(prefix)"), stateKey: stateKey, actionKey: actionKey)
                }
                for img in singles {
                    let rel = relativePath(of: img, from: root)
                    let stem = img.deletingPathExtension().lastPathComponent
                    registerSingle(fileURL: img, rel: rel, clipId: nextId("\(lower)-\(stem)"), stateKey: stateKey, actionKey: actionKey)
                }
            } else if supportedImageExtensions.contains(item.pathExtension.lowercased()) {
                let stem = item.deletingPathExtension().lastPathComponent.lowercased()
                let stateKey = stateMap[stem]
                let actionKey = actionSet.contains(stem) ? stem : nil
                let rel = relativePath(of: item, from: root)
                registerSingle(
                    fileURL: item,
                    rel: rel,
                    clipId: nextId(item.deletingPathExtension().lastPathComponent),
                    stateKey: stateKey ?? (actionKey == nil ? PetState.idle.rawValue : nil),
                    actionKey: actionKey
                )
            }
        }

        guard !clips.isEmpty else {
            throw PetManifestError.malformed("no supported sequence or image files found in \(root.path)")
        }
        if states[PetState.idle.rawValue]?.isEmpty ?? true {
            if let first = clips.keys.sorted().first {
                states[PetState.idle.rawValue] = [first]
            }
        }

        let maxW = max(120, clips.values.map(\.effectiveWidth).max() ?? 240)
        let maxH = max(160, clips.values.map(\.effectiveHeight).max() ?? 240)

        return PetManifest(
            formatVersion: 5,
            id: root.lastPathComponent,
            name: root.lastPathComponent,
            author: nil,
            description: nil,
            selfName: nil,
            extends: nil,
            renderMode: .smooth,
            defaultScale: nil,
            clickZones: .defaultZones,
            canvas: NSSize(width: maxW, height: maxH),
            bubbleBand: 84,
            clips: clips,
            states: states,
            actions: actions
        )
    }

    private static func imageFiles(in dir: URL, relativeTo root: URL) -> [(url: URL, rel: String)] {
        guard let items = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) else { return [] }
        return items
            .filter { url in
                let vals = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                return vals?.isSymbolicLink != true && vals?.isDirectory != true
                    && supportedImageExtensions.contains(url.pathExtension.lowercased())
            }
            .sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }
            .prefix(512)
            .map { ($0, relativePath(of: $0, from: root)) }
    }

    private static func relativePath(of file: URL, from root: URL) -> String {
        let rootPath = root.standardizedFileURL.path
        let filePath = file.standardizedFileURL.path
        let prefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        return filePath.hasPrefix(prefix) ? String(filePath.dropFirst(prefix.count)) : file.lastPathComponent
    }

    private static func sequencePrefix(of file: URL) -> String? {
        let stem = file.deletingPathExtension().lastPathComponent
        guard let range = stem.range(of: #"^(.+?)[_-]\d{2,4}$"#, options: .regularExpression) else { return nil }
        let matched = String(stem[range])
        if let sepIdx = matched.lastIndex(where: { $0 == "_" || $0 == "-" }) {
            let prefix = String(matched[..<sepIdx])
            return prefix.isEmpty ? nil : "\(prefix).\(file.pathExtension.lowercased())"
        }
        return nil
    }

    /// 自动测算首帧像素宽高与顶部非透明边 `top`。
    static func probeImage(at url: URL, measureTop: Bool) -> (width: CGFloat, height: CGFloat, top: CGFloat)? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        var width: CGFloat = 0
        var height: CGFloat = 0
        if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] {
            if let pw = props[kCGImagePropertyPixelWidth] as? NSNumber { width = CGFloat(pw.doubleValue) }
            if let ph = props[kCGImagePropertyPixelHeight] as? NSNumber { height = CGFloat(ph.doubleValue) }
        }
        if !measureTop && width > 0 && height > 0 {
            return (width, height, 0)
        }
        guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else {
            return width > 0 && height > 0 ? (width, height, 0) : nil
        }
        let imgW = width > 0 ? width : CGFloat(cgImage.width)
        let imgH = height > 0 ? height : CGFloat(cgImage.height)
        let top = measureTop ? detectOpaqueTop(cgImage) : 0
        return (imgW, imgH, top)
    }

    private static func detectOpaqueTop(_ image: CGImage) -> CGFloat {
        let alphaInfo = image.alphaInfo
        if alphaInfo == .none || alphaInfo == .noneSkipLast || alphaInfo == .noneSkipFirst {
            return 0
        }
        let w = image.width
        let h = image.height
        guard w > 0, h > 0, w <= 2048, h <= 2048 else { return 0 }
        var pixels = [UInt8](repeating: 0, count: w * h * 4)
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &pixels,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return 0 }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        for y in 0..<h {
            let rowStart = y * w * 4
            for x in 0..<w {
                if pixels[rowStart + x * 4 + 3] > 8 {
                    return CGFloat(y)
                }
            }
        }
        return 0
    }

    private static func isSymlink(atPath path: String) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: path),
              let type = attrs[.type] as? FileAttributeType else { return false }
        return type == .typeSymbolicLink
    }

    private static func trimmedString(_ raw: Any?) -> String? {
        guard let text = raw as? String else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func clampedRatio(_ raw: Any?, fallback: CGFloat) -> CGFloat {
        guard let val = (raw as? NSNumber)?.doubleValue, val.isFinite else { return fallback }
        return CGFloat(min(0.95, max(0.05, val)))
    }
}

/// 把 `{ "IDLE": ["a","b"] }` 这类"状态/动作 → 素材名"的表解析出来，
/// 顺手丢掉指向不存在素材的名字（素材表与素材不同步时不至于画空白）。
private func variantTable(_ raw: Any?, clips: [String: PetManifest.Clip]) -> [String: [String]] {
    guard let raw = raw as? [String: Any] else { return [:] }
    var table: [String: [String]] = [:]
    for (key, value) in raw {
        guard let list = value as? [String] else { continue }
        let existing = list.filter { clips[$0] != nil }
        if !existing.isEmpty { table[key] = existing }
    }
    return table
}

enum PetManifestError: Error, CustomStringConvertible {
    case malformed(String)

    var description: String {
        switch self {
        case .malformed(let detail): return "invalid pet manifest: \(detail)"
        }
    }
}
