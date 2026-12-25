import Foundation
import AVFoundation
import AudioToolbox
import CoreAudio

public protocol MacAudioEngineDelegate: AnyObject {
    func macAudioDidOpenStream(
        streamId: String,
        startedAt: String,
        wavPath: String?,
        micDeviceName: String,
        systemAudioActive: Bool,
        captureMode: MacCaptureMode
    )
    func macAudioDidEmitChunk(
        streamId: String,
        seq: Int,
        startMs: Int,
        durationMs: Int,
        capturedAtMs: Int64,
        rms: Double,
        speechActive: Bool,
        pcm: Data
    )
    func macAudioDidCloseStream(
        streamId: String,
        wavPath: String?,
        archiveBytes: Int,
        durationMs: Int,
        packetCount: Int,
        endedAt: String,
        reason: String,
        captureMode: MacCaptureMode
    )
    func macAudioDidReceiveFirstHardwareCallback()
    func macAudioDidEncounterError(code: String, message: String)
}

public struct MacCaptureStartResult: Sendable {
    public let ok: Bool
    public let capturing: Bool
    public let captureMode: MacCaptureMode
    public let micActive: Bool
    public let degraded: Bool
    public let micAuth: String
    public let micDeviceName: String?
    public let micDeviceUid: String?
    public let micTransportType: String?
    public let micFallbackReason: String?
    public let systemAudioSupported: Bool
    public let systemAudioActive: Bool
    public let systemAudioDetail: String?
    public let systemAudioFallbackReason: String?
    public let errorCode: String?
    public let errorMessage: String?
}

/// CoreAudio HALOutput Built-in Mic + macOS 14.2+ Process Tap System Audio Mixer Engine.
/// Explicitly locks to Mac Built-in Microphone (never mutates system default input, never opens Bluetooth HFP)
/// and supports seamless 3-state hot-switching (`mic_and_system` <-> `system_only` <-> `off`) without
/// restarting an already-running Process Tap.
public final class MacAudioEngine {
    public weak var delegate: MacAudioEngineDelegate?
    public var logHandler: ((String) -> Void)?

    public let outDir: URL
    public let chunkMs: Int
    public let targetChunkSamples: Int
    private let vadGate: MacAudioVadGate
    private let systemLoopback = MacSystemAudioLoopback()

    private let controlLock = NSLock()
    private let snapshotLock = NSLock()
    private let processQueueKey = DispatchSpecificKey<UInt8>()
    private let delegateQueueKey = DispatchSpecificKey<UInt8>()
    private let processQueue = DispatchQueue(label: "io.github.dsh-assistant.mac-audio.process", qos: .userInitiated)
    private let delegateQueue = DispatchQueue(label: "io.github.dsh-assistant.mac-audio.delegate", qos: .userInitiated)
    private let inputRing = MacPcmRingBuffer(capacitySamples: 16000 * 6)

    private var audioUnit: AudioUnit?
    private var hwSampleRate: Double = 48000
    private var hwChannels: Int = 1
    private var renderBuffer: [Float] = []
    private var activeCaptureMode: MacCaptureMode = .off
    private var micActiveFlag = false
    private var isCapturingFlag = false
    private var firstCallbackFired = false
    private var activeDevice: MacAudioDeviceInfo?
    private var systemAudioActiveFlag = false
    private var enableSystemAudioDefault = true

    // Lightweight mirrored telemetry snapshot protected by `snapshotLock`.
    // Public read-only getters read this mirror instead of calling `processQueue.sync`,
    // eliminating any possibility of serial-queue reentrant deadlock.
    private var mirroredStreamId: String?
    private var mirroredPacketsSent = 0
    private var mirroredLatestRms: Double = 0
    private var mirroredVadActive = false

    // Serialized on `processQueue`
    private var pcmAccumulator: [Float] = []
    private var activeStreamId: String?
    private var activeStreamMode: MacCaptureMode = .off
    private var activeWavWriter: StreamingWavWriter?
    private var activeStreamSeq = 0
    private var activeStreamSamples = 0
    private var activeStreamPackets = 0
    private var totalChunksSent = 0
    private var lastRms: Double = 0
    private var drainTimer: DispatchSourceTimer?

