import Foundation
import CoreAudio

// MARK: - Host <-> Native Mac Audio Collector NDJSON Protocol (v1)

public enum MacCaptureMode: String, Sendable, Equatable {
    case off = "off"
    case systemOnly = "system_only"
    case micAndSystem = "mic_and_system"

    public var wantsMic: Bool {
        self == .micAndSystem
    }

    public var wantsSystemAudio: Bool {
        self == .micAndSystem || self == .systemOnly
    }

    public var isActive: Bool {
        self != .off
    }

    public static func parse(_ raw: String?) -> MacCaptureMode? {
        guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !s.isEmpty else {
            return nil
        }
        return MacCaptureMode(rawValue: s)
    }
}

public struct MacCaptureModeTransitionPlan: Sendable, Equatable {
    public let fromMode: MacCaptureMode
    public let toMode: MacCaptureMode
    public let startMic: Bool
    public let stopMic: Bool
    public let startSystemAudio: Bool
    public let stopSystemAudio: Bool
    public let keepSystemAudioRunning: Bool
    public let closeActiveStream: Bool
    public let needDrainTimer: Bool

    public init(
        fromMode: MacCaptureMode,
        toMode: MacCaptureMode,
        startMic: Bool,
        stopMic: Bool,
        startSystemAudio: Bool,
        stopSystemAudio: Bool,
        keepSystemAudioRunning: Bool,
        closeActiveStream: Bool,
        needDrainTimer: Bool
    ) {
        self.fromMode = fromMode
        self.toMode = toMode
        self.startMic = startMic
        self.stopMic = stopMic
        self.startSystemAudio = startSystemAudio
        self.stopSystemAudio = stopSystemAudio
        self.keepSystemAudioRunning = keepSystemAudioRunning
        self.closeActiveStream = closeActiveStream
        self.needDrainTimer = needDrainTimer
    }
}

public enum MacAudioProtocol {
    public static let version = 1
    public static let forbiddenSecretKeys: Set<String> = [
        "device_secret",
        "deviceSecret",
        "token",
        "secret",
        "password",
        "access_token",
        "accessToken",
    ]

    public struct IncomingCommand: Sendable {
        public let kind: String
        public let requestId: String?
        public let reason: String?
        public let muted: Bool?
        public let enableSystemAudio: Bool?
        public let mode: MacCaptureMode?
        public let streamId: String?
        public let excludeMusicApps: Bool?
        public let excludedBundleIds: [String]?

        public init(
            kind: String,
            requestId: String? = nil,
            reason: String? = nil,
            muted: Bool? = nil,
            enableSystemAudio: Bool? = nil,
            mode: MacCaptureMode? = nil,
            streamId: String? = nil,
            excludeMusicApps: Bool? = nil,
            excludedBundleIds: [String]? = nil
        ) {
            self.kind = kind
            self.requestId = requestId
            self.reason = reason
            self.muted = muted
            self.enableSystemAudio = enableSystemAudio
            self.mode = mode
            self.streamId = streamId
            self.excludeMusicApps = excludeMusicApps
            self.excludedBundleIds = excludedBundleIds
        }
    }

    public static func planModeTransition(
        from currentMode: MacCaptureMode,
        to targetMode: MacCaptureMode,
        micRunning: Bool,
        systemAudioRunning: Bool,
        enableSystemAudio: Bool = true
    ) -> MacCaptureModeTransitionPlan {
        let wantMic = targetMode.wantsMic
        let wantSys: Bool
        switch targetMode {
        case .off:
            wantSys = false
        case .systemOnly:
            wantSys = true
        case .micAndSystem:
            wantSys = enableSystemAudio
        }

        return MacCaptureModeTransitionPlan(
            fromMode: currentMode,
            toMode: targetMode,
            startMic: wantMic && !micRunning,
            stopMic: !wantMic && micRunning,
            startSystemAudio: wantSys && !systemAudioRunning,
            stopSystemAudio: !wantSys && systemAudioRunning,
            keepSystemAudioRunning: wantSys && systemAudioRunning,
            closeActiveStream: currentMode != targetMode,
            needDrainTimer: wantMic || wantSys
        )
    }

