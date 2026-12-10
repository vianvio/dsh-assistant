import Foundation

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

// 1. Frame encode & fragmented ATT reassembly
do {
    let f1 = try A1Frame.makeJSON(command: .getRandom, sequence: 0x10, body: ["corp_id": "123", "did": "abc"])
    let f2 = try A1Frame.makeJSON(command: .syncDevStatus, sequence: 0x11, body: ["did": "abc"])
    var wire = Data([0xFF, 0x00])
    wire.append(f1)
    wire.append(f2)

    let reassembler = A1FrameReassembler()
    var out: [A1Frame] = []
    var i = 0
    while i < wire.count {
        let end = min(i + 7, wire.count)
        out.append(contentsOf: reassembler.append(wire.subdata(in: i..<end)))
        i = end
    }
    check(out.count == 2, "reassembler recovers 2 frames across 7-byte ATT fragments")
    check(out[0].command == A1Command.getRandom.rawValue, "frame[0] command matches getRandom")
    check(out[0].sequence == 0x10, "frame[0] sequence preserved")
    check(out[0].jsonObject()?["did"] as? String == "abc", "frame[0] JSON payload preserved")
    check(out[1].command == A1Command.syncDevStatus.rawValue, "frame[1] command matches syncDevStatus")
} catch {
    check(false, "frame reassembly threw: \(error)")
}

// 2. AES-128-CBC deterministic auth token (synthetic vector only)
do {
    let secret = "0123456789abcdefExtraIgnoredChars"
    let challenge = "12345678901234567890123456789012"
    let token = try A1Crypto.makeAuthToken(deviceSecret: secret, challenge: challenge)
    let tokenShort = try A1Crypto.makeAuthToken(deviceSecret: "0123456789abcdef", challenge: challenge)
    check(token.count == 64, "auth token is 64 lowercase hex chars")
    check(token == tokenShort, "auth token uses first 16 ASCII bytes of secret")
} catch {
    check(false, "crypto test threw: \(error)")
}

// 3. Multi-frame 0x0117 real-time audio packet parsing
do {
    var payload = Data(count: 28)
    let fid: UInt32 = 1_700_000_000
    payload[4] = UInt8((fid >> 24) & 0xFF)
    payload[5] = UInt8((fid >> 16) & 0xFF)
    payload[6] = UInt8((fid >> 8) & 0xFF)
    payload[7] = UInt8(fid & 0xFF)
    payload[19] = 10
    payload[23] = 252 // 3 * 84 bytes

    for k in 0..<3 {
        var rec = Data([0x00, 0x00, 0x00, 0x00])
        rec.append(Data(repeating: UInt8(0x4B + k), count: 80))
        payload.append(rec)
    }

    let pkt = try A1Parsers.parseStreamPacket(payload, frameBytes: 84)
    check(pkt.fid == fid, "0x0117 fid parsed")
    check(pkt.endSequence == 10, "0x0117 endSequence parsed")
    check(pkt.firstSequence == 8, "0x0117 firstSequence computed")
    check(pkt.opusPackets.count == 3 && pkt.opusPackets[0].count == 80, "0x0117 stripped 4-byte prefix per frame")
} catch {
    check(false, "0x0117 parsing threw: \(error)")
}

