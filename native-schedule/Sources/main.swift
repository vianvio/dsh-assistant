import AppKit
import EventKit
import Foundation

struct CalendarEventDTO: Codable {
    let id: String
    let title: String
    let calendarName: String
    let calendarSource: String
    let startAt: String?
    let endAt: String?
    let isAllDay: Bool
    let location: String
    let notes: String
}

struct ReminderDTO: Codable {
    let id: String
    let title: String
    let listName: String
    let dueAt: String?
    let priority: Int
    let notes: String
}

struct ScheduleResultDTO: Codable {
    let ok: Bool
    let protocolVersion: String
    let helper: String
    let evAuth: Int
    let remAuth: Int
    let calendarCount: Int
    let reminderListCount: Int
    let events: [CalendarEventDTO]
    let reminders: [ReminderDTO]
    let errors: [String]
}

struct ProbeResultDTO: Codable {
    let ok: Bool
    let protocolVersion: String
    let platform: String
    let helper: String
}

private func parseArgs(_ args: [String]) -> [String: String] {
    var map: [String: String] = [:]
    var i = 1
    while i < args.count {
        let key = args[i]
        if key.hasPrefix("--") {
            let name = String(key.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                map[name] = args[i + 1]
                i += 2
            } else {
                map[name] = "1"
                i += 1
            }
        } else {
            i += 1
        }
    }
    return map
}

private func boolArg(_ args: [String: String], _ key: String, default defaultValue: Bool) -> Bool {
    guard let raw = args[key]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty else {
        return defaultValue
    }
    if raw == "1" || raw == "true" || raw == "yes" { return true }
    if raw == "0" || raw == "false" || raw == "no" { return false }
    return defaultValue
}

private func intArg(_ args: [String: String], _ key: String, default defaultValue: Int, min minVal: Int, max maxVal: Int) -> Int {
    guard let raw = args[key], let parsed = Int(raw) else { return defaultValue }
    return Swift.max(minVal, Swift.min(maxVal, parsed))
}

private func doubleArg(_ args: [String: String], _ key: String, default defaultValue: Double) -> Double {
    guard let raw = args[key], let parsed = Double(raw), parsed.isFinite else { return defaultValue }
    return parsed
}

private func clipText(_ raw: String?, _ maxLen: Int) -> String {
    guard let raw = raw else { return "" }
    let collapsed = raw
        .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    if collapsed.isEmpty { return "" }
    if collapsed.count <= maxLen { return collapsed }
    let idx = collapsed.index(collapsed.startIndex, offsetBy: max(1, maxLen - 1))
    return String(collapsed[..<idx]) + "…"
}

private func mapAuthStatus(_ status: EKAuthorizationStatus) -> Int {
    if #available(macOS 14.0, *) {
        switch status {
        case .notDetermined: return 0
        case .restricted: return 1
        case .denied: return 2
        case .fullAccess: return 3
        case .writeOnly: return 4
        @unknown default: return status.rawValue
        }
    } else {
        return status.rawValue
    }
}

private func waitWithRunLoop(timeoutSec: Double, doneCheck: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSec)
    while !doneCheck() && Date() < deadline {
        RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    return doneCheck()
}

private func writeOutput<T: Encodable>(_ payload: T, outPath: String?) -> Int32 {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    guard let data = try? encoder.encode(payload) else {
        fputs("{\"ok\":false,\"error\":\"encode_failed\"}\n", stderr)
        return 1
    }
    if let outPath = outPath, !outPath.isEmpty {
        let targetURL = URL(fileURLWithPath: outPath)
        let tmpURL = URL(fileURLWithPath: outPath + ".tmp-\(ProcessInfo.processInfo.processIdentifier)")
        do {
            try data.write(to: tmpURL, options: [.atomic])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmpURL.path)
            if FileManager.default.fileExists(atPath: targetURL.path) {
                try FileManager.default.removeItem(at: targetURL)
            }
            try FileManager.default.moveItem(at: tmpURL, to: targetURL)
            return 0
        } catch {
            try? FileManager.default.removeItem(at: tmpURL)
            fputs("write_output_failed: \(error.localizedDescription)\n", stderr)
            return 1
        }
    } else {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
        return 0
    }
}

