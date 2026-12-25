import Foundation
import CoreAudio

private var passed = 0
private var failed = 0

private func check(_ condition: Bool, _ label: String) {
    if condition {
        passed += 1
    } else {
        failed += 1
        fputs("FAIL: \(label)\n", stderr)
    }
}

// 1. NDJSON Protocol decode/encode & secret redaction
do {
    let cmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"start_capture","requestId":"r1","enableSystemAudio":true,"reason":"arbiter"}"#)
    check(cmd?.kind == "start_capture" && cmd?.requestId == "r1" && cmd?.enableSystemAudio == true, "decodeCommand parses start_capture")

    let muteCmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"set_mute","muted":true,"reason":"private_call"}"#)
    check(muteCmd?.kind == "set_mute" && muteCmd?.muted == true && muteCmd?.reason == "private_call", "decodeCommand parses set_mute")

    let modeSysCmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"set_capture_mode","requestId":"r2","mode":"system_only","reason":"a1_live_primary"}"#)
    check(modeSysCmd?.kind == "set_capture_mode" && modeSysCmd?.mode == .systemOnly && modeSysCmd?.requestId == "r2", "decodeCommand parses set_capture_mode=system_only")

    let modeMixCmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"set_capture_mode","requestId":"r3","mode":"mic_and_system"}"#)
    check(modeMixCmd?.mode == .micAndSystem, "decodeCommand parses set_capture_mode=mic_and_system")

    let modeOffCmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"set_capture_mode","requestId":"r4","mode":"off"}"#)
    check(modeOffCmd?.mode == .off, "decodeCommand parses set_capture_mode=off")

    let encoded = MacAudioProtocol.encodeEvent("device_status", fields: [
        "micDeviceName": "MacBook Pro Microphone",
        "deviceSecret": "LEAK_TEST",
        "nested": ["access_token": "BAD_TOKEN", "ok": true],
    ]) ?? ""
    check(!encoded.contains("LEAK_TEST") && !encoded.contains("BAD_TOKEN"), "encodeEvent strips secrets")
    check(encoded.contains("MacBook Pro Microphone"), "encodeEvent keeps safe fields")
}

// 1b. 3-State Orthogonal Hot-Switch Transition Plan (Process Tap MUST NOT restart on mic_and_system <-> system_only)
do {
    // off -> mic_and_system: starts both mic and system audio
    let p1 = MacAudioProtocol.planModeTransition(from: .off, to: .micAndSystem, micRunning: false, systemAudioRunning: false, enableSystemAudio: true)
    check(p1.startMic && !p1.stopMic && p1.startSystemAudio && !p1.stopSystemAudio && !p1.keepSystemAudioRunning && p1.needDrainTimer, "off -> mic_and_system starts mic + system audio")

    // mic_and_system -> system_only (A1 takes over room mic!): stops ONLY mic, keeps Process Tap untouched!
    let p2 = MacAudioProtocol.planModeTransition(from: .micAndSystem, to: .systemOnly, micRunning: true, systemAudioRunning: true, enableSystemAudio: true)
    check(!p2.startMic && p2.stopMic && !p2.startSystemAudio && !p2.stopSystemAudio && p2.keepSystemAudioRunning && p2.closeActiveStream && p2.needDrainTimer, "mic_and_system -> system_only stops ONLY mic and keeps Process Tap running without restart")

    // system_only -> mic_and_system (A1 disconnects / needs sync!): starts ONLY mic, keeps Process Tap untouched!
    let p3 = MacAudioProtocol.planModeTransition(from: .systemOnly, to: .micAndSystem, micRunning: false, systemAudioRunning: true, enableSystemAudio: true)
    check(p3.startMic && !p3.stopMic && !p3.startSystemAudio && !p3.stopSystemAudio && p3.keepSystemAudioRunning && p3.closeActiveStream && p3.needDrainTimer, "system_only -> mic_and_system starts ONLY mic and keeps Process Tap running without restart")

    // system_only -> off (mute / lock screen): stops Process Tap and disables drain timer
    let p4 = MacAudioProtocol.planModeTransition(from: .systemOnly, to: .off, micRunning: false, systemAudioRunning: true, enableSystemAudio: true)
    check(!p4.startMic && !p4.stopMic && !p4.startSystemAudio && p4.stopSystemAudio && !p4.keepSystemAudioRunning && !p4.needDrainTimer, "system_only -> off stops Process Tap cleanly")

    // off -> system_only (startup when A1 already primary): does NOT start mic, starts only system audio
    let p5 = MacAudioProtocol.planModeTransition(from: .off, to: .systemOnly, micRunning: false, systemAudioRunning: false, enableSystemAudio: true)
    check(!p5.startMic && !p5.stopMic && p5.startSystemAudio && !p5.stopSystemAudio && p5.needDrainTimer, "off -> system_only starts Process Tap without opening mic")

    // scaleSystemOnly keeps clean digital audio within [-1, 1]
    let scaled = MacAudioMixer.scaleSystemOnly([0.0, 0.5, 1.2, -1.2], gain: 0.95)
    check(scaled.count == 4 && scaled[0] == 0.0 && abs(scaled[1] - 0.475) < 0.01 && scaled[2] <= 1.0 && scaled[3] >= -1.0, "scaleSystemOnly scales and soft-limits standalone system audio")
}

