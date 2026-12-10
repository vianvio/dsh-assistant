import Foundation
import AppKit
import IOKit

/// Observes macOS screen lock/unlock, system sleep/wake, and clamshell lid closed/open state
/// so the Mac built-in ear auto-suspends (releasing the microphone) when locked/closed and resumes upon unlock/open.
public final class MacPowerObserver {
    public typealias Handler = (_ event: String, _ shouldSuspend: Bool, _ reason: String?) -> Void

    private let onEvent: Handler
    private var tokens: [NSObjectProtocol] = []
    private var distTokens: [NSObjectProtocol] = []
    private var lidPollTimer: DispatchSourceTimer?
    private var screenLocked = false
    private var systemSleeping = false
    private var lidClosed = false
    private let lock = NSLock()

    public init(onEvent: @escaping Handler) {
        self.onEvent = onEvent
    }

    deinit {
        stop()
    }

    public var isSuspended: Bool {
        lock.lock()
        defer { lock.unlock() }
        return screenLocked || systemSleeping || lidClosed
    }

    public var suspendReason: String? {
        lock.lock()
        defer { lock.unlock() }
        if systemSleeping { return "system_sleep" }
        if lidClosed { return "lid_closed" }
        if screenLocked { return "screen_locked" }
        return nil
    }

    public func start() {
        lidClosed = Self.queryClamshellClosed()

        let dnc = DistributedNotificationCenter.default()
        distTokens.append(dnc.addObserver(
            forName: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.update(event: "screen_locked", locked: true)
        })
        distTokens.append(dnc.addObserver(
            forName: NSNotification.Name("com.apple.screenIsUnlocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.update(event: "screen_unlocked", locked: false)
        })

        let wsnc = NSWorkspace.shared.notificationCenter
        tokens.append(wsnc.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.update(event: "system_sleep", sleeping: true)
        })
        tokens.append(wsnc.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            let closed = Self.queryClamshellClosed()
            self?.update(event: "system_wake", sleeping: false, lid: closed)
        })

        // Lightweight low-frequency clamshell check (every 3s) for MacBooks with external display or lid close
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 3.0, repeating: 3.0)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let closedNow = Self.queryClamshellClosed()
            self.lock.lock()
            let prev = self.lidClosed
            self.lock.unlock()
            if closedNow != prev {
                self.update(event: closedNow ? "lid_closed" : "lid_opened", lid: closedNow)
            }
        }
        timer.resume()
        lidPollTimer = timer
    }

    public func stop() {
        lidPollTimer?.cancel()
        lidPollTimer = nil
        let dnc = DistributedNotificationCenter.default()
        for t in distTokens { dnc.removeObserver(t) }
        distTokens.removeAll()
        let wsnc = NSWorkspace.shared.notificationCenter
        for t in tokens { wsnc.removeObserver(t) }
        tokens.removeAll()
    }

    private func update(event: String, locked: Bool? = nil, sleeping: Bool? = nil, lid: Bool? = nil) {
        lock.lock()
        if let l = locked { screenLocked = l }
        if let s = sleeping { systemSleeping = s }
        if let c = lid { lidClosed = c }
        let suspended = screenLocked || systemSleeping || lidClosed
        let reason: String? = systemSleeping ? "system_sleep" : (lidClosed ? "lid_closed" : (screenLocked ? "screen_locked" : nil))
        lock.unlock()
        onEvent(event, suspended, reason)
    }

    /// Reads IOKit `IOPMrootDomain` `AppleClamshellState` (returns false on desktop Macs without a lid).
    public static func queryClamshellClosed() -> Bool {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        guard service != 0 else { return false }
        defer { IOObjectRelease(service) }
        guard let prop = IORegistryEntryCreateCFProperty(service, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() else {
            return false
        }
        return (prop as? Bool) ?? ((prop as? NSNumber)?.boolValue ?? false)
    }
}