    public init(
        outDir: URL,
        chunkMs: Int = 200,
        vadThreshold: Double = 0.008,
        vadHangoverMs: Int = 2400,
        vadIdleCloseMs: Int = 120_000,
        enableSystemAudio: Bool = true
    ) {
        self.outDir = outDir
        self.chunkMs = max(80, min(1000, chunkMs))
        self.targetChunkSamples = (16000 * self.chunkMs) / 1000
        self.vadGate = MacAudioVadGate(
            minRmsThreshold: vadThreshold,
            hangoverMs: vadHangoverMs,
            idleCloseMs: vadIdleCloseMs
        )
        self.enableSystemAudioDefault = enableSystemAudio
        self.processQueue.setSpecific(key: self.processQueueKey, value: 1)
        self.delegateQueue.setSpecific(key: self.delegateQueueKey, value: 1)
        self.systemLoopback.logHandler = { [weak self] msg in
            self?.logHandler?(msg)
        }
    }

    deinit {
        stopCapture(reason: "deinit")
    }

    public static func microphoneAuthStatus() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    public static func requestMicrophoneAccessIfNeeded() async -> String {
        let current = AVCaptureDevice.authorizationStatus(for: .audio)
        if current == .authorized { return "authorized" }
        if current == .denied { return "denied" }
        if current == .restricted { return "restricted" }
        let granted = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
            AVCaptureDevice.requestAccess(for: .audio) { ok in
                cont.resume(returning: ok)
            }
        }
        return granted ? "authorized" : "denied"
    }

    private func withControlLock<T>(_ body: () -> T) -> T {
        controlLock.lock()
        defer { controlLock.unlock() }
        return body()
    }

    private func withSnapshotLock<T>(_ body: () -> T) -> T {
        snapshotLock.lock()
        defer { snapshotLock.unlock() }
        return body()
    }

    private func syncProcessQueue(_ body: () -> Void) {
        if DispatchQueue.getSpecific(key: processQueueKey) != nil {
            body()
        } else {
            processQueue.sync(execute: body)
        }
    }

    /// Drains all already-enqueued delegate callbacks in strict FIFO order.
    /// No-op when invoked on `delegateQueue` or `processQueue` to guarantee zero reentrant/AB-BA deadlocks.
    public func flushDelegateEvents() {
        guard DispatchQueue.getSpecific(key: delegateQueueKey) == nil,
              DispatchQueue.getSpecific(key: processQueueKey) == nil else {
            return
        }
        delegateQueue.sync {}
    }

    public var isCapturing: Bool {
        withControlLock { isCapturingFlag }
    }

    public var isMicActive: Bool {
        withControlLock { micActiveFlag }
    }

    public var captureMode: MacCaptureMode {
        withControlLock { activeCaptureMode }
    }

    public var currentDevice: MacAudioDeviceInfo? {
        withControlLock { activeDevice }
    }

    public var currentSystemAudioStatus: MacSystemAudioStatus {
        systemLoopback.status
    }

    public func updateSystemAudioFilter(excludeMusicApps: Bool, excludedBundleIds: [String]?) -> MacSystemAudioStatus {
        systemLoopback.updateProcessFilter(enabled: excludeMusicApps, blacklist: excludedBundleIds)
    }

    public var onSystemAudioFilterChanged: ((MacSystemAudioStatus) -> Void)? {
        get { systemLoopback.onFilterStatusChanged }
        set { systemLoopback.onFilterStatusChanged = newValue }
    }

    public var vadActive: Bool {
        withSnapshotLock { mirroredVadActive }
    }

    public var currentStreamId: String? {
        withSnapshotLock { mirroredStreamId }
    }

    public var packetsSent: Int {
        withSnapshotLock { mirroredPacketsSent }
    }

    public var latestRms: Double {
        withSnapshotLock { mirroredLatestRms }
    }

    /// Backward-compatible full capture entry (`mic_and_system`).
    public func startCapture(enableSystemAudio: Bool? = nil) async -> MacCaptureStartResult {
        await setCaptureMode(.micAndSystem, enableSystemAudio: enableSystemAudio, reason: "start_capture")
    }

    /// 3-state orthogonal mode hot-switch (`mic_and_system` <-> `system_only` <-> `off`).
    /// Never restarts an already-running Process Tap when toggling Built-in Mic on/off.
    public func setCaptureMode(
        _ targetMode: MacCaptureMode,
        enableSystemAudio: Bool? = nil,
        reason: String = "set_capture_mode"
    ) async -> MacCaptureStartResult {
        if targetMode == .off {
            stopCapture(reason: reason)
            let sysSt = systemLoopback.status
            return MacCaptureStartResult(
                ok: true,
                capturing: false,
                captureMode: .off,
                micActive: false,
                degraded: false,
                micAuth: Self.microphoneAuthStatus(),
                micDeviceName: nil,
                micDeviceUid: nil,
                micTransportType: nil,
                micFallbackReason: nil,
                systemAudioSupported: sysSt.supported,
                systemAudioActive: false,
                systemAudioDetail: sysSt.detail,
                systemAudioFallbackReason: sysSt.fallbackReason,
                errorCode: nil,
                errorMessage: nil
            )
        }

        if targetMode == .systemOnly {
            let snap = withControlLock { (mode: activeCaptureMode, micOn: micActiveFlag, sysOn: systemAudioActiveFlag) }
            let plan = MacAudioProtocol.planModeTransition(
                from: snap.mode,
                to: .systemOnly,
                micRunning: snap.micOn,
                systemAudioRunning: snap.sysOn && systemLoopback.status.active,
                enableSystemAudio: true
            )

            // 1. Immediately release Built-in Mic AudioUnit so macOS orange mic dot turns OFF!
            if plan.stopMic {
                stopMicOnly()
                logHandler?("[mac-audio] Released Built-in Mic for system_only mode (keepSystemAudio=\(plan.keepSystemAudioRunning))")
            }

            // 2. Keep already-running Process Tap untouched, or start it if not running yet.
            let sysStatus: MacSystemAudioStatus
            if plan.keepSystemAudioRunning {
                sysStatus = systemLoopback.status
            } else {
                sysStatus = systemLoopback.start()
            }

            // 3. If switching from another mode, cleanly close the previous mode's VAD stream
            if plan.closeActiveStream {
                resetStreamPipeline(reason: "mode_switch_to_system_only")
            }

            withControlLock {
                activeCaptureMode = .systemOnly
                micActiveFlag = false
                systemAudioActiveFlag = sysStatus.active
                isCapturingFlag = sysStatus.active
            }

            if sysStatus.active {
                ensureDrainTimerRunning()
                return MacCaptureStartResult(
                    ok: true,
                    capturing: true,
                    captureMode: .systemOnly,
                    micActive: false,
                    degraded: false,
                    micAuth: Self.microphoneAuthStatus(),
                    micDeviceName: nil,
                    micDeviceUid: nil,
                    micTransportType: nil,
                    micFallbackReason: nil,
                    systemAudioSupported: sysStatus.supported,
                    systemAudioActive: true,
                    systemAudioDetail: "仅监听 Mac 系统音频（内置麦克风已释放）",
                    systemAudioFallbackReason: nil,
                    errorCode: nil,
                    errorMessage: nil
                )
            } else {
                // Graceful standby if macOS < 14.2 or Process Tap not yet authorized (never errors / blocks A1!)
                cancelDrainTimer()
                return MacCaptureStartResult(
                    ok: true,
                    capturing: false,
                    captureMode: .systemOnly,
                    micActive: false,
                    degraded: true,
                    micAuth: Self.microphoneAuthStatus(),
                    micDeviceName: nil,
                    micDeviceUid: nil,
                    micTransportType: nil,
                    micFallbackReason: nil,
                    systemAudioSupported: sysStatus.supported,
                    systemAudioActive: false,
                    systemAudioDetail: sysStatus.detail ?? "系统音频回环未就绪，已释放麦克风优雅待命",
                    systemAudioFallbackReason: sysStatus.fallbackReason ?? "system_audio_unavailable",
                    errorCode: nil,
                    errorMessage: nil
                )
            }
        }

        // targetMode == .micAndSystem
        let auth = await Self.requestMicrophoneAccessIfNeeded()
        if auth != "authorized" {
            let sysSt = systemLoopback.status
            return MacCaptureStartResult(
                ok: false,
                capturing: withControlLock { isCapturingFlag },
                captureMode: withControlLock { activeCaptureMode },
                micActive: withControlLock { micActiveFlag },
                degraded: true,
                micAuth: auth,
                micDeviceName: nil,
                micDeviceUid: nil,
                micTransportType: nil,
                micFallbackReason: nil,
                systemAudioSupported: sysSt.supported,
                systemAudioActive: sysSt.active,
                systemAudioDetail: sysSt.detail,
                systemAudioFallbackReason: sysSt.fallbackReason,
                errorCode: "mic_unauthorized",
                errorMessage: "Mac 麦克风未授权（请在系统设置 → 隐私与安全性 → 麦克风中允许 DSH Assistant Mac Audio）"
            )
        }

        let devices = MacAudioDeviceSelector.enumerateInputDevices()
        let selection = MacAudioDeviceSelector.selectBestInputDevice(from: devices)
        let chosen: MacAudioDeviceInfo
        var micFallback: String? = nil
        switch selection {
        case .builtIn(let dev):
            chosen = dev
        case .wiredFallback(let dev, let reason):
            chosen = dev
            micFallback = reason
        case .unavailable(let reason, _):
            let sysSt = systemLoopback.status
            return MacCaptureStartResult(
                ok: false,
                capturing: withControlLock { isCapturingFlag },
                captureMode: withControlLock { activeCaptureMode },
                micActive: withControlLock { micActiveFlag },
                degraded: true,
                micAuth: auth,
                micDeviceName: nil,
                micDeviceUid: nil,
                micTransportType: nil,
                micFallbackReason: reason,
                systemAudioSupported: sysSt.supported,
                systemAudioActive: sysSt.active,
                systemAudioDetail: sysSt.detail,
                systemAudioFallbackReason: sysSt.fallbackReason,
                errorCode: "no_builtin_mic",
                errorMessage: reason
            )
        }

        let wantSysAudio = enableSystemAudio ?? enableSystemAudioDefault
        let snap = withControlLock {
            (mode: activeCaptureMode, micOn: micActiveFlag, existingDev: activeDevice, sysOn: systemAudioActiveFlag)
        }

        // Fast idempotent path if already running mic_and_system on the same Built-in Mic with matching system-audio state
        if snap.mode == .micAndSystem && snap.micOn, let existing = snap.existingDev, existing.deviceID == chosen.deviceID {
            let curSys = systemLoopback.status
            if (wantSysAudio && curSys.active) || (!wantSysAudio && !curSys.active) {
                return MacCaptureStartResult(
                    ok: true,
                    capturing: true,
                    captureMode: .micAndSystem,
                    micActive: true,
                    degraded: false,
                    micAuth: auth,
                    micDeviceName: existing.name,
                    micDeviceUid: existing.uid,
                    micTransportType: existing.transportLabel,
                    micFallbackReason: micFallback,
                    systemAudioSupported: curSys.supported,
                    systemAudioActive: curSys.active,
                    systemAudioDetail: curSys.detail,
                    systemAudioFallbackReason: curSys.fallbackReason,
                    errorCode: nil,
                    errorMessage: nil
                )
            }
        }

        let plan = MacAudioProtocol.planModeTransition(
            from: snap.mode,
            to: .micAndSystem,
            micRunning: snap.micOn && snap.existingDev?.deviceID == chosen.deviceID,
            systemAudioRunning: snap.sysOn && systemLoopback.status.active,
            enableSystemAudio: wantSysAudio
        )

        // Start or preserve Process Tap (NEVER restarts if already running!)
        let sysStatus: MacSystemAudioStatus
        if wantSysAudio {
            if plan.keepSystemAudioRunning {
                sysStatus = systemLoopback.status
                logHandler?("[mac-audio] Preserving running Process Tap across switch to mic_and_system")
            } else {
                sysStatus = systemLoopback.start()
            }
        } else {
            systemLoopback.stop()
            sysStatus = MacSystemAudioStatus(
                supported: systemLoopback.status.supported,
                active: false,
                detail: "仅内置麦克风收音",
                fallbackReason: "disabled_by_request"
            )
        }

        if plan.closeActiveStream {
            resetStreamPipeline(reason: "mode_switch_to_mic_and_system")
        }

        // If switching devices while mic was on, dispose old HALOutput AudioUnit first
        if snap.micOn && snap.existingDev?.deviceID != chosen.deviceID {
            stopMicOnly()
        }

        // Setup CoreAudio HALOutput AudioUnit bound directly to Built-in Mic if not already running
        do {
            if plan.startMic || !withControlLock({ micActiveFlag }) {
                try setupAndStartHALUnit(device: chosen, systemAudioActive: sysStatus.active)
            } else {
                withControlLock {
                    activeCaptureMode = .micAndSystem
                    systemAudioActiveFlag = sysStatus.active
                    isCapturingFlag = true
                }
                ensureDrainTimerRunning()
            }
            return MacCaptureStartResult(
                ok: true,
                capturing: true,
                captureMode: .micAndSystem,
                micActive: true,
                degraded: false,
                micAuth: auth,
                micDeviceName: chosen.name,
                micDeviceUid: chosen.uid,
                micTransportType: chosen.transportLabel,
                micFallbackReason: micFallback,
                systemAudioSupported: sysStatus.supported,
                systemAudioActive: sysStatus.active,
                systemAudioDetail: sysStatus.active ? "内置麦克风 + 系统音频回环混音中" : sysStatus.detail,
                systemAudioFallbackReason: sysStatus.fallbackReason,
                errorCode: nil,
                errorMessage: nil
            )
        } catch {
            stopMicOnly()
            let stillSys = systemLoopback.status.active
            withControlLock {
                activeCaptureMode = stillSys ? .systemOnly : .off
                systemAudioActiveFlag = stillSys
                isCapturingFlag = stillSys
            }
            return MacCaptureStartResult(
                ok: false,
                capturing: stillSys,
                captureMode: stillSys ? .systemOnly : .off,
                micActive: false,
                degraded: true,
                micAuth: auth,
                micDeviceName: chosen.name,
                micDeviceUid: chosen.uid,
                micTransportType: chosen.transportLabel,
                micFallbackReason: micFallback,
                systemAudioSupported: sysStatus.supported,
                systemAudioActive: stillSys,
                systemAudioDetail: sysStatus.detail,
                systemAudioFallbackReason: sysStatus.fallbackReason,
                errorCode: "audio_unit_start_failed",
                errorMessage: error.localizedDescription
            )
        }
    }

    /// Stops ONLY the Built-in Mic HALOutput AudioUnit (extinguishes macOS orange mic dot)
    /// while leaving `systemLoopback` and `drainTimer` untouched.
    private func stopMicOnly() {
        let au: AudioUnit? = withControlLock {
            let u = audioUnit
            audioUnit = nil
            micActiveFlag = false
            firstCallbackFired = false
            return u
        }
        if let unit = au {
            _ = AudioOutputUnitStop(unit)
            _ = AudioUnitUninitialize(unit)
            _ = AudioComponentInstanceDispose(unit)
        }
        inputRing.clear()
    }

    private func cancelDrainTimer() {
        let timer: DispatchSourceTimer? = withControlLock {
            let t = drainTimer
            drainTimer = nil
            return t
        }
        timer?.cancel()
    }

    private func resetStreamPipeline(reason: String) {
        syncProcessQueue {
            pcmAccumulator.removeAll(keepingCapacity: true)
            closeActiveStreamLocked(reason: reason)
            vadGate.reset()
            withSnapshotLock {
                mirroredStreamId = activeStreamId
                mirroredVadActive = false
            }
        }
    }

    /// Feeds a synthetic 16kHz s16le mono PCM chunk directly into `processQueue` for deterministic testing
    /// without requiring physical CoreAudio microphone access.
    public func processSyntheticPcmChunk(
        _ pcm: Data,
        durationMs: Int? = nil,
        mode: MacCaptureMode = .micAndSystem,
        capturedAtMs: Int64? = nil
    ) {
        let dur = durationMs ?? chunkMs
        let capMs = capturedAtMs ?? Int64(Date().timeIntervalSince1970 * 1000.0)
        syncProcessQueue {
            processVadChunkLocked(pcm: pcm, durationMs: dur, mode: mode, capturedAtMs: capMs)
        }
    }

    public func stopCapture(reason: String = "stop_capture") {
        let (au, timer): (AudioUnit?, DispatchSourceTimer?) = withControlLock {
            let u = audioUnit
            let t = drainTimer
            audioUnit = nil
            drainTimer = nil
            activeCaptureMode = .off
            micActiveFlag = false
            isCapturingFlag = false
            firstCallbackFired = false
            systemAudioActiveFlag = false
            return (u, t)
        }

        timer?.cancel()
        if let unit = au {
            _ = AudioOutputUnitStop(unit)
            _ = AudioUnitUninitialize(unit)
            _ = AudioComponentInstanceDispose(unit)
        }
        systemLoopback.stop()
        inputRing.clear()

        resetStreamPipeline(reason: reason)
    }

    // MARK: - CoreAudio HALOutput Setup

    private func setupAndStartHALUnit(device: MacAudioDeviceInfo, systemAudioActive: Bool) throws {
        var desc = AudioComponentDescription(
            componentType: kAudioUnitType_Output,
            componentSubType: kAudioUnitSubType_HALOutput,
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0,
            componentFlagsMask: 0
        )
        guard let comp = AudioComponentFindNext(nil, &desc) else {
            throw NSError(domain: "MacAudioEngine", code: -1, userInfo: [NSLocalizedDescriptionKey: "找不到 CoreAudio HALOutput 组件"])
        }
        var unitOpt: AudioUnit?
        let openErr = AudioComponentInstanceNew(comp, &unitOpt)
        guard openErr == noErr, let unit = unitOpt else {
            throw NSError(domain: "MacAudioEngine", code: Int(openErr), userInfo: [NSLocalizedDescriptionKey: "创建 HALOutput AudioUnit 失败 (\(openErr))"])
        }

        func fail(_ msg: String, _ code: OSStatus) -> Error {
            _ = AudioComponentInstanceDispose(unit)
            return NSError(domain: "MacAudioEngine", code: Int(code), userInfo: [NSLocalizedDescriptionKey: "\(msg) (OSStatus=\(code))"])
        }

        // Enable input (bus 1), disable output (bus 0)
        var enableInput: UInt32 = 1
        var disableOutput: UInt32 = 0
        var err = AudioUnitSetProperty(
            unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1,
            &enableInput, UInt32(MemoryLayout<UInt32>.size)
        )
        guard err == noErr else { throw fail("启用麦克风输入通道失败", err) }

        err = AudioUnitSetProperty(
            unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0,
            &disableOutput, UInt32(MemoryLayout<UInt32>.size)
        )
        guard err == noErr else { throw fail("关闭 AudioUnit 输出通道失败", err) }

        // Explicitly bind to Built-in Microphone device ID (NEVER touches system default input!)
        var devID = device.deviceID
        err = AudioUnitSetProperty(
            unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
            &devID, UInt32(MemoryLayout<AudioDeviceID>.size)
        )
        guard err == noErr else { throw fail("绑定内置麦克风失败", err) }

        // Query hardware format on bus 1 input scope
        var hwFormat = AudioStreamBasicDescription()
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        err = AudioUnitGetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 1, &hwFormat, &fmtSize)
        guard err == noErr else { throw fail("查询内置麦克风采样率失败", err) }

        let sr = hwFormat.mSampleRate > 0 ? hwFormat.mSampleRate : device.nominalSampleRate
        let ch = max(1, min(4, Int(hwFormat.mChannelsPerFrame)))

        // Request interleaved Float32 at native hardware rate on bus 1 output scope
        var clientFormat = AudioStreamBasicDescription(
            mSampleRate: sr,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: UInt32(ch * MemoryLayout<Float>.size),
            mFramesPerPacket: 1,
            mBytesPerFrame: UInt32(ch * MemoryLayout<Float>.size),
            mChannelsPerFrame: UInt32(ch),
            mBitsPerChannel: 32,
            mReserved: 0
        )
        err = AudioUnitSetProperty(
            unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1,
            &clientFormat, UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        )
        guard err == noErr else { throw fail("设置麦克风 Float32 格式失败", err) }

        // Pre-allocate render scratch buffer (for up to 4096 frames * channels)
        self.hwSampleRate = sr
        self.hwChannels = ch
        self.renderBuffer = [Float](repeating: 0, count: 4096 * ch)

        var cbStruct = AURenderCallbackStruct(
            inputProc: macAudioInputRenderCallback,
            inputProcRefCon: Unmanaged.passUnretained(self).toOpaque()
        )
        err = AudioUnitSetProperty(
            unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0,
            &cbStruct, UInt32(MemoryLayout<AURenderCallbackStruct>.size)
        )
        guard err == noErr else { throw fail("注册音频采集回调失败", err) }

        err = AudioUnitInitialize(unit)
        guard err == noErr else { throw fail("初始化 HALOutput AudioUnit 失败", err) }

        withControlLock {
            self.audioUnit = unit
            self.activeDevice = device
            self.activeCaptureMode = .micAndSystem
            self.micActiveFlag = true
            self.systemAudioActiveFlag = systemAudioActive
            self.isCapturingFlag = true
            self.firstCallbackFired = false
        }

        err = AudioOutputUnitStart(unit)
        guard err == noErr else {
            withControlLock {
                self.audioUnit = nil
                self.micActiveFlag = false
                self.isCapturingFlag = self.systemAudioActiveFlag
            }
            _ = AudioUnitUninitialize(unit)
            throw fail("启动内置麦克风采集失败", err)
        }

        ensureDrainTimerRunning()
        logHandler?("[mac-audio] Built-in mic started: \(device.name) (transport=\(device.transportLabel), sr=\(Int(sr))Hz, ch=\(ch), sysAudio=\(systemAudioActive))")
    }

    fileprivate func handleHALInput(
        ioActionFlags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
        inTimeStamp: UnsafePointer<AudioTimeStamp>,
        inBusNumber: UInt32,
        inNumberFrames: UInt32
    ) -> OSStatus {
        guard let unit = audioUnit, micActiveFlag else { return noErr }
        let frames = Int(inNumberFrames)
        let needed = frames * hwChannels
        if renderBuffer.count < needed {
            renderBuffer = [Float](repeating: 0, count: needed)
        }

        var status: OSStatus = noErr
        renderBuffer.withUnsafeMutableBytes { raw in
            var abl = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: UInt32(hwChannels),
                    mDataByteSize: UInt32(needed * MemoryLayout<Float>.size),
                    mData: raw.baseAddress
                )
            )
            status = AudioUnitRender(unit, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, &abl)
        }
        guard status == noErr else { return status }

        if !firstCallbackFired {
            firstCallbackFired = true
            let del = delegate
            delegateQueue.async {
                del?.macAudioDidReceiveFirstHardwareCallback()
            }
        }

        let slice = Array(renderBuffer.prefix(needed))
        let mono16k = MacAudioMixer.downmixAndResampleTo16kMono(
            interleaved: slice,
            channels: hwChannels,
            inputSampleRate: hwSampleRate,
            targetSampleRate: 16000
        )
        inputRing.write(mono16k)
        return noErr
    }

    private func ensureDrainTimerRunning() {
        let alreadyRunning = withControlLock { drainTimer != nil }
        if alreadyRunning { return }
        let timer = DispatchSource.makeTimerSource(queue: processQueue)
        timer.schedule(deadline: .now() + .milliseconds(50), repeating: .milliseconds(50))
        timer.setEventHandler { [weak self] in
            self?.drainIncomingAudioLocked()
        }
        timer.resume()
        let duplicate: DispatchSourceTimer? = withControlLock {
            if drainTimer != nil {
                return timer
            }
            drainTimer = timer
            return nil
        }
        duplicate?.cancel()
    }

    private func drainIncomingAudioLocked() {
        let snap = withControlLock { (mode: activeCaptureMode, micOn: micActiveFlag, sysOn: systemAudioActiveFlag) }
        switch snap.mode {
        case .off:
            return

        case .micAndSystem:
            guard snap.micOn else { return }
            let avail = inputRing.availableSamples
            guard avail > 0 else { return }
            let micSamples = inputRing.read(count: avail)
            let sysSamples: [Float]? = snap.sysOn ? systemLoopback.ringBuffer.read(count: micSamples.count) : nil
            let mixed = MacAudioMixer.mixMicAndSystem(mic: micSamples, system: sysSamples, micGain: 1.0, systemGain: 0.85)
            pcmAccumulator.append(contentsOf: mixed)

        case .systemOnly:
            guard snap.sysOn else { return }
            let avail = systemLoopback.ringBuffer.availableSamples
            guard avail > 0 else { return }
            let sysSamples = systemLoopback.ringBuffer.read(count: avail)
            let scaled = MacAudioMixer.scaleSystemOnly(sysSamples, gain: 0.95)
            pcmAccumulator.append(contentsOf: scaled)
        }

        while pcmAccumulator.count >= targetChunkSamples {
            let frame = Array(pcmAccumulator.prefix(targetChunkSamples))
            pcmAccumulator.removeFirst(targetChunkSamples)
            let s16 = MacAudioMixer.encodeS16LE(frame)
            processVadChunkLocked(pcm: s16, durationMs: chunkMs, mode: snap.mode)
        }
    }

    private func processVadChunkLocked(pcm: Data, durationMs: Int, mode: MacCaptureMode, capturedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0)) {
        let decision = vadGate.process(
            pcm: pcm,
            durationMs: durationMs,
            capturedAtMs: capturedAtMs,
            preferLongIdle: mode == .systemOnly
        )
        let speechActiveNow = vadGate.isSpeechActive
        switch decision {
        case .suppressedSilence(let rms, let shouldCloseStream):
            lastRms = rms
            withSnapshotLock {
                mirroredLatestRms = rms
                mirroredVadActive = speechActiveNow
            }
            if shouldCloseStream {
                closeActiveStreamLocked(reason: "vad_silence_idle")
            }

        case .speechStart(let chunks, let rms):
            lastRms = rms
            withSnapshotLock {
                mirroredLatestRms = rms
                mirroredVadActive = speechActiveNow
            }
            ensureStreamOpenLocked(mode: mode)
            for ch in chunks {
                emitChunkLocked(pcm: ch.pcm, durationMs: ch.durationMs, capturedAtMs: ch.capturedAtMs, rms: ch.rms, speechActive: true)
            }

        case .speechContinue(let chunk, let rms, let inHangover):
            lastRms = rms
            withSnapshotLock {
                mirroredLatestRms = rms
                mirroredVadActive = speechActiveNow
            }
            ensureStreamOpenLocked(mode: mode)
            emitChunkLocked(pcm: chunk.pcm, durationMs: chunk.durationMs, capturedAtMs: chunk.capturedAtMs, rms: chunk.rms, speechActive: !inHangover)
        }
    }

    private func ensureStreamOpenLocked(mode: MacCaptureMode) {
        guard activeStreamId == nil else { return }
        let epoch = Int(Date().timeIntervalSince1970)
        let rand = String(UUID().uuidString.prefix(6)).lowercased()
        let isSystemOnly = (mode == .systemOnly)
        let streamId = isSystemOnly ? "mac:system:\(epoch)_\(rand)" : "mac:builtin:\(epoch)_\(rand)"
        let wavURL = outDir.appendingPathComponent(isSystemOnly ? "mac_sys_\(epoch)_\(rand).wav" : "mac_\(epoch)_\(rand).wav")
        let writer = try? StreamingWavWriter(url: wavURL, sampleRate: 16000, channels: 1)
        activeStreamId = streamId
        activeStreamMode = mode
        activeWavWriter = writer
        activeStreamSeq = 0
        activeStreamSamples = 0
        activeStreamPackets = 0
        withSnapshotLock {
            mirroredStreamId = streamId
        }

        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let startedAt = fmt.string(from: Date())
        let (devName, sysOn): (String, Bool) = withControlLock {
            (isSystemOnly ? "" : (activeDevice?.name ?? "Mac 内置麦克风"), systemAudioActiveFlag)
        }
        let wavPath = writer != nil ? wavURL.path : nil
        let del = delegate
        delegateQueue.async {
            del?.macAudioDidOpenStream(
                streamId: streamId,
                startedAt: startedAt,
                wavPath: wavPath,
                micDeviceName: devName,
                systemAudioActive: sysOn,
                captureMode: mode
            )
        }
    }

    private func emitChunkLocked(pcm: Data, durationMs: Int, capturedAtMs: Int64, rms: Double, speechActive: Bool) {
        guard let sid = activeStreamId else { return }
        try? activeWavWriter?.append(pcm: pcm)
        let startMs = (activeStreamSamples * 1000) / 16000
        activeStreamSamples += pcm.count / 2
        activeStreamSeq += 1
        activeStreamPackets += 1
        totalChunksSent += 1
        let seq = activeStreamSeq
        let totalSent = totalChunksSent
        withSnapshotLock {
            mirroredPacketsSent = totalSent
        }
        let del = delegate
        delegateQueue.async {
            del?.macAudioDidEmitChunk(
                streamId: sid,
                seq: seq,
                startMs: startMs,
                durationMs: durationMs,
                capturedAtMs: capturedAtMs,
                rms: rms,
                speechActive: speechActive,
                pcm: pcm
            )
        }
    }

    private func closeActiveStreamLocked(reason: String) {
        guard let sid = activeStreamId else { return }
        let closedMode = activeStreamMode
        activeStreamId = nil
        activeStreamMode = .off
        let writer = activeWavWriter
        activeWavWriter = nil
        try? writer?.finalize()
        let wavPath = writer?.url.path
        let bytes = wavPath.flatMap {
            (try? FileManager.default.attributesOfItem(atPath: $0)[.size] as? NSNumber)?.intValue
        } ?? 0
        let durMs = (activeStreamSamples * 1000) / 16000
        let packets = activeStreamPackets
        activeStreamSeq = 0
        activeStreamSamples = 0
        activeStreamPackets = 0
        withSnapshotLock {
            mirroredStreamId = nil
            mirroredVadActive = false
        }

        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let endedAt = fmt.string(from: Date())
        let del = delegate
        delegateQueue.async {
            del?.macAudioDidCloseStream(
                streamId: sid,
                wavPath: wavPath,
                archiveBytes: bytes,
                durationMs: durMs,
                packetCount: packets,
                endedAt: endedAt,
                reason: reason,
                captureMode: closedMode
            )
        }
    }
}

private func macAudioInputRenderCallback(
    inRefCon: UnsafeMutableRawPointer,
    ioActionFlags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    inTimeStamp: UnsafePointer<AudioTimeStamp>,
    inBusNumber: UInt32,
    inNumberFrames: UInt32,
    ioData: UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus {
    let engine = Unmanaged<MacAudioEngine>.fromOpaque(inRefCon).takeUnretainedValue()
    return engine.handleHALInput(
        ioActionFlags: ioActionFlags,
        inTimeStamp: inTimeStamp,
        inBusNumber: inBusNumber,
        inNumberFrames: inNumberFrames
    )
}