// 2. Built-in Mic strict lock & Anti-Bluetooth HFP protection
do {
    let airpods = MacAudioDeviceInfo(
        deviceID: 101, uid: "bt-airpods", name: "AirPods Pro",
        transportType: kAudioDeviceTransportTypeBluetooth, inputChannels: 1
    )
    let sonyBt = MacAudioDeviceInfo(
        deviceID: 102, uid: "bt-sony", name: "WH-1000XM5 Hands-Free",
        transportType: kAudioDeviceTransportTypeBluetoothLE, inputChannels: 1
    )
    let builtIn = MacAudioDeviceInfo(
        deviceID: 103, uid: "BuiltInMicrophoneDevice", name: "MacBook Pro 麦克风",
        transportType: kAudioDeviceTransportTypeBuiltIn, inputChannels: 1
    )
    let usbMic = MacAudioDeviceInfo(
        deviceID: 104, uid: "usb-shure", name: "Shure MV7",
        transportType: kAudioDeviceTransportTypeUSB, inputChannels: 1
    )
    let virtualLoop = MacAudioDeviceInfo(
        deviceID: 105, uid: "io.github.dsh-assistant.tap.123", name: "DSHAssistantSystemTapAggregate",
        transportType: kAudioDeviceTransportTypeAggregate, inputChannels: 2
    )

    // Even when AirPods & USB & Aggregate are present, MUST lock onto Built-in Mic
    let sel1 = MacAudioDeviceSelector.selectBestInputDevice(from: [airpods, sonyBt, virtualLoop, usbMic, builtIn])
    if case .builtIn(let dev) = sel1 {
        check(dev.deviceID == builtIn.deviceID, "selectBestInputDevice strictly prefers Built-in Mic over AirPods/USB/Aggregate")
    } else {
        check(false, "expected .builtIn selection, got \(sel1)")
    }

    // Mac mini/Studio without built-in mic: allow wired USB fallback, still skipping Bluetooth
    let sel2 = MacAudioDeviceSelector.selectBestInputDevice(from: [airpods, virtualLoop, usbMic])
    if case .wiredFallback(let dev, _) = sel2 {
        check(dev.deviceID == usbMic.deviceID, "desktop Mac without built-in mic falls back to wired USB while skipping AirPods")
    } else {
        check(false, "expected .wiredFallback selection, got \(sel2)")
    }

    // Bluetooth-only machine: MUST REFUSE Bluetooth to prevent 8kHz HFP degradation!
    let sel3 = MacAudioDeviceSelector.selectBestInputDevice(from: [airpods, sonyBt, virtualLoop])
    if case .unavailable(let reason, let skippedBt) = sel3 {
        check(skippedBt == 2 && reason.contains("蓝牙"), "refuses Bluetooth-only inputs to prevent HFP degradation")
    } else {
        check(false, "expected .unavailable when only Bluetooth inputs exist, got \(sel3)")
    }
}

