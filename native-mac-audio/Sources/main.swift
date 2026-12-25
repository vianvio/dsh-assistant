import Foundation
import AppKit

private let collectorVersion = "0.6.0"
private let stdoutLock = NSLock()

func logErr(_ msg: String) {
    try? FileHandle.standardError.write(contentsOf: Data(("[mac-audio] " + msg + "\n").utf8))
}

func emitEvent(_ kind: String, _ fields: [String: Any] = [:]) {
    guard let line = MacAudioProtocol.encodeEvent(kind, fields: fields) else { return }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
}

func argValue(_ args: [String], _ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func hasFlag(_ args: [String], _ flag: String) -> Bool {
    args.contains(flag)
}

func macOSVersionString() -> String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
}

func systemAudioSupportedOnOS() -> Bool {
    if #available(macOS 14.2, *) { return true }
    return false
}

// MARK: - Headless Protocol Self-Check Mode

func runHeadlessMode() -> Never {
    var captureMode: MacCaptureMode = .off
    var desiredMode: MacCaptureMode = .off
    var enableSystemAudio = true
    var excludeMusicApps = true
    var excludedBundleIds = MacSystemAudioProcessFilter.defaultExcludedBundleIds
    var muted = false
    let sysSupported = systemAudioSupportedOnOS()

    func emitHeadlessResult(requestId: String?, degraded: Bool = false) {
        let capturing = captureMode != .off && (captureMode == .micAndSystem || sysSupported)
        let micActive = capturing && captureMode == .micAndSystem
        let sysActive = capturing && sysSupported && (captureMode == .systemOnly || enableSystemAudio)
        emitEvent("capture_result", [
            "requestId": requestId ?? "",
            "ok": true,
            "capturing": capturing,
            "captureReady": capturing,
            "captureMode": captureMode.rawValue,
            "desiredCaptureMode": desiredMode.rawValue,
            "micActive": micActive,
            "micDeviceName": micActive ? "Headless Built-in Mic" : "",
            "systemAudioSupported": sysSupported,
            "systemAudioActive": sysActive,
            "excludeMusicApps": excludeMusicApps,
            "excludedApps": [],
            "excludedProcessCount": 0,
            "degraded": degraded,
            "muted": muted,
            "headless": true,
        ])
    }

    func emitHeadlessState(detail: String? = nil) {
        let capturing = captureMode != .off && (captureMode == .micAndSystem || sysSupported)
        let micActive = capturing && captureMode == .micAndSystem
        let sysActive = capturing && sysSupported && (captureMode == .systemOnly || enableSystemAudio)
        var payload: [String: Any] = [
            "state": muted ? "muted" : (capturing ? "listening" : "standby"),
            "capturing": capturing,
            "captureMode": captureMode.rawValue,
            "desiredCaptureMode": desiredMode.rawValue,
            "micActive": micActive,
            "muted": muted,
            "suspended": false,
            "systemAudioSupported": sysSupported,
            "systemAudioActive": sysActive,
            "excludeMusicApps": excludeMusicApps,
            "excludedApps": [],
            "excludedProcessCount": 0,
            "headless": true,
        ]
        if let d = detail { payload["detail"] = d }
        emitEvent("state", payload)
    }

    emitEvent("ready", [
        "version": collectorVersion,
        "headless": true,
        "platform": "darwin",
        "macosVersion": macOSVersionString(),
        "micAuth": "headless",
        "builtInMicAvailable": true,
        "builtInMicName": "Headless Built-in Mic",
        "systemAudioSupported": sysSupported,
        "excludeMusicApps": excludeMusicApps,
        "supportedCommands": ["hello", "ping", "status", "set_capture_mode", "start_capture", "stop_capture", "set_mute", "set_system_audio_filter", "shutdown"],
    ])
    while let line = readLine(strippingNewline: true) {
        guard let cmd = MacAudioProtocol.decodeCommand(from: line) else {
            emitEvent("error", ["code": "invalid_command", "message": "无法解析宿主指令"])
            continue
        }
        switch cmd.kind {
        case "hello":
            if let ex = cmd.excludeMusicApps { excludeMusicApps = ex }
            if let list = cmd.excludedBundleIds { excludedBundleIds = MacSystemAudioProcessFilter.normalizeBlacklist(list) }
            emitHeadlessState(detail: "headless-ready")
        case "set_system_audio_filter":
            if let ex = cmd.excludeMusicApps { excludeMusicApps = ex }
            if let list = cmd.excludedBundleIds { excludedBundleIds = MacSystemAudioProcessFilter.normalizeBlacklist(list) }
            emitEvent("filter_result", [
                "requestId": cmd.requestId ?? "",
                "ok": true,
                "excludeMusicApps": excludeMusicApps,
                "excludedBundleIds": excludedBundleIds,
                "excludedApps": [],
                "excludedProcessCount": 0,
                "headless": true,
            ])
            emitHeadlessState()
        case "ping":
            let capturing = captureMode != .off
            emitEvent("pong", [
                "requestId": cmd.requestId ?? "",
                "capturing": capturing,
                "captureMode": captureMode.rawValue,
                "micActive": capturing && captureMode == .micAndSystem,
                "systemAudioActive": capturing && sysSupported && (captureMode == .systemOnly || enableSystemAudio),
                "muted": muted,
                "suspended": false,
                "headless": true,
            ])
        case "status":
            let capturing = captureMode != .off
            emitEvent("device_status", [
                "requestId": cmd.requestId ?? "",
                "capturing": capturing,
                "captureMode": captureMode.rawValue,
                "desiredCaptureMode": desiredMode.rawValue,
                "micActive": capturing && captureMode == .micAndSystem,
                "muted": muted,
                "suspended": false,
                "micAuth": "headless",
                "micDeviceName": "Headless Built-in Mic",
                "systemAudioSupported": sysSupported,
                "systemAudioActive": capturing && sysSupported && (captureMode == .systemOnly || enableSystemAudio),
                "headless": true,
            ])
        case "set_capture_mode":
            let target = cmd.mode ?? .off
            desiredMode = target
            if let sys = cmd.enableSystemAudio { enableSystemAudio = sys }
            captureMode = muted ? .off : target
            emitHeadlessResult(requestId: cmd.requestId, degraded: target == .systemOnly && !sysSupported)
            emitHeadlessState()
        case "start_capture":
            desiredMode = .micAndSystem
            if let sys = cmd.enableSystemAudio { enableSystemAudio = sys }
            captureMode = muted ? .off : .micAndSystem
            emitHeadlessResult(requestId: cmd.requestId)
            emitHeadlessState()
        case "stop_capture":
            desiredMode = .off
            captureMode = .off
            emitHeadlessResult(requestId: cmd.requestId)
            emitHeadlessState()
        case "set_mute":
            muted = cmd.muted ?? true
            captureMode = muted ? .off : desiredMode
            emitHeadlessState()
            emitHeadlessResult(requestId: cmd.requestId)
        case "shutdown":
            emitEvent("goodbye", ["reason": cmd.reason ?? "shutdown"])
            exit(0)
        default:
            emitEvent("error", ["code": "unknown_command", "message": "未知指令: \(cmd.kind)"])
        }
    }
    emitEvent("goodbye", ["reason": "stdin_eof"])
    exit(0)
}

