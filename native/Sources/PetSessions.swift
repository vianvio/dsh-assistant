import Foundation

/// 宿主下发的小助理多对话快照（供宠物右键快捷打开会话窗口 & 快速回复使用）。
///
/// 保持纯数据与无 UI 依赖，方便 `native/Tests/main.swift` 直接覆盖解析、排序标签与二级菜单判定。
struct PetAssistantSession: Equatable {
    let sessionId: String
    let title: String
    let status: String
    let busy: Bool
    let blank: Bool
    let active: Bool
    let recent: Bool

    /// 右键菜单中的展示文案：标题 + 简洁运行态标签（等你确认 / 忙碌 / 最近）。
    var menuLabel: String {
        var tags: [String] = []
        if status == "waiting" {
            tags.append("等你确认")
        } else if busy {
            tags.append("忙碌")
        }
        if recent {
            tags.append("最近")
        }
        if tags.isEmpty { return title }
        return "\(title)（\(tags.joined(separator: " · "))）"
    }
}

struct PetAssistantSessionsSnapshot: Equatable {
    let activeSessionId: String?
    let recentSessionId: String?
    let sessions: [PetAssistantSession]

    static let empty = PetAssistantSessionsSnapshot(activeSessionId: nil, recentSessionId: nil, sessions: [])

    /// 多个小助理对话时使用二级菜单选择；0 或 1 个时直接一级菜单项触发。
    var usesSubmenu: Bool {
        sessions.count > 1
    }

    var activeSession: PetAssistantSession? {
        if let activeSessionId, let hit = sessions.first(where: { $0.sessionId == activeSessionId }) {
            return hit
        }
        return sessions.first(where: { $0.active }) ?? sessions.first
    }

    var recentSession: PetAssistantSession? {
        if let recentSessionId, let hit = sessions.first(where: { $0.sessionId == recentSessionId }) {
            return hit
        }
        return sessions.first(where: { $0.recent }) ?? activeSession ?? sessions.first
    }

    /// 解析宿主下发的 `kind: "sessions"` 消息。
    static func parse(_ message: [String: Any]) -> PetAssistantSessionsSnapshot {
        let rawList = message["sessions"] as? [[String: Any]] ?? []
        var items: [PetAssistantSession] = []
        var seen = Set<String>()
        for raw in rawList {
            guard let sid = PetProtocol.stringValue(raw["sessionId"]), !seen.contains(sid) else { continue }
            seen.insert(sid)
            let title = PetProtocol.stringValue(raw["title"]) ?? "小助理"
            let status = PetProtocol.stringValue(raw["status"]) ?? "idle"
            let busy = (raw["busy"] as? Bool) ?? (status == "working" || status == "thinking" || status == "waiting")
            let blank = (raw["blank"] as? Bool) ?? false
            let active = (raw["active"] as? Bool) ?? false
            let recent = (raw["recent"] as? Bool) ?? false
            items.append(PetAssistantSession(
                sessionId: sid,
                title: title,
                status: status,
                busy: busy,
                blank: blank,
                active: active,
                recent: recent
            ))
        }
        let activeId = PetProtocol.stringValue(message["activeSessionId"])
            ?? items.first(where: { $0.active })?.sessionId
            ?? items.first?.sessionId
        let recentId = PetProtocol.stringValue(message["recentSessionId"])
            ?? items.first(where: { $0.recent })?.sessionId
            ?? activeId
        return PetAssistantSessionsSnapshot(
            activeSessionId: activeId,
            recentSessionId: recentId,
            sessions: items
        )
    }
}