    public static func decodeCommand(from line: String) -> IncomingCommand? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let kind = obj["kind"] as? String,
              !kind.isEmpty else {
            return nil
        }
        let requestId = obj["requestId"] as? String
        let reason = obj["reason"] as? String
        let muted = obj["muted"] as? Bool
        let enableSystemAudio = obj["enableSystemAudio"] as? Bool
        let mode = MacCaptureMode.parse(obj["mode"] as? String)
        let streamId = obj["streamId"] as? String
        let excludeMusicApps = obj["excludeMusicApps"] as? Bool
        let rawList = (obj["excludedBundleIds"] as? [Any]) ?? (obj["excludedApps"] as? [Any])
        let excludedBundleIds: [String]? = rawList.map { arr in
            arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        }
        return IncomingCommand(
            kind: kind,
            requestId: requestId,
            reason: reason,
            muted: muted,
            enableSystemAudio: enableSystemAudio,
            mode: mode,
            streamId: streamId,
            excludeMusicApps: excludeMusicApps,
            excludedBundleIds: excludedBundleIds
        )
    }

    public static func encodeEvent(_ kind: String, fields: [String: Any] = [:]) -> String? {
        var payload = sanitize(dictionary: fields)
        payload["v"] = version
        payload["kind"] = kind
        payload["ts"] = Int64(Date().timeIntervalSince1970 * 1000)
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let line = String(data: data, encoding: .utf8) else {
            return nil
        }
        return line
    }

    public static func sanitize(dictionary: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        for (k, v) in dictionary {
            if forbiddenSecretKeys.contains(k) || k.lowercased().contains("secret") {
                continue
            }
            out[k] = sanitizeValue(v)
        }
        return out
    }

    private static func sanitizeValue(_ value: Any) -> Any {
        if let d = value as? [String: Any] { return sanitize(dictionary: d) }
        if let arr = value as? [Any] { return arr.map { sanitizeValue($0) } }
        if value is String || value is NSNumber || value is Bool || value is NSNull { return value }
        return String(describing: value)
    }
}

// MARK: - CoreAudio System Audio Music/Media Process Filter

public enum MacSystemAudioProcessFilter {
    /// 默认跳过的纯音乐播放器 Bundle ID（保留会议/通话/浏览器音频）。
    public static let defaultExcludedBundleIds: [String] = [
        "com.apple.Music",
        "com.spotify.client",
        "com.netease.163music",
        "com.tencent.QQMusicMac",
        "com.kugou.mac",
        "com.kugou.KugouMusic",
        "com.kuwo.mac",
        "com.kuwo.KuwoMusic",
        "com.bytedance.luna.music",
        "com.soda.music",
        "com.tidal.desktop",
        "com.amazon.music",
    ]

    public static func normalizeBlacklist(_ raw: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for item in raw {
            let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.count >= 2 else { continue }
            let key = trimmed.lowercased()
            if seen.insert(key).inserted {
                out.append(trimmed)
            }
        }
        return out
    }