// MARK: - Daemon Coordinator

final class MacAudioDaemon: MacAudioEngineDelegate {
    let engine: MacAudioEngine
    private var powerObserver: MacPowerObserver?
    private let stateLock = NSLock()
    private var desiredMode: MacCaptureMode = .off
    private var muted = false
    private var suspended = false
    private var suspendReason: String?
    private var lastEnableSystemAudio = true
    private var lastMicDeviceName: String?
    private var lastMicTransport: String?
    private var lastSystemAudioDetail: String?
    private var lastSystemAudioFallback: String?
    private var shuttingDown = false
    private var pendingModeTask: Task<Void, Never>?

    init(outDir: URL, chunkMs: Int, vadThreshold: Double, vadHangoverMs: Int, vadIdleCloseMs: Int, enableSystemAudio: Bool) {
        self.lastEnableSystemAudio = enableSystemAudio
        self.engine = MacAudioEngine(
            outDir: outDir,
            chunkMs: chunkMs,
            vadThreshold: vadThreshold,
            vadHangoverMs: vadHangoverMs,
            vadIdleCloseMs: vadIdleCloseMs,
            enableSystemAudio: enableSystemAudio
        )
        self.engine.logHandler = { logErr($0) }
        self.engine.delegate = self
        self.engine.onSystemAudioFilterChanged = { [weak self] _ in
            self?.emitState(detail: nil)
        }
    }