// 4. DTYJ -> Ogg muxing + AudioToolbox Opus decoding + StreamingOggWriter
do {
    let recordSize = 84
    let frameCount = 2
    var dataChunk = Data("data".utf8)
    var dataSize = UInt32(recordSize * frameCount).littleEndian
    withUnsafeBytes(of: &dataSize) { dataChunk.append(contentsOf: $0) }
    dataChunk.append(Data(count: 8))
    for _ in 0..<frameCount {
        dataChunk.append(contentsOf: [0x00, 0x00, 0x00, 0x00])
        var pkt = Data([0x48, 0x00, 0x00])
        pkt.append(Data(count: 77))
        dataChunk.append(pkt)
    }

    var fmtChunk = Data("fmt ".utf8)
    fmtChunk.append(Data(count: 8))
    var sr = UInt32(16000).littleEndian
    withUnsafeBytes(of: &sr) { fmtChunk.append(contentsOf: $0) }
    fmtChunk.append(Data(count: 8))
    var recSz = UInt16(recordSize).littleEndian
    withUnsafeBytes(of: &recSz) { fmtChunk.append(contentsOf: $0) }

    var body = Data("DTYJ".utf8)
    body.append(Data(count: 4))
    body.append(Data("v1.7".utf8))
    body.append(fmtChunk)
    body.append(dataChunk)

    var container = Data("BABA".utf8)
    var declared = UInt32(body.count).littleEndian
    withUnsafeBytes(of: &declared) { container.append(contentsOf: $0) }
    container.append(body)

    let (ogg, parsed) = try A1OggMuxer.convertDTYJToOgg(container)
    check(parsed.opusPackets.count == 2 && parsed.sampleRate == 16000, "DTYJ parsed 2 frames @ 16kHz")
    check(ogg.prefix(4) == Data("OggS".utf8), "converted Ogg starts with OggS magic")

    let decoder = try A1OpusDecoder(outputSampleRate: 16000)
    let silenceOpus = Data([0xF8, 0xFF, 0xFE])
    var totalPCM = 0
    for _ in 0..<10 {
        let pcm = try decoder.decode(opusPacket: silenceOpus)
        totalPCM += pcm.count
    }
    check(totalPCM >= 5500, "AudioToolbox decoded 10 continuous 20ms Opus frames to 16kHz PCM (\(totalPCM)B)")

    let tmpOgg = FileManager.default.temporaryDirectory.appendingPathComponent("a1-test-\(UUID().uuidString).ogg")
    defer { try? FileManager.default.removeItem(at: tmpOgg) }
    let writer = try StreamingOggWriter(url: tmpOgg, sampleRate: 16000, serial: 42)
    try writer.appendOpusPacket(silenceOpus)
    try writer.appendOpusPacket(silenceOpus)
    try writer.finalize()
    let written = try Data(contentsOf: tmpOgg)
    check(written.prefix(4) == Data("OggS".utf8) && writer.packetCount == 2, "StreamingOggWriter writes valid Ogg file")
} catch {
    check(false, "DTYJ/Ogg/AudioToolbox test threw: \(error)")
}