    public static func shouldExcludeProcess(
        bundleId: String?,
        appName: String?,
        enabled: Bool,
        blacklist: [String]
    ) -> Bool {
        guard enabled, !blacklist.isEmpty else { return false }
        let normBid = (bundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normName = (appName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normBid.isEmpty || !normName.isEmpty else { return false }

        let bidSegments = normBid.split(separator: ".").map(String.init)
        for rawPattern in blacklist {
            let pat = rawPattern.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard pat.count >= 2 else { continue }
            if pat.contains(".") {
                if !normBid.isEmpty && (normBid == pat || normBid.hasPrefix(pat + ".")) {
                    return true
                }
            } else {
                if !normName.isEmpty && normName == pat {
                    return true
                }
                if pat.count >= 4 && !bidSegments.isEmpty && bidSegments.contains(pat) {
                    return true
                }
            }
        }
        return false
    }
}

// MARK: - CoreAudio Built-in Microphone Selector (Strictly Anti-Bluetooth HFP)

public struct MacAudioDeviceInfo: Sendable, Equatable {
    public let deviceID: AudioDeviceID
    public let uid: String
    public let name: String
    public let transportType: UInt32
    public let inputChannels: Int
    public let nominalSampleRate: Double
    public let isAlive: Bool

    public init(
        deviceID: AudioDeviceID,
        uid: String,
        name: String,
        transportType: UInt32,
        inputChannels: Int,
        nominalSampleRate: Double = 48000,
        isAlive: Bool = true
    ) {
        self.deviceID = deviceID
        self.uid = uid
        self.name = name
        self.transportType = transportType
        self.inputChannels = inputChannels
        self.nominalSampleRate = nominalSampleRate
        self.isAlive = isAlive
    }

    public var isBluetooth: Bool {
        if transportType == kAudioDeviceTransportTypeBluetooth
            || transportType == kAudioDeviceTransportTypeBluetoothLE
            || transportType == kAudioDeviceTransportTypeAirPlay {
            return true
        }
        let low = name.lowercased()
        if low.contains("airpods") || low.contains("bluetooth") || low.contains("hands-free") || low.contains("hfp") {
            return true
        }
        return false
    }

    public var isVirtualOrAggregate: Bool {
        if transportType == kAudioDeviceTransportTypeVirtual
            || transportType == kAudioDeviceTransportTypeAggregate {
            return true
        }
        let low = uid.lowercased()
        if low.contains("dshassistant") || low.contains("caddefaultdeviceaggregate") || low.contains("blackhole") || low.contains("soundflower") {
            return true
        }
        return false
    }

    public var isBuiltIn: Bool {
        transportType == kAudioDeviceTransportTypeBuiltIn && !isVirtualOrAggregate && !isBluetooth
    }

    public var isWiredNonBluetooth: Bool {
        let wired: Set<UInt32> = [
            kAudioDeviceTransportTypeUSB,
            kAudioDeviceTransportTypePCI,
            kAudioDeviceTransportTypeThunderbolt,
            kAudioDeviceTransportTypeDisplayPort,
            kAudioDeviceTransportTypeHDMI,
            kAudioDeviceTransportTypeFireWire,
        ]
        return wired.contains(transportType) && !isBluetooth && !isVirtualOrAggregate
    }

    public var transportLabel: String {
        switch transportType {
        case kAudioDeviceTransportTypeBuiltIn: return "built_in"
        case kAudioDeviceTransportTypeBluetooth: return "bluetooth"
        case kAudioDeviceTransportTypeBluetoothLE: return "bluetooth_le"
        case kAudioDeviceTransportTypeUSB: return "usb"
        case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt"
        case kAudioDeviceTransportTypeDisplayPort: return "displayport"
        case kAudioDeviceTransportTypeHDMI: return "hdmi"
        case kAudioDeviceTransportTypePCI: return "pci"
        case kAudioDeviceTransportTypeVirtual: return "virtual"
        case kAudioDeviceTransportTypeAggregate: return "aggregate"
        case kAudioDeviceTransportTypeAirPlay: return "airplay"
        default: return String(format: "0x%08x", transportType)
        }
    }
}

public enum MacMicSelectionResult: Sendable, Equatable {
    case builtIn(MacAudioDeviceInfo)
    case wiredFallback(MacAudioDeviceInfo, reason: String)
    case unavailable(reason: String, skippedBluetoothCount: Int)

    public var device: MacAudioDeviceInfo? {
        switch self {
        case .builtIn(let d): return d
        case .wiredFallback(let d, _): return d
        case .unavailable: return nil
        }
    }
}

public enum MacAudioDeviceSelector {
    /// Selects the Mac Built-in Microphone strictly, NEVER selecting Bluetooth/AirPods inputs
    /// (which would force Bluetooth headsets into 8kHz HFP call mode and destroy audio quality).
    public static func selectBestInputDevice(from devices: [MacAudioDeviceInfo]) -> MacMicSelectionResult {
        let inputs = devices.filter { $0.isAlive && $0.inputChannels > 0 }
        let btCount = inputs.filter { $0.isBluetooth }.count

        // Priority 1: Genuine Built-in Mic (MacBook Pro/Air, iMac, Studio Display internal)
        let builtIns = inputs.filter { $0.isBuiltIn }
        if !builtIns.isEmpty {
            let ranked = builtIns.sorted { a, b in
                scoreBuiltInName(a.name) > scoreBuiltInName(b.name)
            }
            return .builtIn(ranked[0])
        }

        // Priority 2: On desktop Macs (Mac mini / Mac Studio) without an internal mic,
        // allow a non-Bluetooth wired mic (USB/Thunderbolt/DisplayPort), still strictly excluding Bluetooth.
        let wired = inputs.filter { $0.isWiredNonBluetooth }
        if !wired.isEmpty {
            return .wiredFallback(
                wired[0],
                reason: "当前 Mac 无内置麦克风，已安全回退至有线麦克风（\(wired[0].name)），仍跳过蓝牙耳机"
            )
        }

        if btCount > 0 {
            return .unavailable(
                reason: "未检测到 Mac 内置麦克风（已跳过 \(btCount) 个蓝牙输入设备以防触发 HFP 音质降级）",
                skippedBluetoothCount: btCount
            )
        }
        return .unavailable(reason: "未检测到可用 Mac 内置麦克风", skippedBluetoothCount: 0)
    }

    private static func scoreBuiltInName(_ name: String) -> Int {
        let low = name.lowercased()
        var score = 10
        if low.contains("macbook") || low.contains("内置") || low.contains("内建") || low.contains("built-in") {
            score += 20
        }
        if low.contains("microphone") || low.contains("麦克风") || low.contains("mic") {
            score += 10
        }
        if low.contains("continuity") || low.contains("iphone") || low.contains("ipad") {
            score -= 25
        }
        return score
    }

    /// Enumerates all live CoreAudio hardware input devices on this Mac.
    public static func enumerateInputDevices() -> [MacAudioDeviceInfo] {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var dataSize: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &dataSize) == noErr,
              dataSize > 0 else {
            return []
        }
        let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
        var ids = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &dataSize, &ids) == noErr else {
            return []
        }

        var result: [MacAudioDeviceInfo] = []
        for id in ids {
            let inputCh = queryInputChannelCount(deviceID: id)
            guard inputCh > 0 else { continue }
            let name = queryStringProperty(deviceID: id, selector: kAudioDevicePropertyDeviceNameCFString) ?? "Unknown Audio Input"
            let uid = queryStringProperty(deviceID: id, selector: kAudioDevicePropertyDeviceUID) ?? "\(id)"
            let transport = queryUInt32Property(deviceID: id, selector: kAudioDevicePropertyTransportType) ?? 0
            let alive = (queryUInt32Property(deviceID: id, selector: kAudioDevicePropertyDeviceIsAlive) ?? 1) != 0
            let sr = queryNominalSampleRate(deviceID: id) ?? 48000
            result.append(MacAudioDeviceInfo(
                deviceID: id,
                uid: uid,
                name: name,
                transportType: transport,
                inputChannels: inputCh,
                nominalSampleRate: sr,
                isAlive: alive
            ))
        }
        return result
    }