    /// 严格串行化所有异步模式切换（set_capture_mode / unmute / power_resume），
    /// 彻底杜绝并发 Task 乱序完成导致旧 mic_and_system 反向覆盖新 system_only。
    private func enqueueCaptureModeChange(
        _ targetMode: MacCaptureMode,
        requestId: String?,
        enableSystemAudio: Bool,
        reason: String
    ) {
        let prevTask: Task<Void, Never>? = withStateLock { pendingModeTask }
        let nextTask = Task { [weak self] in
            await prevTask?.value
            await self?.applyCaptureMode(targetMode, requestId: requestId, enableSystemAudio: enableSystemAudio, reason: reason)
        }
        withStateLock {
            pendingModeTask = nextTask
        }
    }

    func start() {
        let devices = MacAudioDeviceSelector.enumerateInputDevices()
        let selection = MacAudioDeviceSelector.selectBestInputDevice(from: devices)
        let micName = selection.device?.name
        let micTransport = selection.device?.transportLabel
        withStateLock {
            lastMicDeviceName = micName
            lastMicTransport = micTransport
        }

        let observer = MacPowerObserver { [weak self] event, shouldSuspend, reason in
            self?.handlePowerEvent(event: event, shouldSuspend: shouldSuspend, reason: reason)
        }
        observer.start()
        self.powerObserver = observer
        withStateLock {
            self.suspended = observer.isSuspended
            self.suspendReason = observer.suspendReason
        }

        emitEvent("ready", [
            "version": collectorVersion,
            "headless": false,
            "platform": "darwin",
            "macosVersion": macOSVersionString(),
            "micAuth": MacAudioEngine.microphoneAuthStatus(),
            "builtInMicAvailable": selection.device != nil,
            "builtInMicName": micName ?? "",
            "micTransportType": micTransport ?? "",
            "systemAudioSupported": systemAudioSupportedOnOS(),
            "excludeMusicApps": engine.currentSystemAudioStatus.excludeMusicApps,
            "supportedCommands": ["hello", "ping", "status", "set_capture_mode", "start_capture", "stop_capture", "set_mute", "set_system_audio_filter", "shutdown"],
        ])

        startStdinListener()
    }

    func shutdown(reason: String) -> Never {
        let already = withStateLock { () -> Bool in
            if shuttingDown { return true }
            shuttingDown = true
            desiredMode = .off
            return false
        }
        if already { exit(0) }

        powerObserver?.stop()
        engine.stopCapture(reason: "shutdown")
        engine.flushDelegateEvents()
        emitEvent("goodbye", ["reason": reason])
        exit(0)
    }