// 3. Lightweight Local Energy/VAD Gate (zero-presence silence + pre-roll + hangover + idle close)
do {
    let gate = MacAudioVadGate(minRmsThreshold: 0.02, preRollChunks: 2, hangoverMs: 400, idleCloseMs: 600)
    let silentChunk = Data(count: 6400) // 200ms of pure zeros
    let voiceSamples = (0..<3200).map { i -> Float in Float(sin(Double(i) * 0.15) * 0.25) }
    let voiceChunk = MacAudioMixer.encodeS16LE(voiceSamples)

    // 10 consecutive silent chunks: ZERO emitted chunks, stream NEVER opened
    var silentEmitted = 0
    for _ in 0..<10 {
        if case .suppressedSilence(_, let close) = gate.process(pcm: silentChunk, durationMs: 200) {
            check(!close, "pure silence never triggers close when stream never opened")
        } else {
            silentEmitted += 1
        }
    }
    check(silentEmitted == 0 && !gate.isStreamOpen, "VAD suppresses pure silence without opening stream or emitting chunks")

    // Voice onset: emits pre-roll (2 chunks) + current voice chunk = 3 chunks
    let dStart = gate.process(pcm: voiceChunk, durationMs: 200)
    if case .speechStart(let batch, let rms) = dStart {
        check(batch.count == 3 && rms > 0.1, "voice onset flushes 2 pre-roll chunks + current chunk (\(batch.count))")
    } else {
        check(false, "expected .speechStart on voice onset")
    }

    // Hangover window (400ms): first silent chunk still continues speech, second ends speechActive
    let dHang1 = gate.process(pcm: silentChunk, durationMs: 200)
    if case .speechContinue(_, _, let inHang) = dHang1 {
        check(inHang == true, "first silent chunk within hangover continues stream")
    } else {
        check(false, "expected hangover continue")
    }
    let dHangEnd = gate.process(pcm: silentChunk, durationMs: 200)
    if case .suppressedSilence(_, let shouldClose) = dHangEnd {
        check(!shouldClose && !gate.isSpeechActive, "hangover expiry stops emitting chunks without closing stream yet")
    } else {
        check(false, "expected suppressedSilence at hangover expiry")
    }

    // Extended silence (600ms total after hangover): triggers stream close
    _ = gate.process(pcm: silentChunk, durationMs: 200)
    let dClose = gate.process(pcm: silentChunk, durationMs: 200)
    if case .suppressedSilence(_, let shouldClose) = dClose {
        check(shouldClose && !gate.isStreamOpen, "extended silence triggers clean stream close")
    } else {
        check(false, "expected stream close after idleCloseMs")
    }
}

// 4. Audio Resampler, Mic+System Mixer & Streaming WAV Writer
do {
    // 48kHz stereo (960 frames = 20ms) -> 16kHz mono (320 frames = 20ms)
    var stereo48k = [Float](repeating: 0, count: 960 * 2)
    for i in 0..<960 {
        stereo48k[i * 2] = 0.4
        stereo48k[i * 2 + 1] = 0.2
    }
    let mono16k = MacAudioMixer.downmixAndResampleTo16kMono(interleaved: stereo48k, channels: 2, inputSampleRate: 48000, targetSampleRate: 16000)
    check(mono16k.count == 320, "48kHz stereo 960 frames downmixes/resamples to 320 samples @ 16kHz (got \(mono16k.count))")
    check(abs(mono16k[10] - 0.3) < 0.01, "stereo average downmix accurate (got \(mono16k[10]))")

    // Mix mic + system audio with soft clamping
    let mixed = MacAudioMixer.mixMicAndSystem(mic: [0.6, 0.9], system: [0.5, 0.9], micGain: 1.0, systemGain: 0.85)
    check(mixed.count == 2 && mixed[0] > 0.9 && mixed[1] <= 1.0, "mic + system mixer combines signals with soft limiting")

    let tmpWav = FileManager.default.temporaryDirectory.appendingPathComponent("mac-audio-test-\(UUID().uuidString).wav")
    defer { try? FileManager.default.removeItem(at: tmpWav) }
    let writer = try StreamingWavWriter(url: tmpWav, sampleRate: 16000, channels: 1)
    let pcm = MacAudioMixer.encodeS16LE(mono16k)
    try writer.append(pcm: pcm)
    try writer.finalize()
    let data = try Data(contentsOf: tmpWav)
    check(data.count == 44 + pcm.count, "WAV file size equals 44-byte header + PCM bytes")
    check(String(data: data.prefix(4), encoding: .ascii) == "RIFF" && String(data: data.subdata(in: 8..<12), encoding: .ascii) == "WAVE", "WAV has valid RIFF/WAVE magic")
} catch {
    check(false, "WAV writer test threw: \(error)")
}