    public static func queryInputChannelCount(deviceID: AudioDeviceID) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &size) == noErr, size > 0 else {
            return 0
        }
        let rawPtr = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { rawPtr.deallocate() }
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, rawPtr) == noErr else {
            return 0
        }
        let abl = UnsafeMutableAudioBufferListPointer(rawPtr.assumingMemoryBound(to: AudioBufferList.self))
        var channels = 0
        for buf in abl {
            channels += Int(buf.mNumberChannels)
        }
        return channels
    }

    public static func queryStringProperty(deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &cfStr) == noErr,
              let unwrapped = cfStr?.takeRetainedValue() else {
            return nil
        }
        return unwrapped as String
    }

    public static func queryUInt32Property(deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> UInt32? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &value) == noErr else {
            return nil
        }
        return value
    }

    public static func queryNominalSampleRate(deviceID: AudioDeviceID) -> Double? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var rate: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &rate) == noErr, rate > 0 else {
            return nil
        }
        return Double(rate)
    }
}

// MARK: - Lightweight Local Energy/VAD Gate (Zero-Presence Silence)

public struct MacVadChunk: Sendable {
    public let pcm: Data
    public let rms: Double
    public let durationMs: Int
    public let capturedAtMs: Int64

    public init(pcm: Data, rms: Double, durationMs: Int, capturedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0)) {
        self.pcm = pcm
        self.rms = rms
        self.durationMs = durationMs
        self.capturedAtMs = capturedAtMs
    }
}

public enum MacVadDecision: Sendable {
    /// Quiet ambient background — do NOT emit chunk, do NOT open/grow WAV, do NOT wake MLX ASR.
    case suppressedSilence(rms: Double, shouldCloseStream: Bool)
    /// Speech started — includes pre-roll chunks so initial syllables are never clipped.
    case speechStart(chunks: [MacVadChunk], rms: Double)
    /// Speech ongoing or within hangover window — emit chunk normally.
    case speechContinue(chunk: MacVadChunk, rms: Double, inHangover: Bool)
}