    private func startStdinListener() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard let self else { break }
                guard let cmd = MacAudioProtocol.decodeCommand(from: line) else {
                    emitEvent("error", ["code": "invalid_command", "message": "无法解析宿主指令"])
                    continue
                }
                self.handleCommand(cmd)
            }
            self?.shutdown(reason: "stdin_eof")
        }
    }

    private func handleCommand(_ cmd: MacAudioProtocol.IncomingCommand) {
        switch cmd.kind {
        case "hello":
            if cmd.excludeMusicApps != nil || cmd.excludedBundleIds != nil {
                let nextEnabled = cmd.excludeMusicApps ?? engine.currentSystemAudioStatus.excludeMusicApps
                _ = engine.updateSystemAudioFilter(excludeMusicApps: nextEnabled, excludedBundleIds: cmd.excludedBundleIds)
            }
            emitStatus(kind: "device_status", requestId: cmd.requestId)
            emitState(detail: nil)

        case "ping":
            let snap = snapshotFlags()
            emitEvent("pong", [
                "requestId": cmd.requestId ?? "",
                "capturing": engine.isCapturing,
                "captureMode": engine.captureMode.rawValue,
                "desiredCaptureMode": snap.desiredMode.rawValue,
                "micActive": engine.isMicActive,
                "armed": snap.desiredMode != .off,
                "muted": snap.muted,
                "suspended": snap.suspended,
                "systemAudioActive": engine.currentSystemAudioStatus.active,
                "micAuth": MacAudioEngine.microphoneAuthStatus(),
            ])

        case "status":
            emitStatus(kind: "device_status", requestId: cmd.requestId)

        case "set_system_audio_filter":
            let nextEnabled = cmd.excludeMusicApps ?? engine.currentSystemAudioStatus.excludeMusicApps
            let st = engine.updateSystemAudioFilter(excludeMusicApps: nextEnabled, excludedBundleIds: cmd.excludedBundleIds)
            emitEvent("filter_result", [
                "requestId": cmd.requestId ?? "",
                "ok": true,
                "excludeMusicApps": st.excludeMusicApps,
                "excludedApps": st.excludedApps,
                "excludedProcessCount": st.excludedProcessCount,
                "systemAudioActive": st.active,
            ])
            emitState(detail: st.detail)

        case "set_capture_mode":
            if cmd.excludeMusicApps != nil || cmd.excludedBundleIds != nil {
                let nextEnabled = cmd.excludeMusicApps ?? engine.currentSystemAudioStatus.excludeMusicApps
                _ = engine.updateSystemAudioFilter(excludeMusicApps: nextEnabled, excludedBundleIds: cmd.excludedBundleIds)
            }
            let targetMode = cmd.mode ?? .off
            requestCaptureModeChange(
                targetMode: targetMode,
                requestId: cmd.requestId,
                enableSystemAudio: cmd.enableSystemAudio,
                reason: cmd.reason ?? "set_capture_mode"
            )

        case "start_capture":
            requestCaptureModeChange(
                targetMode: .micAndSystem,
                requestId: cmd.requestId,
                enableSystemAudio: cmd.enableSystemAudio,
                reason: cmd.reason ?? "start_capture"
            )

        case "stop_capture":
            requestCaptureModeChange(
                targetMode: .off,
                requestId: cmd.requestId,
                enableSystemAudio: nil,
                reason: cmd.reason ?? "stop_capture"
            )

        case "set_mute":
            let nextMuted = cmd.muted ?? true
            let (resumeMode, wantSys): (MacCaptureMode, Bool) = withStateLock {
                muted = nextMuted
                let modeToResume = (!nextMuted && !suspended) ? desiredMode : .off
                return (modeToResume, lastEnableSystemAudio)
            }

            if nextMuted {
                engine.stopCapture(reason: cmd.reason ?? "manual_mute")
                emitEvent("capture_result", [
                    "requestId": cmd.requestId ?? "",
                    "ok": true,
                    "capturing": false,
                    "captureMode": MacCaptureMode.off.rawValue,
                    "micActive": false,
                    "systemAudioActive": false,
                    "muted": true,
                ])
                emitState(detail: "已临时静音（麦克风与系统音频均已释放）")
            } else if resumeMode != .off {
                enqueueCaptureModeChange(resumeMode, requestId: cmd.requestId, enableSystemAudio: wantSys, reason: "unmute_resume")
            } else {
                emitEvent("capture_result", [
                    "requestId": cmd.requestId ?? "",
                    "ok": true,
                    "capturing": false,
                    "captureMode": MacCaptureMode.off.rawValue,
                    "micActive": false,
                    "systemAudioActive": false,
                    "muted": false,
                ])
                emitState(detail: "已恢复听觉仲裁")
            }

        case "shutdown":
            shutdown(reason: cmd.reason ?? "shutdown")

        default:
            emitEvent("error", ["code": "unknown_command", "message": "未知指令: \(cmd.kind)"])
        }
    }

    private func requestCaptureModeChange(
        targetMode: MacCaptureMode,
        requestId: String?,
        enableSystemAudio: Bool?,
        reason: String
    ) {
        let (isMuted, isSusp, suspReason, wantSys): (Bool, Bool, String?, Bool) = withStateLock {
            desiredMode = targetMode
            if let sysFlag = enableSystemAudio { lastEnableSystemAudio = sysFlag }
            return (muted, suspended, suspendReason, lastEnableSystemAudio)
        }

        if targetMode == .off {
            engine.stopCapture(reason: reason)
            emitEvent("capture_result", [
                "requestId": requestId ?? "",
                "ok": true,
                "capturing": false,
                "captureMode": MacCaptureMode.off.rawValue,
                "desiredCaptureMode": MacCaptureMode.off.rawValue,
                "micActive": false,
                "systemAudioSupported": engine.currentSystemAudioStatus.supported,
                "systemAudioActive": false,
                "reason": reason,
            ])
            emitState(detail: "已释放 Mac 麦克风与系统音频待命")
            return
        }

        if isMuted {
            emitEvent("capture_result", [
                "requestId": requestId ?? "",
                "ok": true,
                "capturing": false,
                "captureMode": MacCaptureMode.off.rawValue,
                "desiredCaptureMode": targetMode.rawValue,
                "micActive": false,
                "systemAudioActive": false,
                "muted": true,
                "detail": "当前处于临时静音状态，保持麦克风与系统音频释放",
            ])
            emitState(detail: "已临时静音（麦克风与系统音频均已释放）")
            return
        }
        if isSusp {
            emitEvent("capture_result", [
                "requestId": requestId ?? "",
                "ok": true,
                "capturing": false,
                "captureMode": MacCaptureMode.off.rawValue,
                "desiredCaptureMode": targetMode.rawValue,
                "micActive": false,
                "systemAudioActive": false,
                "suspended": true,
                "suspendReason": suspReason ?? "suspended",
                "detail": "锁屏/合盖自动挂起中，解锁开盖后将自动恢复",
            ])
            emitState(detail: "锁屏/合盖已自动挂起（麦克风与系统音频已释放）")
            return
        }

        enqueueCaptureModeChange(targetMode, requestId: requestId, enableSystemAudio: wantSys, reason: reason)
    }

    private func withStateLock<T>(_ body: () -> T) -> T {
        stateLock.lock()
        defer { stateLock.unlock() }
        return body()
    }

    private func applyCaptureMode(
        _ targetMode: MacCaptureMode,
        requestId: String?,
        enableSystemAudio: Bool,
        reason: String
    ) async {
        // 排队期间若已进入静音、挂起或关闭状态，绝不执行过时模式拉起麦克风
        let guardSnap: (muted: Bool, suspended: Bool, shuttingDown: Bool, desired: MacCaptureMode) = withStateLock {
            (muted, suspended, shuttingDown, desiredMode)
        }
        if guardSnap.shuttingDown { return }
        if guardSnap.muted || guardSnap.suspended {
            emitEvent("capture_result", [
                "requestId": requestId ?? "",
                "ok": true,
                "capturing": false,
                "captureMode": MacCaptureMode.off.rawValue,
                "desiredCaptureMode": guardSnap.desired.rawValue,
                "micActive": false,
                "systemAudioActive": false,
                "muted": guardSnap.muted,
                "suspended": guardSnap.suspended,
            ])
            return
        }
        let res = await engine.setCaptureMode(targetMode, enableSystemAudio: enableSystemAudio, reason: reason)
        let desired = withStateLock { () -> MacCaptureMode in
            if let name = res.micDeviceName, !name.isEmpty { lastMicDeviceName = name }
            if let tr = res.micTransportType, !tr.isEmpty { lastMicTransport = tr }
            lastSystemAudioDetail = res.systemAudioDetail
            lastSystemAudioFallback = res.systemAudioFallbackReason
            return desiredMode
        }

        var payload: [String: Any] = [
            "requestId": requestId ?? "",
            "ok": res.ok,
            "capturing": res.capturing,
            "captureMode": res.captureMode.rawValue,
            "desiredCaptureMode": desired.rawValue,
            "micActive": res.micActive,
            "degraded": res.degraded,
            "micAuth": res.micAuth,
            "micDeviceName": res.micDeviceName ?? "",
            "micDeviceUid": res.micDeviceUid ?? "",
            "micTransportType": res.micTransportType ?? "",
            "systemAudioSupported": res.systemAudioSupported,
            "systemAudioActive": res.systemAudioActive,
            "excludeMusicApps": engine.currentSystemAudioStatus.excludeMusicApps,
            "excludedApps": engine.currentSystemAudioStatus.excludedApps,
            "excludedProcessCount": engine.currentSystemAudioStatus.excludedProcessCount,
        ]
        if let d = res.systemAudioDetail { payload["systemAudioDetail"] = d }
        if let f = res.systemAudioFallbackReason { payload["systemAudioFallbackReason"] = f }
        if let mf = res.micFallbackReason { payload["micFallbackReason"] = mf }
        if let ec = res.errorCode { payload["errorCode"] = ec }
        if let em = res.errorMessage { payload["error"] = em }
        emitEvent("capture_result", payload)

        if res.ok {
            let detail: String
            switch res.captureMode {
            case .systemOnly:
                detail = res.systemAudioActive
                    ? "仅监听 Mac 系统音频（内置麦克风已释放，无音频播放时静音休眠）"
                    : (res.systemAudioDetail ?? "系统音频回环未就绪，已释放麦克风待命")
            case .micAndSystem:
                detail = res.systemAudioActive
                    ? "Mac 内置麦克风 + 系统音频回环监听中（静音自动休眠）"
                    : (res.systemAudioDetail ?? "Mac 内置麦克风监听中（静音自动休眠）")
            case .off:
                detail = "已释放 Mac 麦克风与系统音频待命"
            }
            emitState(detail: detail)
        } else {
            let mapped = res.errorCode == "mic_unauthorized" ? "unauthorized" : "degraded"
            emitState(forcedState: mapped, detail: res.errorMessage ?? "Mac 音频采集启动失败")
        }
    }

    private func handlePowerEvent(event: String, shouldSuspend: Bool, reason: String?) {
        let (resumeMode, wantSys): (MacCaptureMode, Bool) = withStateLock {
            let prevSuspended = suspended
            suspended = shouldSuspend
            suspendReason = reason
            let nextResume = (!shouldSuspend && prevSuspended && !muted) ? desiredMode : .off
            return (nextResume, lastEnableSystemAudio)
        }

        emitEvent("system_power_event", [
            "event": event,
            "suspended": shouldSuspend,
            "reason": reason ?? "",
        ])

        if shouldSuspend {
            if engine.isCapturing {
                engine.stopCapture(reason: reason ?? event)
            }
            emitState(detail: "锁屏/合盖已自动挂起（麦克风与系统音频已释放）")
        } else if resumeMode != .off {
            enqueueCaptureModeChange(resumeMode, requestId: nil, enableSystemAudio: wantSys, reason: "power_resume")
        }
    }

    private func snapshotFlags() -> (desiredMode: MacCaptureMode, muted: Bool, suspended: Bool, suspendReason: String?, micName: String?, micTransport: String?, sysDetail: String?, sysFallback: String?) {
        withStateLock {
            (desiredMode, muted, suspended, suspendReason, lastMicDeviceName, lastMicTransport, lastSystemAudioDetail, lastSystemAudioFallback)
        }
    }

    private func computeStateString() -> String {
        let snap = snapshotFlags()
        if snap.muted { return "muted" }
        if snap.suspended { return "suspended" }
        if engine.isCapturing {
            return engine.currentStreamId != nil ? "streaming" : "listening"
        }
        let auth = MacAudioEngine.microphoneAuthStatus()
        if snap.desiredMode == .micAndSystem && (auth == "denied" || auth == "restricted") {
            return "unauthorized"
        }
        return "standby"
    }

    private func emitState(forcedState: String? = nil, detail: String?) {
        let snap = snapshotFlags()
        let sysSt = engine.currentSystemAudioStatus
        let curMode = engine.captureMode
        var payload: [String: Any] = [
            "state": forcedState ?? computeStateString(),
            "capturing": engine.isCapturing,
            "captureMode": curMode.rawValue,
            "desiredCaptureMode": snap.desiredMode.rawValue,
            "micActive": engine.isMicActive,
            "armed": snap.desiredMode != .off,
            "muted": snap.muted,
            "suspended": snap.suspended,
            "suspendReason": snap.suspendReason ?? "",
            "micAuth": MacAudioEngine.microphoneAuthStatus(),
            "micDeviceName": engine.isMicActive ? (engine.currentDevice?.name ?? snap.micName ?? "") : (snap.micName ?? ""),
            "micTransportType": engine.currentDevice?.transportLabel ?? snap.micTransport ?? "",
            "systemAudioSupported": sysSt.supported,
            "systemAudioActive": sysSt.active,
            "excludeMusicApps": sysSt.excludeMusicApps,
            "excludedApps": sysSt.excludedApps,
            "excludedProcessCount": sysSt.excludedProcessCount,
            "vadActive": engine.vadActive,
        ]
        if let d = detail { payload["detail"] = d }
        if let sd = sysSt.detail ?? snap.sysDetail { payload["systemAudioDetail"] = sd }
        if let sf = sysSt.fallbackReason ?? snap.sysFallback { payload["systemAudioFallbackReason"] = sf }
        emitEvent("state", payload)
    }

    private func emitStatus(kind: String, requestId: String?) {
        let snap = snapshotFlags()
        let sysSt = engine.currentSystemAudioStatus
        let curMode = engine.captureMode
        var payload: [String: Any] = [
            "requestId": requestId ?? "",
            "state": computeStateString(),
            "capturing": engine.isCapturing,
            "captureMode": curMode.rawValue,
            "desiredCaptureMode": snap.desiredMode.rawValue,
            "micActive": engine.isMicActive,
            "armed": snap.desiredMode != .off,
            "muted": snap.muted,
            "suspended": snap.suspended,
            "suspendReason": snap.suspendReason ?? "",
            "micAuth": MacAudioEngine.microphoneAuthStatus(),
            "micDeviceName": engine.currentDevice?.name ?? snap.micName ?? "",
            "micTransportType": engine.currentDevice?.transportLabel ?? snap.micTransport ?? "",
            "systemAudioSupported": sysSt.supported,
            "systemAudioActive": sysSt.active,
            "excludeMusicApps": sysSt.excludeMusicApps,
            "excludedApps": sysSt.excludedApps,
            "excludedProcessCount": sysSt.excludedProcessCount,
            "vadActive": engine.vadActive,
            "rmsLevel": engine.latestRms,
            "packetsSent": engine.packetsSent,
        ]
        if let sd = sysSt.detail ?? snap.sysDetail { payload["systemAudioDetail"] = sd }
        if let sf = sysSt.fallbackReason ?? snap.sysFallback { payload["systemAudioFallbackReason"] = sf }
        emitEvent(kind, payload)
    }

    // MARK: - MacAudioEngineDelegate

    func macAudioDidReceiveFirstHardwareCallback() {
        emitEvent("capture_ready", [
            "capturing": true,
            "captureMode": engine.captureMode.rawValue,
            "micActive": engine.isMicActive,
            "micDeviceName": engine.currentDevice?.name ?? "",
            "systemAudioActive": engine.currentSystemAudioStatus.active,
        ])
    }

    func macAudioDidOpenStream(
        streamId: String,
        startedAt: String,
        wavPath: String?,
        micDeviceName: String,
        systemAudioActive: Bool,
        captureMode: MacCaptureMode
    ) {
        let isSystemOnly = (captureMode == .systemOnly)
        emitEvent("stream_start", [
            "streamId": streamId,
            "sampleRate": 16000,
            "channels": 1,
            "encoding": "pcm_s16le",
            "startedAt": startedAt,
            "wavPath": wavPath ?? "",
            "micDeviceName": micDeviceName,
            "micActive": !isSystemOnly,
            "systemAudioActive": systemAudioActive,
            "captureMode": captureMode.rawValue,
            "mediaSource": isSystemOnly ? "system_audio" : "",
        ])
        let stateDetail: String
        if isSystemOnly {
            stateDetail = "Mac 系统音频并行实时转写中（内置麦克风已释放）"
        } else {
            stateDetail = systemAudioActive ? "Mac 内置麦 + 系统音频实时收音中" : "Mac 内置麦克风实时收音中"
        }
        emitState(forcedState: "streaming", detail: stateDetail)
    }

    func macAudioDidEmitChunk(
        streamId: String,
        seq: Int,
        startMs: Int,
        durationMs: Int,
        capturedAtMs: Int64,
        rms: Double,
        speechActive: Bool,
        pcm: Data
    ) {
        emitEvent("pcm_chunk", [
            "streamId": streamId,
            "seq": seq,
            "startMs": startMs,
            "durationMs": durationMs,
            "capturedAtMs": capturedAtMs,
            "rms": rms,
            "speechActive": speechActive,
            "pcmBase64": pcm.base64EncodedString(),
        ])
    }

    func macAudioDidCloseStream(
        streamId: String,
        wavPath: String?,
        archiveBytes: Int,
        durationMs: Int,
        packetCount: Int,
        endedAt: String,
        reason: String,
        captureMode: MacCaptureMode
    ) {
        emitEvent("stream_stop", [
            "streamId": streamId,
            "wavPath": wavPath ?? "",
            "archiveBytes": archiveBytes,
            "durationMs": durationMs,
            "packetCount": packetCount,
            "endedAt": endedAt,
            "reason": reason,
            "captureMode": captureMode.rawValue,
        ])
        let snap = snapshotFlags()
        let capturingNow = engine.isCapturing
        let modeNow = engine.captureMode
        let closedState: String
        let idleDetail: String
        if snap.muted {
            closedState = "muted"
            idleDetail = "已临时静音（麦克风与系统音频均已释放）"
        } else if snap.suspended {
            closedState = "suspended"
            idleDetail = "锁屏/合盖已自动挂起（麦克风与系统音频已释放）"
        } else if capturingNow {
            closedState = "listening"
            if modeNow == .systemOnly {
                idleDetail = "仅监听 Mac 系统音频（静音自动休眠，内置麦克风已释放）"
            } else {
                idleDetail = "Mac 耳朵静音休眠待命中"
            }
        } else {
            let auth = MacAudioEngine.microphoneAuthStatus()
            if snap.desiredMode == .micAndSystem && (auth == "denied" || auth == "restricted") {
                closedState = "unauthorized"
            } else {
                closedState = "standby"
            }
            idleDetail = "已释放 Mac 麦克风与系统音频待命"
        }
        emitState(forcedState: closedState, detail: idleDetail)
    }

    func macAudioDidEncounterError(code: String, message: String) {
        emitEvent("error", ["code": code, "message": message])
    }
}