// 5. Reentrant Delegate & Stream-Close Deadlock Regression Test (vad_silence_idle & setCaptureMode)
final class ReentrantAuditDelegate: MacAudioEngineDelegate {
    weak var engine: MacAudioEngine?
    var invokeStopOnClose = false
    private let lock = NSLock()
    private var _events: [String] = []
    private var _chunkCapturedAts: [Int64] = []
    private var _closeObservedStreamIds: [String?] = []
    private var _closeObservedPackets: [Int] = []
    private var _closeObservedStates: [String] = []

    var events: [String] { lock.lock(); defer { lock.unlock() }; return _events }
    var chunkCapturedAts: [Int64] { lock.lock(); defer { lock.unlock() }; return _chunkCapturedAts }
    var closeObservedStreamIds: [String?] { lock.lock(); defer { lock.unlock() }; return _closeObservedStreamIds }
    var closeObservedPackets: [Int] { lock.lock(); defer { lock.unlock() }; return _closeObservedPackets }
    var closeObservedStates: [String] { lock.lock(); defer { lock.unlock() }; return _closeObservedStates }

    func resetEvents() {
        lock.lock()
        _events.removeAll()
        _chunkCapturedAts.removeAll()
        _closeObservedStreamIds.removeAll()
        _closeObservedPackets.removeAll()
        _closeObservedStates.removeAll()
        lock.unlock()
    }

    /// Mimics `MacAudioDaemon.computeStateString()` / `emitState()` reading engine getters inside delegate callbacks.
    private func simulateEmitState() -> String {
        guard let engine else { return "standby" }
        _ = engine.packetsSent
        _ = engine.latestRms
        _ = engine.vadActive
        _ = engine.captureMode
        if engine.isCapturing {
            return engine.currentStreamId != nil ? "streaming" : "listening"
        }
        return engine.currentStreamId != nil ? "streaming" : "standby"
    }

    func macAudioDidOpenStream(
        streamId: String,
        startedAt: String,
        wavPath: String?,
        micDeviceName: String,
        systemAudioActive: Bool,
        captureMode: MacCaptureMode
    ) {
        _ = simulateEmitState()
        lock.lock()
        _events.append("open:\(streamId)")
        lock.unlock()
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
        _ = engine?.currentStreamId
        _ = engine?.packetsSent
        _ = engine?.latestRms
        lock.lock()
        _events.append("chunk:\(streamId):\(seq)")
        _chunkCapturedAts.append(capturedAtMs)
        lock.unlock()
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
        // Previously this exact read (`engine.currentStreamId` inside `macAudioDidCloseStream` -> `emitState`)
        // triggered `BUG IN CLIENT OF LIBDISPATCH: dispatch_sync called on queue already owned by current thread`.
        let sidAfterClose = engine?.currentStreamId
        let pktsAfterClose = engine?.packetsSent ?? -1
        let computedState = simulateEmitState()
        if invokeStopOnClose {
            engine?.stopCapture(reason: "reentrant_delegate_stop")
        }
        lock.lock()
        _events.append("close:\(streamId):\(reason)")
        _closeObservedStreamIds.append(sidAfterClose)
        _closeObservedPackets.append(pktsAfterClose)
        _closeObservedStates.append(computedState)
        lock.unlock()
    }