// 5. Host NDJSON protocol codec, secret redaction, telemetry extraction & PCM batching
do {
    let cmd = A1HostProtocol.decodeCommand(from: #"{"v":1,"kind":"sync_offline","requestId":"r1","knownFids":[1700000001,"1700000002"]}"#)
    check(cmd?.kind == "sync_offline", "decodeCommand parses kind")
    check(cmd?.requestId == "r1", "decodeCommand parses requestId")
    check(cmd?.knownFids.contains(1_700_000_001) == true && cmd?.knownFids.contains(1_700_000_002) == true, "decodeCommand parses knownFids")

    let encoded = A1HostProtocol.encodeEvent("device_status", fields: [
        "deviceName": "DingTalk A1",
        "device_secret": "TOP_SECRET_MUST_NOT_LEAK",
        "nested": ["deviceSecret": "NESTED_SECRET", "battery": 88],
    ]) ?? ""
    check(!encoded.contains("TOP_SECRET_MUST_NOT_LEAK"), "encodeEvent strips top-level device_secret")
    check(!encoded.contains("NESTED_SECRET"), "encodeEvent strips nested deviceSecret")
    check(encoded.contains("\"battery\":88"), "encodeEvent keeps non-secret fields")

    let tel = A1HostProtocol.extractDeviceTelemetry(from: ["data": ["battery_level": 76, "charging": 1, "fw_ver": "V1.6.88"]])
    check(tel["batteryPercent"] as? Int == 76, "telemetry extracts batteryPercent")
    check(tel["charging"] as? Bool == true, "telemetry extracts charging")
    check(tel["firmwareVersion"] as? String == "V1.6.88", "telemetry extracts firmwareVersion")

    let batcher = A1PcmBatcher(sampleRate: 16000, chunkMs: 200)
    // 10 frames of 20ms @ 16kHz s16le (640B each) -> 1 flushed 200ms chunk (6400B)
    var emitted: [A1PcmBatcher.FlushedChunk] = []
    for _ in 0..<12 {
        emitted.append(contentsOf: batcher.append(fid: 99, pcm: Data(repeating: 1, count: 640)))
    }
    check(emitted.count == 1 && emitted[0].pcm.count == 6400 && emitted[0].startMs == 0 && emitted[0].durationMs == 200, "A1PcmBatcher emits 200ms chunk accurately")
    let tail = batcher.flush(fid: 99)
    check(tail != nil && tail!.pcm.count == 1280 && tail!.startMs == 200 && tail!.durationMs == 40, "A1PcmBatcher flushes trailing 40ms cleanly")
}

// 6. BLE Discovery & Graceful Standby Fallback Strategy
do {
    let origUUID = UUID()
    let rotatedUUID = UUID()
    var strategy = A1DiscoveryStrategy(configuredUUID: origUUID)

    let first = strategy.nextAttempt()
    check(first.preferredUUID == origUUID && first.allowCachedRetrieve == true && first.connectTimeout == 8, "first attempt tries cached UUID with short timeout")

    let timeoutAction = strategy.recordFailure(
        errorMessage: "BLE connect failed: connection timeout",
        wasCachedDirectAttempt: first.allowCachedRetrieve,
        currentBackoff: 3
    )
    check(timeoutAction.mappedState == "scanning", "cached UUID connect timeout stays gracefully in scanning (not degraded)")
    check(timeoutAction.retryDelaySeconds == 1 && timeoutAction.resetBackoff == true, "cached timeout immediately switches to scan fallback")

    let second = strategy.nextAttempt()
    check(second.allowCachedRetrieve == false && second.preferredUUID == origUUID, "second attempt falls back to BLE advertisement scan (p<SN后4位>)")

    let scanTimeoutAction = strategy.recordFailure(
        errorMessage: "Timed out waiting for DingTalk A1 BLE advertisement (service 0xFE3C)",
        wasCachedDirectAttempt: second.allowCachedRetrieve,
        currentBackoff: 3
    )
    check(scanTimeoutAction.mappedState == "scanning", "scan timeout keeps graceful scanning state")

    let busyAction = strategy.recordFailure(
        errorMessage: "BLE connect failed: connection timeout",
        wasCachedDirectAttempt: false,
        currentBackoff: 6
    )
    check(busyAction.mappedState == "scanning", "phone-occupied connect timeout stays in scanning (not degraded)")

    strategy.recordConnected(deviceID: rotatedUUID)
    let afterConnect = strategy.nextAttempt()
    check(afterConnect.preferredUUID == rotatedUUID && afterConnect.allowCachedRetrieve == true, "recordConnected remembers rotated BLE UUID")

    let discAction = strategy.recordFailure(
        errorMessage: "BLE disconnected: normal disconnect",
        wasCachedDirectAttempt: false,
        currentBackoff: 3
    )
    check(discAction.mappedState == "scanning" && strategy.nextAttempt().allowCachedRetrieve == false, "disconnect gracefully falls back to BLE scan")

    let authAction = strategy.recordFailure(
        errorMessage: "A1 rejected auth (code=401): invalid token",
        wasCachedDirectAttempt: false,
        currentBackoff: 3
    )
    check(authAction.mappedState == "degraded", "genuine auth rejection maps to degraded")

    let unauthAction = strategy.recordFailure(
        errorMessage: "Bluetooth unavailable: unauthorized",
        wasCachedDirectAttempt: false,
        currentBackoff: 3
    )
    check(unauthAction.mappedState == "unauthorized", "TCC unauthorized maps to unauthorized")

    let powerOffAction = strategy.recordFailure(
        errorMessage: "Bluetooth unavailable: Bluetooth is powered off",
        wasCachedDirectAttempt: false,
        currentBackoff: 3
    )
    check(powerOffAction.mappedState == "powered_off", "Bluetooth poweredOff maps to powered_off")
}

// 7. Dual-Path Reconnect Phone Hint + Offline Sync Planner + .part Resume Store
do {
    let knownUUID = UUID()
    var strat = A1DiscoveryStrategy(configuredUUID: knownUUID)
    check(strat.nextAttempt().useDualPathReconnect == true, "known UUID enables dual-path persistent reconnect")

    let miss1 = strat.recordFailure(errorMessage: "Timed out waiting for DingTalk A1 BLE advertisement", wasCachedDirectAttempt: false, currentBackoff: 2)
    check(miss1.suggestPhoneCheck == false, "single scan miss does not prematurely show phone-occupied hint")

    let miss2 = strat.recordFailure(errorMessage: "Timed out waiting for DingTalk A1 BLE advertisement", wasCachedDirectAttempt: false, currentBackoff: 2)
    check(miss2.suggestPhoneCheck == true && miss2.detail.contains("手机钉钉"), "consecutive scan misses surface phone DingTalk occupancy hint")
    check(strat.nextAttempt().useDualPathReconnect == true, "dual-path persistent reconnect stays active even after scan misses")

    // Command decoding for new commands
    let syncCmd = A1HostProtocol.decodeCommand(from: #"{"v":1,"kind":"sync_offline","requestId":"s1","knownFids":[1700000001,"1700000002"],"lookbackDays":7,"fullSync":false,"maxFiles":5}"#)
    check(syncCmd?.knownFids == Set<UInt32>([1700000001, 1700000002]) && syncCmd?.lookbackDays == 7 && syncCmd?.fullSync == false && syncCmd?.maxFiles == 5, "decodeCommand parses knownFids + lookbackDays + fullSync + maxFiles")

    let nowEpoch: UInt32 = 1_760_000_000
    let entries = [
        A1RecordingEntry(fid: nowEpoch - 30 * 86400, flag: 0, durationSeconds: 600), // 30 days old (outside 7d window)
        A1RecordingEntry(fid: nowEpoch - 3600, flag: 0, durationSeconds: 1800),      // recent long (30m)
        A1RecordingEntry(fid: nowEpoch - 1200, flag: 0, durationSeconds: 120),       // recent short (2m)
        A1RecordingEntry(fid: nowEpoch - 600, flag: 0, durationSeconds: 60),         // already known in DB
        A1RecordingEntry(fid: nowEpoch - 300, flag: 0, durationSeconds: 90),         // already on disk
    ]
    let incPlan = A1OfflineSyncPlanner.plan(
        entries: entries,
        knownFids: [nowEpoch - 600],
        existingDiskFids: [nowEpoch - 300],
        nowEpoch: nowEpoch,
        lookbackDays: 7,
        fullSync: false
    )
    check(incPlan.skippedKnownCount == 1, "planner skips DB-known fid")
    check(incPlan.existingOnDisk.count == 1, "planner separates existing disk .ogg")
    check(incPlan.skippedWindowCount == 1, "incremental planner skips 30-day-old file outside 7d window")
    check(incPlan.toDownload.count == 2 && incPlan.toDownload[0].durationSeconds == 120 && incPlan.toDownload[1].durationSeconds == 1800, "planner sorts short files first so long files never block short ones")

    let fullPlan = A1OfflineSyncPlanner.plan(
        entries: entries,
        knownFids: [nowEpoch - 600],
        existingDiskFids: [nowEpoch - 300],
        nowEpoch: nowEpoch,
        lookbackDays: 7,
        fullSync: true
    )
    check(fullPlan.skippedWindowCount == 0 && fullPlan.toDownload.count == 3, "fullSync=true includes older recordings beyond 7d window")

    // .part file store incremental persistence + resume + firmware offset-ignored detection
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("a1-part-test-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let partFid: UInt32 = 1_760_001_234
    let store1 = A1PartFileStore(outDir: tmpDir, snTag: "SN1234", fid: partFid)
    try store1.openForWriting(truncate: true)
    store1.setExpectedSize(16)
    try store1.appendBlock(A1FileBlock(fid: partFid, blockNumber: 0, data: Data("BABA1234".utf8)))
    store1.close()

    // Reopen as second instance (simulating disconnect & resume!)
    let store2 = A1PartFileStore(outDir: tmpDir, snTag: "SN1234", fid: partFid)
    check(store2.bytesWritten == 8 && store2.expectedSize == 16, "A1PartFileStore restores bytesWritten & expectedSize across reconnects")
    check(
        A1PartFileStore.didFirmwareIgnoreOffset(firstBlock: A1FileBlock(fid: partFid, blockNumber: 0, data: Data("BABAxxxx".utf8)), requestedOffset: 8) == true,
        "detects when firmware ignores non-zero offset and restarts from BABA block 0"
    )
    check(
        A1PartFileStore.didFirmwareIgnoreOffset(firstBlock: A1FileBlock(fid: partFid, blockNumber: 1, data: Data("DTYJ5678".utf8)), requestedOffset: 8) == false,
        "accepts genuine resumed block continuation"
    )
    try store2.openForWriting(truncate: false)
    try store2.appendBlock(A1FileBlock(fid: partFid, blockNumber: 1, data: Data("DTYJ5678".utf8)))
    let completed = try store2.readCompletedData()
    check(String(data: completed, encoding: .utf8) == "BABA1234DTYJ5678", "resumed .part file reassembles exact payload")
    store2.cleanup()
    check(!FileManager.default.fileExists(atPath: store2.partURL.path), "cleanup removes .part file after atomic .ogg write")
} catch {
    check(false, "A1 sync planner / part store test threw: \(error)")
}

print("[a1-swift-tests] passed=\(passed) failed=\(failed)")
if failed > 0 {
    exit(1)
}