// MARK: - Entry Point

signal(SIGPIPE, SIG_IGN)
let cliArgs = Array(CommandLine.arguments.dropFirst())

if hasFlag(cliArgs, "--headless") {
    runHeadlessMode()
}

if hasFlag(cliArgs, "--probe-devices") {
    let devices = MacAudioDeviceSelector.enumerateInputDevices()
    let selected = MacAudioDeviceSelector.selectBestInputDevice(from: devices)
    emitEvent("probe_devices", [
        "ok": selected.device != nil,
        "selectedName": selected.device?.name ?? "",
        "selectedTransport": selected.device?.transportLabel ?? "",
        "micAuth": MacAudioEngine.microphoneAuthStatus(),
        "systemAudioSupported": systemAudioSupportedOnOS(),
        "devices": devices.map { [
            "name": $0.name,
            "uid": $0.uid,
            "transport": $0.transportLabel,
            "inputChannels": $0.inputChannels,
            "sampleRate": $0.nominalSampleRate,
            "isBuiltIn": $0.isBuiltIn,
            "isBluetooth": $0.isBluetooth,
        ] },
    ])
    exit(0)
}

let outDirURL = URL(fileURLWithPath: NSString(string: argValue(cliArgs, "--out-dir") ?? "./recordings").expandingTildeInPath)
let chunkMsArg = argValue(cliArgs, "--chunk-ms").flatMap(Int.init) ?? 200
let vadThresholdArg = argValue(cliArgs, "--vad-threshold").flatMap(Double.init) ?? 0.008
let vadHangoverArg = argValue(cliArgs, "--vad-hangover-ms").flatMap(Int.init) ?? 2400
let vadIdleCloseArg = argValue(cliArgs, "--vad-idle-close-ms").flatMap(Int.init) ?? 120_000
let enableSysAudioArg = !hasFlag(cliArgs, "--no-system-audio")

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let daemon = MacAudioDaemon(
    outDir: outDirURL,
    chunkMs: chunkMsArg,
    vadThreshold: vadThresholdArg,
    vadHangoverMs: vadHangoverArg,
    vadIdleCloseMs: vadIdleCloseArg,
    enableSystemAudio: enableSysAudioArg
)

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
sigInt.setEventHandler { daemon.shutdown(reason: "sigint") }
sigTerm.setEventHandler { daemon.shutdown(reason: "sigterm") }
sigInt.resume()
sigTerm.resume()

daemon.start()
app.run()