    func macAudioDidReceiveFirstHardwareCallback() {}
    func macAudioDidEncounterError(code: String, message: String) {}
}

do {
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-audio-reentrant-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    let engine = MacAudioEngine(
        outDir: tmpDir,
        chunkMs: 200,
        vadThreshold: 0.02,
        vadHangoverMs: 400,
        vadIdleCloseMs: 600,
        enableSystemAudio: false
    )
    let del = ReentrantAuditDelegate()
    del.engine = engine
    engine.delegate = del

    let silentChunk = Data(count: 6400) // 200ms @ 16kHz s16le
    let voiceSamples = (0..<3200).map { i -> Float in Float(sin(Double(i) * 0.15) * 0.25) }
    let voiceChunk = MacAudioMixer.encodeS16LE(voiceSamples)

    // 5a. vad_silence_idle close path: open -> chunks -> vad_silence_idle close (delegate reads currentStreamId/emitState immediately)
    engine.processSyntheticPcmChunk(silentChunk, durationMs: 200, mode: .micAndSystem)
    engine.processSyntheticPcmChunk(voiceChunk, durationMs: 200, mode: .micAndSystem)
    engine.processSyntheticPcmChunk(voiceChunk, durationMs: 200, mode: .micAndSystem)
    check(engine.currentStreamId != nil, "engine mirrors active streamId immediately after speech onset")
    // 400ms hangover (2 chunks) + 600ms idle close (3 chunks) = 5 silent chunks
    for _ in 0..<5 {
        engine.processSyntheticPcmChunk(silentChunk, durationMs: 200, mode: .micAndSystem)
    }
    engine.flushDelegateEvents()

    let ev1 = del.events
    check(ev1.count >= 4, "vad_silence_idle stream emits open + chunks + close (got \(ev1.count))")
    check(ev1.first?.hasPrefix("open:mac:builtin:") == true, "first event is stream_start (got \(ev1.first ?? "nil"))")
    check(ev1.last?.hasSuffix(":vad_silence_idle") == true && ev1.last?.hasPrefix("close:") == true, "last event is stream_stop(vad_silence_idle) (got \(ev1.last ?? "nil"))")
    // Verify strict sequential seq ordering for every chunk between open and close
    var expectedSeq = 1
    var orderOk = true
    for item in ev1.dropFirst().dropLast() {
        if !item.hasPrefix("chunk:") || !item.hasSuffix(":\(expectedSeq)") {
            orderOk = false
            break
        }
        expectedSeq += 1
    }
    check(orderOk && expectedSeq >= 4, "pcm_chunk events strictly ordered between stream_start and stream_stop")
    check(del.closeObservedStreamIds.count == 1 && del.closeObservedStreamIds[0] == nil, "macAudioDidCloseStream observes currentStreamId == nil without deadlock")
    check(del.closeObservedPackets.count == 1 && del.closeObservedPackets[0] == engine.packetsSent && engine.packetsSent >= 3, "macAudioDidCloseStream reads mirrored packetsSent without deadlock")
    check(del.closeObservedStates.count == 1 && del.closeObservedStates[0] == "standby", "simulated emitState inside macAudioDidCloseStream resolves non-streaming state cleanly")

    // 5b. setCaptureMode(.off) close path + reentrant stopCapture inside delegate callback
    del.resetEvents()
    del.invokeStopOnClose = true
    engine.processSyntheticPcmChunk(voiceChunk, durationMs: 200, mode: .systemOnly)
    engine.processSyntheticPcmChunk(voiceChunk, durationMs: 200, mode: .systemOnly)
    let openSid2 = engine.currentStreamId
    check(openSid2?.hasPrefix("mac:system:") == true, "second stream opens with system_only prefix")

    let sem = DispatchSemaphore(value: 0)
    var modeRes: MacCaptureStartResult?
    Task {
        modeRes = await engine.setCaptureMode(.off, reason: "test_mode_switch_off")
        sem.signal()
    }
    let waitRes = sem.wait(timeout: .now() + 5.0)
    check(waitRes == .success, "setCaptureMode(.off) completes promptly without queue reentrancy deadlock")
    engine.flushDelegateEvents()

    let ev2 = del.events
    check(modeRes?.ok == true && modeRes?.captureMode == .off && modeRes?.capturing == false, "setCaptureMode(.off) returns clean off result")
    check(ev2.first == "open:\(openSid2 ?? "")", "second stream starts with open:\(openSid2 ?? "")")
    check(ev2.last == "close:\(openSid2 ?? ""):test_mode_switch_off", "second stream ends with close reason test_mode_switch_off (got \(ev2.last ?? "nil"))")
    check(del.closeObservedStreamIds.count == 1 && del.closeObservedStreamIds[0] == nil, "setCaptureMode close delegate reads currentStreamId == nil without deadlock")
    check(engine.currentStreamId == nil && engine.vadActive == false, "engine mirrored snapshot cleared after setCaptureMode(.off)")
} catch {
    check(false, "reentrant close regression test threw: \(error)")
}