let args = parseArgs(CommandLine.arguments)
let outPath = args["out"]

if boolArg(args, "probe", default: false) {
    let probe = ProbeResultDTO(
        ok: true,
        protocolVersion: "schedule-v1",
        platform: "darwin",
        helper: "dsh-assistant-schedule"
    )
    exit(writeOutput(probe, outPath: outPath))
}

let includeCalendar = boolArg(args, "include-calendar", default: true)
let includeReminders = boolArg(args, "include-reminders", default: true)
let requestPermission = boolArg(args, "request-permission", default: false)
let nowEpoch = Date().timeIntervalSince1970
let startEpoch = doubleArg(args, "start-epoch", default: nowEpoch - 12 * 3600)
let endEpoch = doubleArg(args, "end-epoch", default: nowEpoch + 48 * 3600)
let maxEvents = intArg(args, "max-events", default: 30, min: 1, max: 80)
let maxReminders = intArg(args, "max-reminders", default: 30, min: 1, max: 80)

let isoFormatter = ISO8601DateFormatter()
isoFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

var evAuth = mapAuthStatus(EKEventStore.authorizationStatus(for: .event))
var remAuth = mapAuthStatus(EKEventStore.authorizationStatus(for: .reminder))
var errors: [String] = []
var eventsOut: [CalendarEventDTO] = []
var remindersOut: [ReminderDTO] = []
var calendarCount = 0
var reminderListCount = 0

let needsStore = (includeCalendar && (evAuth == 3 || (requestPermission && evAuth == 0)))
    || (includeReminders && (remAuth == 3 || (requestPermission && remAuth == 0)))

