import Foundation

/// headless 运行器：**不建窗口**，但走与 PetController 同一套协议解析与同一套动画内核。
///
/// 为什么要有它：自检（`npm run verify`）与探针靠它确认"宿主发的消息真的被理解了"。
final class PetHeadless {
    private var manifest: PetManifest
    private let animation: PetAnimation
    private let builtinManifestURL: URL?
    private let channel: PetOutbound
    private var scale: Double
    private var bubbleEnabled: Bool
    private var currentSkinId: String
    private var availableSkins: [PetSkinMenuOption] = []
    private var assistantSessions: PetAssistantSessionsSnapshot = .empty
    /// 收到过哪些 kind（供 --dump-kinds 排查协议漂移）
    private(set) var seenKinds: [String] = []

    init(
        manifest: PetManifest,
        layout: PetLayoutStore,
        channel: PetOutbound = StdoutChannel(),
        builtinManifestURL: URL? = nil
    ) {
        self.manifest = manifest
        self.animation = PetAnimation(manifest: manifest)
        self.builtinManifestURL = builtinManifestURL
        self.channel = channel
        self.currentSkinId = manifest.id == "pack" ? "builtin" : manifest.id
        let saved = layout.load()
        self.scale = PetConfigRules.scale(saved?.scale ?? manifest.defaultScale ?? PetLayoutSnapshot.defaultScale)
        self.bubbleEnabled = saved?.bubbleEnabled ?? true
    }

    /// 处理一条已解析的消息；返回 false 表示该退出了。
    func apply(_ message: [String: Any]) -> Bool {
        let kind = PetProtocol.stringValue(message["kind"]) ?? ""
        seenKinds.append(kind)
        switch kind {
        case "hello":
            break
        case "skin":
            applySkin(message)
        case "skins":
            let list = PetSkinMenuOption.parseList(from: message)
            if !list.isEmpty { availableSkins = list }
            if let active = PetProtocol.stringValue(message["active"]) { currentSkinId = active }
        case "state":
            animation.applyState(stateOf(message) ?? .idle,
                                 message: PetProtocol.stringValue(message["message"]),
                                 detail: PetProtocol.stringValue(message["detail"]))
        case "pulse":
            animation.applyPulse(
                state: stateOf(message) ?? .success,
                ttlMs: PetProtocol.intValue(message["ttlMs"]) ?? 2000,
                message: PetProtocol.stringValue(message["message"]),
                resumeState: PetProtocol.stringValue(message["resumeState"]).flatMap(PetState.init(rawValue:))
            )
        case "overlay":
            animation.applyOverlay(
                clip: PetProtocol.stringValue(message["clip"]),
                action: PetProtocol.stringValue(message["action"]),
                message: PetProtocol.stringValue(message["message"]),
                ttlMs: PetProtocol.intValue(message["ttlMs"]) ?? 2000
            )
        case "notice":
            animation.applyNotice(
                id: PetProtocol.stringValue(message["id"]) ?? "",
                project: PetProtocol.stringValue(message["project"]) ?? "会话",
                state: stateOf(message) ?? .success,
                title: PetProtocol.stringValue(message["title"]) ?? "任务完成了",
                detail: PetProtocol.stringValue(message["detail"]) ?? "",
                action: PetProtocol.stringValue(message["action"]),
                sessionId: PetProtocol.stringValue(message["sessionId"])
            )
        case "notice-clear":
            animation.clearNotices(
                id: PetProtocol.stringValue(message["id"]),
                project: PetProtocol.stringValue(message["project"])
            )
        case "sessions":
            assistantSessions = PetAssistantSessionsSnapshot.parse(message)
        case "config":
            let patch = PetConfigRules.patch(from: message)
            if let value = patch.scale { scale = value }
            if let value = patch.bubbleEnabled { bubbleEnabled = value }
        case "command":
            break
        case "ping":
            channel.send(["kind": "pong"])
        case "shutdown":
            channel.send(["kind": "closed", "reason": "host"])
            return false
        default:
            channel.send(["kind": "error", "message": "unknown kind: \(kind)"])
        }
        return true
    }

    private func applySkin(_ message: [String: Any]) {
        let requestedId = PetProtocol.stringValue(message["id"]) ?? "builtin"
        let fallbackURL = PetProtocol.stringValue(message["fallbackManifestPath"]).map { URL(fileURLWithPath: $0) }
            ?? builtinManifestURL
        guard let targetPath = PetProtocol.stringValue(message["manifestPath"]) else { return }
        let targetURL = URL(fileURLWithPath: targetPath)
        if let loaded = try? PetManifest.load(from: targetURL, fallbackManifestURL: fallbackURL) {
            manifest = loaded.manifest
            animation.replaceManifest(loaded.manifest)
            currentSkinId = requestedId
            return
        }
        if let fallbackURL, fallbackURL.standardizedFileURL != targetURL.standardizedFileURL,
           let fallback = try? PetManifest.load(from: fallbackURL, fallbackManifestURL: nil) {
            manifest = fallback.manifest
            animation.replaceManifest(fallback.manifest)
            currentSkinId = "builtin"
        }
    }

    /// 自检用的自报（确认配置与形象热切换真的被应用了）。
    var snapshot: [String: Any] {
        [
            "state": animation.state.rawValue,
            "clip": animation.clipName,
            "scale": scale,
            "bubbleEnabled": bubbleEnabled,
            "bubble": animation.bubbleMessage ?? "",
            "notices": animation.notices.count,
            "assistantSessions": assistantSessions.sessions.count,
            "skin": currentSkinId,
            "skinsCount": availableSkins.count,
            "renderMode": manifest.renderMode.rawValue,
        ]
    }

    private func stateOf(_ message: [String: Any]) -> PetState? {
        PetProtocol.stringValue(message["state"]).flatMap(PetState.init(rawValue:))
    }
}