public final class MacAudioVadGate {
    public let minRmsThreshold: Double
    public let noiseFloorMultiplier: Double
    public let preRollChunks: Int
    public let hangoverMs: Int
    public let idleCloseMs: Int
    public let shortBurstIdleCloseMs: Int
    public let meetingSpeechThresholdMs: Int

    private var noiseFloor: Double
    private var preRoll: [MacVadChunk] = []
    private var speechActive: Bool = false
    private var streamOpen: Bool = false
    private var silenceElapsedMs: Int = 0
    private var hangoverRemainingMs: Int = 0
    private var onsetConfirmCount: Int = 0
    private var streamSpeechMs: Int = 0
    private var speechBurstCount: Int = 0

    public init(
        minRmsThreshold: Double = 0.008,
        noiseFloorMultiplier: Double = 2.6,
        preRollChunks: Int = 3,
        hangoverMs: Int = 2400,
        idleCloseMs: Int = 120_000,
        shortBurstIdleCloseMs: Int? = nil,
        meetingSpeechThresholdMs: Int = 4_000
    ) {
        self.minRmsThreshold = max(0.001, minRmsThreshold)
        self.noiseFloorMultiplier = max(1.4, noiseFloorMultiplier)
        self.preRollChunks = max(1, min(10, preRollChunks))
        self.hangoverMs = max(200, hangoverMs)
        let resolvedIdle = max(400, idleCloseMs)
        self.idleCloseMs = resolvedIdle
        let defaultShort = resolvedIdle > 30_000 ? 30_000 : resolvedIdle
        self.shortBurstIdleCloseMs = max(400, min(resolvedIdle, shortBurstIdleCloseMs ?? defaultShort))
        self.meetingSpeechThresholdMs = max(200, meetingSpeechThresholdMs)
        self.noiseFloor = minRmsThreshold * 0.45
    }

    public var isSpeechActive: Bool { speechActive }
    public var isStreamOpen: Bool { streamOpen }
    public var currentThreshold: Double { max(minRmsThreshold, noiseFloor * noiseFloorMultiplier) }

    public func effectiveIdleCloseMs(preferLongIdle: Bool = false) -> Int {
        if preferLongIdle || streamSpeechMs >= meetingSpeechThresholdMs || speechBurstCount >= 2 {
            return idleCloseMs
        }
        return shortBurstIdleCloseMs
    }

    public static func computeRms(s16le data: Data) -> Double {
        let count = data.count / 2
        guard count > 0 else { return 0 }
        var sumSq: Double = 0
        data.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<count {
                let s = Double(samples[i]) / 32768.0
                sumSq += s * s
            }
        }
        return sqrt(sumSq / Double(count))
    }

    public func process(
        pcm: Data,
        durationMs: Int,
        capturedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0),
        preferLongIdle: Bool = false
    ) -> MacVadDecision {
        let rms = Self.computeRms(s16le: pcm)
        let threshold = currentThreshold
        let isVoice = rms >= threshold
        let chunk = MacVadChunk(pcm: pcm, rms: rms, durationMs: max(20, durationMs), capturedAtMs: capturedAtMs)

        if isVoice {
            silenceElapsedMs = 0
            hangoverRemainingMs = hangoverMs
            onsetConfirmCount += 1
            streamSpeechMs += chunk.durationMs

            if !streamOpen {
                // First voice frame opens stream immediately with pre-roll (0 clipped syllables)
                streamOpen = true
                speechActive = true
                speechBurstCount = 1
                var batch = preRoll
                preRoll.removeAll(keepingCapacity: true)
                batch.append(chunk)
                return .speechStart(chunks: batch, rms: rms)
            }

            if !speechActive {
                speechActive = true
                speechBurstCount += 1
                var batch = preRoll
                preRoll.removeAll(keepingCapacity: true)
                batch.append(chunk)
                return .speechStart(chunks: batch, rms: rms)
            }

            return .speechContinue(chunk: chunk, rms: rms, inHangover: false)
        }

        // Below speech threshold: gently adapt ambient noise floor
        onsetConfirmCount = 0
        noiseFloor = max(0.0005, min(minRmsThreshold * 1.6, noiseFloor * 0.96 + rms * 0.04))

        if speechActive {
            hangoverRemainingMs -= chunk.durationMs
            if hangoverRemainingMs > 0 {
                return .speechContinue(chunk: chunk, rms: rms, inHangover: true)
            }
            speechActive = false
            silenceElapsedMs = chunk.durationMs
            pushPreRoll(chunk)
            return .suppressedSilence(rms: rms, shouldCloseStream: false)
        }

        pushPreRoll(chunk)
        if streamOpen {
            silenceElapsedMs += chunk.durationMs
            if silenceElapsedMs >= effectiveIdleCloseMs(preferLongIdle: preferLongIdle) {
                streamOpen = false
                silenceElapsedMs = 0
                streamSpeechMs = 0
                speechBurstCount = 0
                return .suppressedSilence(rms: rms, shouldCloseStream: true)
            }
        }
        return .suppressedSilence(rms: rms, shouldCloseStream: false)
    }

    public func reset() {
        preRoll.removeAll(keepingCapacity: true)
        speechActive = false
        streamOpen = false
        silenceElapsedMs = 0
        hangoverRemainingMs = 0
        onsetConfirmCount = 0
        streamSpeechMs = 0
        speechBurstCount = 0
        noiseFloor = minRmsThreshold * 0.45
    }

    private func pushPreRoll(_ chunk: MacVadChunk) {
        preRoll.append(chunk)
        if preRoll.count > preRollChunks {
            preRoll.removeFirst(preRoll.count - preRollChunks)
        }
    }
}