// 6. Adaptive Meeting Continuity VAD Gate & Wall-Clock capturedAtMs Preservation
do {
    let silentChunk = Data(count: 6400) // 200ms
    let voiceSamples = (0..<3200).map { i -> Float in Float(sin(Double(i) * 0.15) * 0.25) }
    let voiceChunk = MacAudioMixer.encodeS16LE(voiceSamples)

    // 6a. Default gate raises idleCloseMs to 120s for ongoing meetings while closing single brief noise at 30s
    let defaultGate = MacAudioVadGate()
    check(defaultGate.idleCloseMs == 120_000, "default idleCloseMs is 120s for online meeting continuity (got \(defaultGate.idleCloseMs))")
    check(defaultGate.shortBurstIdleCloseMs == 30_000, "default shortBurstIdleCloseMs is 30s (got \(defaultGate.shortBurstIdleCloseMs))")

    // 6b. Multi-burst online meeting survives 45s silence pause without fragmenting into a new stream,
    //     while preserving exact per-chunk capturedAtMs across pre-roll and post-silence speech resumption
    let gate = MacAudioVadGate(
        minRmsThreshold: 0.02,
        preRollChunks: 2,
        hangoverMs: 400,
        idleCloseMs: 60_000,
        shortBurstIdleCloseMs: 10_000,
        meetingSpeechThresholdMs: 4_000
    )
    var tMs: Int64 = 1_796_870_000_000

    // Pre-roll + first speech burst (600ms speech)
    _ = gate.process(pcm: silentChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    _ = gate.process(pcm: silentChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    let firstStart = gate.process(pcm: voiceChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    if case .speechStart(let chunks, _) = firstStart {
        check(chunks.count == 3, "first onset emits 2 pre-roll + 1 voice chunk")
        check(chunks[0].capturedAtMs == 1_796_870_000_000 && chunks[2].capturedAtMs == 1_796_870_000_400, "pre-roll chunks preserve original hardware capturedAtMs")
    } else {
        check(false, "expected .speechStart on first utterance")
    }
    _ = gate.process(pcm: voiceChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    // 2s pause -> second speech burst promotes stream to meeting continuity (speechBurstCount >= 2 -> 60s idle window)
    for _ in 0..<10 {
        _ = gate.process(pcm: silentChunk, durationMs: 200, capturedAtMs: tMs)
        tMs += 200
    }
    _ = gate.process(pcm: voiceChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    check(gate.effectiveIdleCloseMs() == 60_000, "multi-burst conversation promotes idleCloseMs to full 60s window")

    // 45s quiet pause (225 * 200ms): must suppress silence AND keep stream open (zero fragmentation!)
    var closedDuringPause = false
    for _ in 0..<225 {
        if case .suppressedSilence(_, let shouldClose) = gate.process(pcm: silentChunk, durationMs: 200, capturedAtMs: tMs) {
            if shouldClose { closedDuringPause = true }
        }
        tMs += 200
    }
    check(!closedDuringPause && gate.isStreamOpen, "45s meeting pause does not fragment active stream")

    // Remote speaker resumes after 45s pause: capturedAtMs reflects true wall clock after the 45s gap
    let resumeWall = tMs
    let resumed = gate.process(pcm: voiceChunk, durationMs: 200, capturedAtMs: resumeWall)
    if case .speechStart(let chunks, _) = resumed {
        check(chunks.last?.capturedAtMs == resumeWall, "resumed speech carries true post-silence capturedAtMs")
    } else {
        check(false, "expected .speechStart when speech resumes after pause")
    }

    // 6c. Single tiny isolated burst (<4s) closes promptly at shortBurstIdleCloseMs (10s)
    gate.reset()
    _ = gate.process(pcm: voiceChunk, durationMs: 200, capturedAtMs: tMs); tMs += 200
    var closedShort = false
    // 400ms hangover (2 chunks) + 10_000ms idle (50 chunks) = 52 chunks
    for _ in 0..<55 {
        if case .suppressedSilence(_, let shouldClose) = gate.process(pcm: silentChunk, durationMs: 200, capturedAtMs: tMs) {
            if shouldClose { closedShort = true; break }
        }
        tMs += 200
    }
    check(closedShort && !gate.isStreamOpen, "tiny isolated burst closes promptly at shortBurstIdleCloseMs")
}

// 7. System Audio Music/Media Process Filter & Protocol Decoding
do {
    let defaults = MacSystemAudioProcessFilter.defaultExcludedBundleIds
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.apple.Music", appName: "Music", enabled: true, blacklist: defaults),
        "default filter excludes Apple Music"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.spotify.client", appName: "Spotify", enabled: true, blacklist: defaults),
        "default filter excludes Spotify"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.spotify.client.helper", appName: "Spotify Helper", enabled: true, blacklist: defaults),
        "default filter excludes Spotify helper subprocess"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.netease.163music", appName: "NeteaseMusic", enabled: true, blacklist: defaults),
        "default filter excludes NeteaseMusic"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.tencent.QQMusicMac", appName: "QQMusic", enabled: true, blacklist: defaults),
        "default filter excludes QQMusic"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.kugou.KugouMusic", appName: "KuGou", enabled: true, blacklist: defaults),
        "default filter excludes KuGou"
    )
    check(
        !MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.google.Chrome", appName: "Google Chrome", enabled: true, blacklist: defaults),
        "default filter preserves browser audio (Chrome)"
    )
    check(
        !MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.apple.Safari", appName: "Safari", enabled: true, blacklist: defaults),
        "default filter preserves browser audio (Safari)"
    )
    check(
        !MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.electron.lark", appName: "Feishu", enabled: true, blacklist: defaults),
        "default filter preserves meeting app (Feishu/Lark)"
    )
    check(
        !MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "us.zoom.xos", appName: "zoom.us", enabled: true, blacklist: defaults),
        "default filter preserves meeting app (Zoom)"
    )
    check(
        !MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: "com.apple.Music", appName: "Music", enabled: false, blacklist: defaults),
        "disabling filter allows Apple Music"
    )
    check(
        MacSystemAudioProcessFilter.shouldExcludeProcess(bundleId: nil, appName: "MyCustomPlayer", enabled: true, blacklist: ["MyCustomPlayer"]),
        "custom process name blacklist matches appName"
    )
    let cmd = MacAudioProtocol.decodeCommand(from: #"{"v":1,"kind":"set_system_audio_filter","requestId":"f-1","excludeMusicApps":true,"excludedBundleIds":["com.apple.Music","com.spotify.client"]}"#)
    check(cmd?.kind == "set_system_audio_filter" && cmd?.excludeMusicApps == true && cmd?.excludedBundleIds?.count == 2, "set_system_audio_filter command decodes cleanly")
}

print("[mac-audio-swift-tests] passed=\(passed) failed=\(failed)")
if failed > 0 {
    exit(1)
}