if needsStore {
    if requestPermission && (evAuth == 0 || remAuth == 0) {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.activate(ignoringOtherApps: true)
    }

    var store = EKEventStore()
    var permissionJustGranted = false

    if includeCalendar && requestPermission && evAuth == 0 {
        let lock = NSLock()
        var done = false
        var authErr: String?
        let finish: (Bool, Error?) -> Void = { _, err in
            lock.lock()
            if let err = err { authErr = err.localizedDescription }
            done = true
            lock.unlock()
        }
        if #available(macOS 14.0, *) {
            store.requestFullAccessToEvents(completion: finish)
        } else {
            store.requestAccess(to: .event, completion: finish)
        }
        let completed = waitWithRunLoop(timeoutSec: 22.0) {
            lock.lock()
            let isDone = done
            lock.unlock()
            return isDone
        }
        evAuth = mapAuthStatus(EKEventStore.authorizationStatus(for: .event))
        if evAuth == 3 { permissionJustGranted = true }
        if !completed {
            errors.append("calendar_auth_timeout")
        } else if let authErr = authErr, evAuth != 3 {
            errors.append("calendar_auth:\(clipText(authErr, 120))")
        }
    }

    if includeReminders && requestPermission && remAuth == 0 {
        let lock = NSLock()
        var done = false
        var authErr: String?
        let finish: (Bool, Error?) -> Void = { _, err in
            lock.lock()
            if let err = err { authErr = err.localizedDescription }
            done = true
            lock.unlock()
        }
        if #available(macOS 14.0, *) {
            store.requestFullAccessToReminders(completion: finish)
        } else {
            store.requestAccess(to: .reminder, completion: finish)
        }
        let completed = waitWithRunLoop(timeoutSec: 22.0) {
            lock.lock()
            let isDone = done
            lock.unlock()
            return isDone
        }
        remAuth = mapAuthStatus(EKEventStore.authorizationStatus(for: .reminder))
        if remAuth == 3 { permissionJustGranted = true }
        if !completed {
            errors.append("reminders_auth_timeout")
        } else if let authErr = authErr, remAuth != 3 {
            errors.append("reminders_auth:\(clipText(authErr, 120))")
        }
    }

    // 首次授权后重建 EKEventStore，确保 macOS 立即加载所有 iCloud / CalDAV / 订阅日历
    if permissionJustGranted {
        store.reset()
        store = EKEventStore()
    }

    if includeCalendar && evAuth == 3 {
        let startDate = Date(timeIntervalSince1970: startEpoch)
        let endDate = Date(timeIntervalSince1970: endEpoch)
        let calendars = store.calendars(for: .event)
        calendarCount = calendars.count
        if !calendars.isEmpty {
            let predicate = store.predicateForEvents(withStart: startDate, end: endDate, calendars: calendars)
            let rawEvents = store.events(matching: predicate)
            var seenKeys = Set<String>()
            for ev in rawEvents {
                let title = clipText(ev.title, 120)
                if title.isEmpty { continue }
                let startIso = ev.startDate.map { isoFormatter.string(from: $0) }
                let endIso = ev.endDate.map { isoFormatter.string(from: $0) }
                let rawId = ev.eventIdentifier ?? "\(title):\(startIso ?? "")"
                let dedupeKey = "\(rawId)|\(startIso ?? "")"
                if seenKeys.contains(dedupeKey) { continue }
                seenKeys.insert(dedupeKey)
                eventsOut.append(CalendarEventDTO(
                    id: clipText(rawId, 160),
                    title: title,
                    calendarName: clipText(ev.calendar?.title, 60),
                    calendarSource: clipText(ev.calendar?.source?.title, 60),
                    startAt: startIso,
                    endAt: endIso,
                    isAllDay: ev.isAllDay,
                    location: clipText(ev.location, 100),
                    notes: clipText(ev.notes, 180)
                ))
            }
            eventsOut.sort { ($0.startAt ?? "") < ($1.startAt ?? "") }
            if eventsOut.count > maxEvents {
                eventsOut = Array(eventsOut.prefix(maxEvents))
            }
        }
    }

    if includeReminders && remAuth == 3 {
        let remCals = store.calendars(for: .reminder)
        reminderListCount = remCals.count
        if !remCals.isEmpty {
            let predicate = store.predicateForIncompleteReminders(
                withDueDateStarting: nil,
                ending: nil,
                calendars: remCals
            )
            let lock = NSLock()
            var done = false
            var fetched: [EKReminder] = []
            store.fetchReminders(matching: predicate) { items in
                lock.lock()
                fetched = items ?? []
                done = true
                lock.unlock()
            }
            let completed = waitWithRunLoop(timeoutSec: 6.0) {
                lock.lock()
                let isDone = done
                lock.unlock()
                return isDone
            }
            if !completed {
                errors.append("reminders_fetch_timeout")
            } else {
                let cal = Calendar.current
                for rem in fetched {
                    let title = clipText(rem.title, 120)
                    if title.isEmpty { continue }
                    var dueIso: String? = nil
                    if let dc = rem.dueDateComponents, let dt = cal.date(from: dc) {
                        dueIso = isoFormatter.string(from: dt)
                    }
                    remindersOut.append(ReminderDTO(
                        id: clipText(rem.calendarItemIdentifier, 160),
                        title: title,
                        listName: clipText(rem.calendar?.title, 60),
                        dueAt: dueIso,
                        priority: rem.priority,
                        notes: clipText(rem.notes, 180)
                    ))
                }
                remindersOut.sort { lhs, rhs in
                    let da = lhs.dueAt ?? "9999"
                    let db = rhs.dueAt ?? "9999"
                    if da != db { return da < db }
                    let pa = lhs.priority > 0 ? lhs.priority : 9
                    let pb = rhs.priority > 0 ? rhs.priority : 9
                    return pa < pb
                }
                if remindersOut.count > maxReminders {
                    remindersOut = Array(remindersOut.prefix(maxReminders))
                }
            }
        }
    }
}

let result = ScheduleResultDTO(
    ok: true,
    protocolVersion: "schedule-v1",
    helper: "dsh-assistant-schedule",
    evAuth: evAuth,
    remAuth: remAuth,
    calendarCount: calendarCount,
    reminderListCount: reminderListCount,
    events: eventsOut,
    reminders: remindersOut,
    errors: errors
)
exit(writeOutput(result, outPath: outPath))