// MARK: - Thread-Safe Float32 Ring Buffer & Mixer & Streaming WAV Writer

public final class MacPcmRingBuffer {
    private let lock = NSLock()
    private var storage: [Float]
    private var readIndex = 0
    private var writeIndex = 0
    private var count = 0

    public init(capacitySamples: Int = 16000 * 3) {
        self.storage = [Float](repeating: 0, count: max(1600, capacitySamples))
    }

    public func write(_ samples: [Float]) {
        guard !samples.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        let cap = storage.count
        for s in samples {
            storage[writeIndex] = s
            writeIndex = (writeIndex + 1) % cap
            if count < cap {
                count += 1
            } else {
                // Overwrite oldest when full (low-latency real-time streaming)
                readIndex = (readIndex + 1) % cap
            }
        }
    }

    public func read(count requested: Int) -> [Float] {
        guard requested > 0 else { return [] }
        lock.lock()
        defer { lock.unlock() }
        let available = min(requested, count)
        var out = [Float](repeating: 0, count: requested)
        let cap = storage.count
        for i in 0..<available {
            out[i] = storage[readIndex]
            readIndex = (readIndex + 1) % cap
        }
        count -= available
        return out
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        readIndex = 0
        writeIndex = 0
        count = 0
    }

    public var availableSamples: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}

public enum MacAudioMixer {
    /// Downmixes interleaved multi-channel Float32 PCM to mono and resamples cleanly to 16kHz.
    public static func downmixAndResampleTo16kMono(
        interleaved: [Float],
        channels: Int,
        inputSampleRate: Double,
        targetSampleRate: Double = 16000
    ) -> [Float] {
        let ch = max(1, channels)
        let frameCount = interleaved.count / ch
        guard frameCount > 0, inputSampleRate > 0 else { return [] }

        var mono = [Float](repeating: 0, count: frameCount)
        let invCh = 1.0 / Float(ch)
        for f in 0..<frameCount {
            var sum: Float = 0
            let base = f * ch
            for c in 0..<ch {
                sum += interleaved[base + c]
            }
            mono[f] = sum * invCh
        }

        if abs(inputSampleRate - targetSampleRate) < 1.0 {
            return mono
        }

        let ratio = inputSampleRate / targetSampleRate
        let outCount = max(1, Int(Double(frameCount) / ratio))
        var out = [Float](repeating: 0, count: outCount)
        // Simple box/linear anti-aliasing decimation when downsampling (e.g. 48k -> 16k)
        if ratio >= 2.0 {
            let win = max(1, Int(floor(ratio)))
            for i in 0..<outCount {
                let start = min(frameCount - 1, Int(Double(i) * ratio))
                let end = min(frameCount, start + win)
                var acc: Float = 0
                for j in start..<end { acc += mono[j] }
                out[i] = acc / Float(max(1, end - start))
            }
        } else {
            for i in 0..<outCount {
                let pos = Double(i) * ratio
                let idx0 = min(frameCount - 1, Int(floor(pos)))
                let idx1 = min(frameCount - 1, idx0 + 1)
                let frac = Float(pos - Double(idx0))
                out[i] = mono[idx0] * (1.0 - frac) + mono[idx1] * frac
            }
        }
        return out
    }

    /// Scales standalone system audio loopback samples cleanly with soft limiting (for `system_only` mode).
    public static func scaleSystemOnly(_ system: [Float], gain: Float = 0.95) -> [Float] {
        guard !system.isEmpty else { return [] }
        return system.map { softClamp($0 * gain) }
    }

    /// Mixes Built-in Mic mono Float32 with System Audio Loopback mono Float32, applying soft limiting.
    public static func mixMicAndSystem(
        mic: [Float],
        system: [Float]?,
        micGain: Float = 1.0,
        systemGain: Float = 0.85
    ) -> [Float] {
        guard let sys = system, !sys.isEmpty else {
            if micGain == 1.0 { return mic }
            return mic.map { softClamp($0 * micGain) }
        }
        let n = mic.count
        var out = [Float](repeating: 0, count: n)
        for i in 0..<n {
            let s = i < sys.count ? sys[i] : 0
            out[i] = softClamp(mic[i] * micGain + s * systemGain)
        }
        return out
    }

    @inline(__always)
    public static func softClamp(_ x: Float) -> Float {
        let knee: Float = 0.9
        if x > knee {
            return knee + (1.0 - knee) * tanh((x - knee) / (1.0 - knee))
        }
        if x < -knee {
            return -knee + (1.0 - knee) * tanh((x + knee) / (1.0 - knee))
        }
        return x
    }

    public static func encodeS16LE(_ samples: [Float]) -> Data {
        var data = Data(count: samples.count * 2)
        data.withUnsafeMutableBytes { raw in
            let dst = raw.bindMemory(to: Int16.self)
            for i in 0..<samples.count {
                let clamped = max(-1.0, min(1.0, samples[i]))
                let scaled = Int32(clamped * 32767.0)
                dst[i] = Int16(clamping: scaled).littleEndian
            }
        }
        return data
    }
}

/// Streaming 16kHz s16le mono WAV archive writer (opened lazily ONLY on speech onset).
public final class StreamingWavWriter {
    public let url: URL
    public let sampleRate: UInt32
    public let channels: UInt16
    private let handle: FileHandle
    public private(set) var dataBytes: UInt32 = 0
    private var finalized = false

    public init(url: URL, sampleRate: UInt32 = 16000, channels: UInt16 = 1) throws {
        self.url = url
        self.sampleRate = sampleRate
        self.channels = channels
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.handle = try FileHandle(forWritingTo: url)
        try self.handle.write(contentsOf: Self.makeHeader(dataBytes: 0, sampleRate: sampleRate, channels: channels))
    }

    public func append(pcm: Data) throws {
        guard !finalized, !pcm.isEmpty else { return }
        try handle.write(contentsOf: pcm)
        let next = UInt64(dataBytes) + UInt64(pcm.count)
        dataBytes = UInt32(min(UInt64(UInt32.max - 44), next))
    }

    public func finalize() throws {
        guard !finalized else { return }
        finalized = true
        try handle.seek(toOffset: 0)
        try handle.write(contentsOf: Self.makeHeader(dataBytes: dataBytes, sampleRate: sampleRate, channels: channels))
        try handle.synchronize()
        try handle.close()
    }

    public static func makeHeader(dataBytes: UInt32, sampleRate: UInt32, channels: UInt16) -> Data {
        let bitsPerSample: UInt16 = 16
        let blockAlign = channels * (bitsPerSample / 8)
        let byteRate = sampleRate * UInt32(blockAlign)
        var d = Data(capacity: 44)
        d.append(contentsOf: "RIFF".utf8)
        appendLE(&d, UInt32(36) &+ dataBytes)
        d.append(contentsOf: "WAVE".utf8)
        d.append(contentsOf: "fmt ".utf8)
        appendLE(&d, UInt32(16))
        appendLE(&d, UInt16(1)) // PCM
        appendLE(&d, channels)
        appendLE(&d, sampleRate)
        appendLE(&d, byteRate)
        appendLE(&d, blockAlign)
        appendLE(&d, bitsPerSample)
        d.append(contentsOf: "data".utf8)
        appendLE(&d, dataBytes)
        return d
    }

    private static func appendLE<T: FixedWidthInteger>(_ d: inout Data, _ value: T) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { d.append(contentsOf: $0) }
    }
}
