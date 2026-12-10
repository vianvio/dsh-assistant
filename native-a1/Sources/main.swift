import Foundation
import CoreBluetooth

private let collectorVersion = "0.6.0"

private let stdoutLock = NSLock()

func logErr(_ msg: String) {
    FileHandle.standardError.write(Data(("[a1-collector] " + msg + "\n").utf8))
}

func emitEvent(_ kind: String, _ fields: [String: Any] = [:]) {
    guard let line = A1HostProtocol.encodeEvent(kind, fields: fields) else { return }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func argValue(_ args: [String], _ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func hasFlag(_ args: [String], _ flag: String) -> Bool {
    args.contains(flag)
}

func isoNow() -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date())
}

func isoFromEpoch(_ epoch: UInt32) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.string(from: Date(timeIntervalSince1970: TimeInterval(epoch)))
}

func sanitizeToken(_ raw: String) -> String {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
    let mapped = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    let s = String(mapped)
    return s.isEmpty ? "default" : s
}

func authString(_ auth: CBManagerAuthorization) -> String {
    switch auth {
    case .allowedAlways: return "allowed"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not_determined"
    @unknown default: return "unknown"
    }
}

// MARK: - Headless Protocol Self-Check Mode

func runHeadlessMode() -> Never {
    var knownFids = Set<UInt32>()
    emitEvent("ready", [
        "version": collectorVersion,
        "headless": true,
        "bluetoothAuth": "headless",
        "supportedCommands": [
            "hello", "ping", "status", "set_known_fids",
            "list_offline", "sync_offline", "cancel_sync",
            "record_start", "record_stop", "shutdown",
        ],
    ])
    while let line = readLine(strippingNewline: true) {
        guard let cmd = A1HostProtocol.decodeCommand(from: line) else {
            emitEvent("error", ["code": "invalid_command", "message": "无法解析宿主指令"])
            continue
        }
        switch cmd.kind {
        case "hello":
            knownFids.formUnion(cmd.knownFids)
            emitEvent("state", ["state": "idle", "detail": "headless-ready", "headless": true])
        case "set_known_fids":
            knownFids.formUnion(cmd.knownFids)
            emitEvent("known_fids_ack", ["requestId": cmd.requestId ?? "", "count": knownFids.count, "headless": true])
        case "ping":
            emitEvent("pong", ["requestId": cmd.requestId ?? "", "headless": true])
        case "status":
            emitEvent("device_status", [
                "requestId": cmd.requestId ?? "",
                "connected": false,
                "headless": true,
                "state": "idle",
            ])
        case "list_offline":
            knownFids.formUnion(cmd.knownFids)
            emitEvent("offline_inventory", [
                "requestId": cmd.requestId ?? "",
                "ok": true,
                "totalListed": 0,
                "pendingCount": 0,
                "pendingFids": [Int](),
                "pendingDurationSec": 0,
                "skippedKnown": knownFids.count,
                "skippedWindow": 0,
                "headless": true,
            ])
        case "sync_offline":
            knownFids.formUnion(cmd.knownFids)
            emitEvent("offline_sync_result", [
                "requestId": cmd.requestId ?? "",
                "ok": true,
                "listed": 0,
                "downloaded": 0,
                "skipped": knownFids.count,
                "skippedWindow": 0,
                "headless": true,
            ])
        case "cancel_sync":
            emitEvent("cancel_sync_result", [
                "requestId": cmd.requestId ?? "",
                "ok": true,
                "cancelled": false,
                "headless": true,
            ])
        case "record_start":
            emitEvent("record_opt_result", [
                "requestId": cmd.requestId ?? "",
                "action": "start",
                "ok": true,
                "accepted": true,
                "code": 200,
                "unsupported": false,
                "headless": true,
            ])
        case "record_stop":
            emitEvent("record_opt_result", [
                "requestId": cmd.requestId ?? "",
                "action": "stop",
                "ok": true,
                "accepted": true,
                "code": 200,
                "unsupported": false,
                "headless": true,
            ])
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

// MARK: - Live Stream Controller

final class ManagedA1StreamController: A1LiveEventDelegate {
    struct ActiveStream {
        let fid: UInt32
        let streamId: String
        let startedAt: String
        let oggURL: URL
        let oggWriter: StreamingOggWriter?
        let batcher: A1PcmBatcher
        var firstSeq: UInt32?
        var packetCount: Int = 0
        var lastSeq: UInt32?
        var gapCount: Int = 0
        var lastPacketAt: Date = Date()
        var emittedFirstChunk: Bool = false
    }

    let deviceId: String
    let serialNumber: String
    let outDir: URL
    let chunkMs: Int
    var onStreamStopped: ((UInt32, String, Int) -> Void)?
    var onConnectionChanged: ((Bool, String) -> Void)?

    private let lock = NSLock()
    private var decoder: A1OpusDecoder?
    private var streams: [UInt32: ActiveStream] = [:]
    private var isShuttingDown = false
    private var watchdogTimer: DispatchSourceTimer?

    init(deviceId: String, serialNumber: String, outDir: URL, chunkMs: Int = 200) {
        self.deviceId = deviceId
        self.serialNumber = serialNumber
        self.outDir = outDir
        self.chunkMs = max(80, min(1000, chunkMs))
        self.decoder = try? A1OpusDecoder(outputSampleRate: 16000)
        if decoder == nil {
            logErr("AudioToolbox Opus decoder unavailable; Ogg archive still active")
        }
        startWatchdog()
    }

    deinit {
        watchdogTimer?.cancel()
    }

    private func startWatchdog() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + 1.5, repeating: 1.5)
        timer.setEventHandler { [weak self] in
            self?.checkStreamInactivity()
        }
        timer.resume()
        watchdogTimer = timer
    }

    private func checkStreamInactivity() {
        lock.lock()
        let now = Date()
        let staleFids = streams.values
            .filter { now.timeIntervalSince($0.lastPacketAt) >= 4.0 }
            .map { $0.fid }
        lock.unlock()

        for fid in staleFids {
            finalizeStream(fid: fid, reason: "idle_timeout")
        }
    }

    func a1DidChangeConnectionState(_ connected: Bool, detail: String) {
        onConnectionChanged?(connected, detail)
        emitEvent("state", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "state": connected ? "connected" : "scanning",
            "connected": connected,
            "detail": detail,
        ])
        if !connected {
            finalizeAllStreams(reason: "disconnect")
        }
    }

    func a1DidReceiveRecordEvent(frame: A1Frame, json: [String: Any]?) {
        let action = (json?["action"] as? String) ?? "unknown"
        emitEvent("record_event", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "action": action,
        ])
        if action.lowercased().contains("stop") {
            finalizeAllStreams(reason: "record_stop")
        }
    }

    func a1DidReceiveStreamHeader(_ header: A1StreamHeader) {
        lock.lock()
        let started = openStreamLocked(header: header)
        lock.unlock()
        if let s = started {
            emitStreamStart(s, frameBytes: header.frameBytes)
        }
    }

    func a1DidReceiveStreamPacket(_ packet: A1StreamPacket, header: A1StreamHeader) {
        var startedStream: ActiveStream?
        var chunksToEmit: [(streamId: String, chunk: A1PcmBatcher.FlushedChunk, isFirst: Bool, firstSeq: UInt32)] = []
        var currentGapCount = 0
        var currentPacketCount = 0

        lock.lock()
        if isShuttingDown {
            lock.unlock()
            return
        }
        if streams[packet.fid] == nil {
            startedStream = openStreamLocked(header: header, initialFirstSeq: packet.firstSequence)
        }
        guard var st = streams[packet.fid] else {
            lock.unlock()
            return
        }

        if st.firstSeq == nil {
            st.firstSeq = packet.firstSequence
        }
        if let prev = st.lastSeq {
            let delta = Int(packet.endSequence) - Int(prev)
            if delta != packet.records.count {
                st.gapCount += 1
            }
        }
        st.lastSeq = packet.endSequence
        st.lastPacketAt = Date()

        for opusPkt in packet.opusPackets {
            try? st.oggWriter?.appendOpusPacket(opusPkt)
            st.packetCount += 1
            if let dec = decoder, let pcm = try? dec.decode(opusPacket: opusPkt), !pcm.isEmpty {
                for flushed in st.batcher.append(fid: packet.fid, pcm: pcm) {
                    let isFirst = !st.emittedFirstChunk
                    if isFirst { st.emittedFirstChunk = true }
                    chunksToEmit.append((st.streamId, flushed, isFirst, st.firstSeq ?? packet.firstSequence))
                }
            }
        }

        currentGapCount = st.gapCount
        currentPacketCount = st.packetCount
        streams[packet.fid] = st
        lock.unlock()

        if let s = startedStream {
            emitStreamStart(s, frameBytes: header.frameBytes)
        }
        for item in chunksToEmit {
            var payload: [String: Any] = [
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "fid": item.chunk.fid,
                "streamId": item.streamId,
                "seq": item.chunk.seq,
                "startMs": item.chunk.startMs,
                "durationMs": item.chunk.durationMs,
                "packetCount": currentPacketCount,
                "gapCount": currentGapCount,
                "pcmBase64": item.chunk.pcm.base64EncodedString(),
            ]
            if item.isFirst {
                payload["firstFrame"] = true
                payload["firstSequence"] = item.firstSeq
            }
            emitEvent("pcm_chunk", payload)
        }
    }

    func a1DidReceiveUnhandledFrame(_ frame: A1Frame) {
        logErr(String(format: "unhandled frame cmd=0x%04X type=0x%02X len=%d", frame.command, frame.frameType, frame.payload.count))
    }

    private func openStreamLocked(header: A1StreamHeader, initialFirstSeq: UInt32? = nil) -> ActiveStream? {
        if streams[header.fid] != nil { return nil }
        let snTag = sanitizeToken(serialNumber.isEmpty ? deviceId : serialNumber)
        let streamId = "a1:\(snTag):\(header.fid)"
        let oggURL = outDir.appendingPathComponent("a1_\(snTag)_\(header.fid).ogg")
        let oggWriter = try? StreamingOggWriter(
            url: oggURL,
            sampleRate: UInt32(header.sampleRate),
            serial: header.fid,
            vendor: "dsh-assistant-a1"
        )
        decoder?.reset()
        let startedAt = header.fid > 1_600_000_000 ? isoFromEpoch(header.fid) : isoNow()
        var st = ActiveStream(
            fid: header.fid,
            streamId: streamId,
            startedAt: startedAt,
            oggURL: oggURL,
            oggWriter: oggWriter,
            batcher: A1PcmBatcher(sampleRate: 16000, chunkMs: chunkMs)
        )
        st.firstSeq = initialFirstSeq
        streams[header.fid] = st
        return st
    }

    private func emitStreamStart(_ st: ActiveStream, frameBytes: Int) {
        emitEvent("state", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "state": "streaming",
            "connected": true,
            "streaming": true,
            "fid": st.fid,
            "streamId": st.streamId,
            "detail": "",
        ])
        var payload: [String: Any] = [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "fid": st.fid,
            "streamId": st.streamId,
            "sampleRate": 16000,
            "channels": 1,
            "encoding": "pcm_s16le",
            "frameBytes": frameBytes,
            "oggPath": st.oggURL.path,
            "startedAt": st.startedAt,
        ]
        if let fs = st.firstSeq {
            payload["firstSequence"] = fs
        }
        emitEvent("stream_start", payload)
    }

    func finalizeStream(fid: UInt32, reason: String) {
        lock.lock()
        guard let st = streams.removeValue(forKey: fid) else {
            lock.unlock()
            return
        }
        let trailing = st.batcher.flush(fid: fid)
        try? st.oggWriter?.finalize()
        lock.unlock()

        if let tail = trailing {
            emitEvent("pcm_chunk", [
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "fid": tail.fid,
                "streamId": st.streamId,
                "seq": tail.seq,
                "startMs": tail.startMs,
                "durationMs": tail.durationMs,
                "pcmBase64": tail.pcm.base64EncodedString(),
            ])
        }

        let fileSize = (try? FileManager.default.attributesOfItem(atPath: st.oggURL.path)[.size] as? NSNumber)?.intValue ?? 0
        let durationMs = st.packetCount * 20
        emitEvent("stream_stop", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "fid": fid,
            "streamId": st.streamId,
            "oggPath": st.oggURL.path,
            "archiveBytes": fileSize,
            "durationMs": durationMs,
            "packetCount": st.packetCount,
            "gapCount": st.gapCount,
            "endedAt": isoNow(),
            "reason": reason,
        ])
        emitEvent("state", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "state": reason == "disconnect" ? "scanning" : "connected",
            "connected": reason != "disconnect",
            "streaming": false,
            "detail": "",
        ])
        onStreamStopped?(fid, reason, st.gapCount)
    }

    func finalizeAllStreams(reason: String, shuttingDown: Bool = false) {
        lock.lock()
        if shuttingDown { isShuttingDown = true }
        let fids = Array(streams.keys)
        lock.unlock()
        for fid in fids {
            finalizeStream(fid: fid, reason: reason)
        }
    }

    var isStreaming: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !streams.isEmpty
    }

    var activeFids: Set<UInt32> {
        lock.lock()
        defer { lock.unlock() }
        return Set(streams.keys)
    }
}

// MARK: - Daemon Coordinator

final class DaemonRunner {
    let config: A1DeviceConfig
    let deviceId: String
    let outDir: URL
    let syncOfflineOnConnect: Bool
    let arbiterManaged: Bool
    let chunkMs: Int
    let client: A1DeviceClient
    let controller: ManagedA1StreamController

    private let stateLock = NSLock()
    private var isConnected = false
    private var isSyncingOffline = false
    private var activeDownloadingFid: UInt32?
    private var helloReceived = false
    private var pendingKnownFids = Set<UInt32>()
    private var defaultLookbackDays: Int = 7
    private var allowOffsetResume: Bool = true
    private var deviceName = "DingTalk A1"
    private var lastTelemetry: [String: Any] = [:]
    private var shuttingDown = false

    private func withStateLock<T>(_ body: () -> T) -> T {
        stateLock.lock()
        defer { stateLock.unlock() }
        return body()
    }

    init(
        config: A1DeviceConfig,
        deviceId: String,
        outDir: URL,
        syncOfflineOnConnect: Bool,
        arbiterManaged: Bool,
        chunkMs: Int,
        defaultLookbackDays: Int = 7
    ) {
        self.config = config
        self.deviceId = deviceId
        self.outDir = outDir
        self.syncOfflineOnConnect = syncOfflineOnConnect
        self.arbiterManaged = arbiterManaged
        self.chunkMs = chunkMs
        self.defaultLookbackDays = max(0, defaultLookbackDays)
        self.client = A1DeviceClient()
        let sn = config.serialNumber ?? deviceId
        self.controller = ManagedA1StreamController(deviceId: deviceId, serialNumber: sn, outDir: outDir, chunkMs: chunkMs)
        self.client.logHandler = { logErr($0) }
        self.client.liveDelegate = self.controller
        self.controller.onConnectionChanged = { [weak self] connected, _ in
            guard let self else { return }
            if !connected {
                self.withStateLock {
                    self.isConnected = false
                }
            }
        }
        self.controller.onStreamStopped = { [weak self] fid, reason, gapCount in
            guard let self else { return }
            guard reason != "disconnect" && reason != "shutdown" else { return }
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard let self, self.currentConnected(), !self.controller.isStreaming else { return }
                logErr("post-stream_stop check for fid=\(fid) reason=\(reason) gaps=\(gapCount)")
                await self.emitOfflineInventory(requestId: nil, extraKnownFids: [], lookbackDays: nil, fullSync: false, triggerReason: "post_stream_stop")
                if !self.arbiterManaged && self.syncOfflineOnConnect {
                    await self.performOfflineSync(requestId: nil, knownFids: [], lookbackDays: nil, fullSync: false, maxFiles: nil)
                }
            }
        }
    }

    var serialNumber: String { config.serialNumber ?? "" }

    func shutdown(reason: String) -> Never {
        let already = withStateLock { () -> Bool in
            if shuttingDown { return true }
            shuttingDown = true
            return false
        }
        if already { exit(0) }

        client.cancelActiveTransfer(reason: "shutdown")
        controller.finalizeAllStreams(reason: "shutdown", shuttingDown: true)
        client.disconnect()
        emitEvent("goodbye", ["deviceId": deviceId, "reason": reason])
        exit(0)
    }

    func startStdinListener() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard let self else { break }
                guard let cmd = A1HostProtocol.decodeCommand(from: line) else {
                    emitEvent("error", ["deviceId": self.deviceId, "code": "invalid_command", "message": "无法解析宿主指令"])
                    continue
                }
                self.handleCommand(cmd)
            }
            self?.shutdown(reason: "stdin_eof")
        }
    }

    private func handleCommand(_ cmd: A1HostProtocol.IncomingCommand) {
        switch cmd.kind {
        case "hello":
            let (conn, name, tel) = withStateLock { () -> (Bool, String, [String: Any]) in
                helloReceived = true
                pendingKnownFids.formUnion(cmd.knownFids)
                if let lb = cmd.lookbackDays, lb >= 0 { defaultLookbackDays = lb }
                return (isConnected, deviceName, lastTelemetry)
            }
            var payload: [String: Any] = [
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "deviceName": name,
                "connected": conn,
                "streaming": controller.isStreaming,
                "knownFidsCount": withStateLock { pendingKnownFids.count },
                "bluetoothAuth": authString(CBManager.authorization),
            ]
            for (k, v) in tel { payload[k] = v }
            emitEvent("device_status", payload)

        case "set_known_fids":
            let count = withStateLock { () -> Int in
                pendingKnownFids.formUnion(cmd.knownFids)
                if let lb = cmd.lookbackDays, lb >= 0 { defaultLookbackDays = lb }
                return pendingKnownFids.count
            }
            emitEvent("known_fids_ack", [
                "requestId": cmd.requestId ?? "",
                "deviceId": deviceId,
                "count": count,
            ])

        case "ping":
            emitEvent("pong", [
                "requestId": cmd.requestId ?? "",
                "deviceId": deviceId,
                "connected": currentConnected(),
                "streaming": controller.isStreaming,
                "syncing": withStateLock { isSyncingOffline },
            ])

        case "status":
            Task { [weak self] in
                await self?.queryAndEmitStatus(requestId: cmd.requestId)
            }

        case "list_offline":
            withStateLock {
                pendingKnownFids.formUnion(cmd.knownFids)
            }
            Task { [weak self] in
                await self?.emitOfflineInventory(
                    requestId: cmd.requestId,
                    extraKnownFids: cmd.knownFids,
                    lookbackDays: cmd.lookbackDays,
                    fullSync: cmd.fullSync ?? false,
                    triggerReason: cmd.reason ?? "host_request"
                )
            }

        case "sync_offline":
            withStateLock {
                pendingKnownFids.formUnion(cmd.knownFids)
            }
            Task { [weak self] in
                await self?.performOfflineSync(
                    requestId: cmd.requestId,
                    knownFids: cmd.knownFids,
                    lookbackDays: cmd.lookbackDays,
                    fullSync: cmd.fullSync ?? false,
                    maxFiles: cmd.maxFiles
                )
            }

        case "cancel_sync":
            Task { [weak self] in
                await self?.performCancelSync(requestId: cmd.requestId, reason: cmd.reason)
            }

        case "record_start":
            Task { [weak self] in
                await self?.performRecordOpt(requestId: cmd.requestId, action: "start")
            }

        case "record_stop":
            Task { [weak self] in
                await self?.performRecordOpt(requestId: cmd.requestId, action: "stop")
            }

        case "shutdown":
            shutdown(reason: cmd.reason ?? "shutdown")

        default:
            emitEvent("error", ["deviceId": deviceId, "code": "unknown_command", "message": "未知指令: \(cmd.kind)"])
        }
    }

    private func currentConnected() -> Bool {
        withStateLock { isConnected }
    }

    private func scanDiskFidsAndParts(snTag: String) -> (existingOgg: Set<UInt32>, partBytes: [UInt32: Int]) {
        var oggSet = Set<UInt32>()
        var partMap: [UInt32: Int] = [:]
        let prefix = "a1_\(snTag)_"
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: outDir.path) else {
            return (oggSet, partMap)
        }
        for name in names where name.hasPrefix(prefix) {
            let tail = String(name.dropFirst(prefix.count))
            if tail.hasSuffix(".ogg") {
                let fidStr = String(tail.dropLast(4))
                if let f = UInt32(fidStr) { oggSet.insert(f) }
            } else if tail.hasSuffix(".dtyj.part") {
                let fidStr = String(tail.dropLast(10))
                if let f = UInt32(fidStr) {
                    partMap[f] = A1PartFileStore.existingPartBytes(outDir: outDir, snTag: snTag, fid: f)
                }
            }
        }
        return (oggSet, partMap)
    }

    private func queryAndEmitStatus(requestId: String?) async {
        let conn = currentConnected()
        if conn && !controller.isStreaming {
            if let statusRaw = try? await client.syncStatus(did: config.did, timeout: 10) {
                let tel = A1HostProtocol.extractDeviceTelemetry(from: statusRaw)
                withStateLock {
                    lastTelemetry.merge(tel) { _, new in new }
                }
            }
        }
        let (name, tel) = withStateLock { (deviceName, lastTelemetry) }
        var payload: [String: Any] = [
            "requestId": requestId ?? "",
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "deviceName": name,
            "connected": conn,
            "streaming": controller.isStreaming,
            "bluetoothAuth": authString(CBManager.authorization),
        ]
        for (k, v) in tel { payload[k] = v }
        emitEvent("device_status", payload)
    }

    private func performRecordOpt(requestId: String?, action: String) async {
        guard currentConnected() else {
            emitEvent("record_opt_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "action": action,
                "ok": false,
                "accepted": false,
                "unsupported": false,
                "detail": "设备当前未连接蓝牙",
            ])
            return
        }
        let res = await client.sendRecordOpt(did: config.did, action: action, timeout: 8)
        var payload: [String: Any] = [
            "requestId": requestId ?? "",
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "action": action,
            "ok": res.ok,
            "accepted": res.accepted,
            "alreadyInState": res.alreadyInState,
            "unsupported": res.unsupported,
            "detail": res.detail,
        ]
        if let c = res.code { payload["code"] = c }
        emitEvent("record_opt_result", payload)
    }

    private func performCancelSync(requestId: String?, reason: String?) async {
        let (conn, syncing, fid) = withStateLock { (isConnected, isSyncingOffline, activeDownloadingFid) }
        if !syncing {
            emitEvent("cancel_sync_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": true,
                "cancelled": false,
                "detail": "当前没有进行中的离线同步",
            ])
            return
        }
        client.cancelActiveTransfer(reason: reason ?? "host_cancel_sync")
        var sent = false
        if conn {
            sent = await client.cancelFileSync(did: config.did, fid: fid, timeout: 5)
        }
        emitEvent("cancel_sync_result", [
            "requestId": requestId ?? "",
            "deviceId": deviceId,
            "ok": true,
            "cancelled": true,
            "deviceAcked": sent,
            "fid": fid ?? 0,
        ])
    }

    private func emitOfflineInventory(
        requestId: String?,
        extraKnownFids: Set<UInt32>,
        lookbackDays: Int?,
        fullSync: Bool,
        triggerReason: String
    ) async {
        guard currentConnected() else {
            emitEvent("offline_inventory", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": false,
                "totalListed": 0,
                "pendingCount": 0,
                "pendingFids": [Int](),
                "pendingDurationSec": 0,
                "error": "设备当前未连接蓝牙",
                "triggerReason": triggerReason,
            ])
            return
        }
        do {
            let entries = try await client.getFileList(did: config.did, timeout: 15)
            let snTag = sanitizeToken(serialNumber.isEmpty ? deviceId : serialNumber)
            let (diskOggs, partBytes) = scanDiskFidsAndParts(snTag: snTag)
            let (allKnown, effectiveLookback) = withStateLock {
                (pendingKnownFids.union(extraKnownFids), lookbackDays ?? defaultLookbackDays)
            }
            let activeFid = controller.activeFids.first
            let plan = A1OfflineSyncPlanner.plan(
                entries: entries,
                knownFids: allKnown,
                existingDiskFids: diskOggs,
                partBytesByFid: partBytes,
                lookbackDays: effectiveLookback,
                fullSync: fullSync,
                excludeActiveFid: activeFid
            )
            emitEvent("offline_inventory", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "ok": true,
                "totalListed": plan.totalListed,
                "pendingCount": plan.toDownload.count + plan.existingOnDisk.count,
                "downloadPendingCount": plan.toDownload.count,
                "existingOnDiskCount": plan.existingOnDisk.count,
                "pendingFids": plan.toDownload.map { Int($0.fid) },
                "pendingDurationSec": plan.pendingDurationSeconds,
                "skippedKnown": plan.skippedKnownCount,
                "skippedWindow": plan.skippedWindowCount,
                "streaming": controller.isStreaming,
                "activeStreamingFid": activeFid.map { Int($0) } ?? 0,
                "triggerReason": triggerReason,
            ])
        } catch {
            let msg = error.localizedDescription
            let isConflict = msg.contains("code 409") || msg.contains("409")
            emitEvent("offline_inventory", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "ok": false,
                "totalListed": 0,
                "pendingCount": 0,
                "pendingFids": [Int](),
                "pendingDurationSec": 0,
                "conflict": isConflict,
                "streaming": controller.isStreaming,
                "error": msg,
                "triggerReason": triggerReason,
            ])
        }
    }

    private func performOfflineSync(
        requestId: String?,
        knownFids: Set<UInt32>,
        lookbackDays: Int?,
        fullSync: Bool,
        maxFiles: Int?
    ) async {
        let startCheck: (connected: Bool, busy: Bool, allKnown: Set<UInt32>, effectiveLookback: Int, resumeOk: Bool) = withStateLock {
            if !isConnected { return (false, false, [], defaultLookbackDays, allowOffsetResume) }
            if isSyncingOffline { return (true, true, [], defaultLookbackDays, allowOffsetResume) }
            isSyncingOffline = true
            return (true, false, pendingKnownFids.union(knownFids), lookbackDays ?? defaultLookbackDays, allowOffsetResume)
        }
        if !startCheck.connected {
            emitEvent("offline_sync_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": false,
                "listed": 0,
                "downloaded": 0,
                "skipped": 0,
                "skippedWindow": 0,
                "error": "设备当前未连接蓝牙",
            ])
            return
        }
        if startCheck.busy {
            emitEvent("offline_sync_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": true,
                "listed": 0,
                "downloaded": 0,
                "skipped": 0,
                "skippedWindow": 0,
                "busy": true,
            ])
            return
        }

        defer {
            withStateLock {
                isSyncingOffline = false
                activeDownloadingFid = nil
            }
        }

        if controller.isStreaming {
            emitEvent("offline_sync_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": true,
                "listed": 0,
                "downloaded": 0,
                "skipped": 0,
                "skippedWindow": 0,
                "deferred": "streaming_active",
            ])
            return
        }

        emitEvent("state", [
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "state": "syncing",
            "connected": true,
            "detail": "正在检查 A1 设备离线录音列表",
        ])

        do {
            let entries = try await client.getFileList(did: config.did, timeout: 15)
            try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
            let snTag = sanitizeToken(serialNumber.isEmpty ? deviceId : serialNumber)
            let (diskOggs, partBytes) = scanDiskFidsAndParts(snTag: snTag)

            let plan = A1OfflineSyncPlanner.plan(
                entries: entries,
                knownFids: startCheck.allKnown,
                existingDiskFids: diskOggs,
                partBytesByFid: partBytes,
                lookbackDays: startCheck.effectiveLookback,
                fullSync: fullSync,
                maxFiles: maxFiles
            )

            var downloaded = 0
            var skipped = plan.skippedKnownCount
            var cancelled = false
            var deferredReason: String? = nil
            var offsetResumeCapable = startCheck.resumeOk

            // First emit any already-on-disk .ogg files not yet registered in host DB
            for entry in plan.existingOnDisk {
                let oggURL = outDir.appendingPathComponent("a1_\(snTag)_\(entry.fid).ogg")
                skipped += 1
                let existingSize = (try? FileManager.default.attributesOfItem(atPath: oggURL.path)[.size] as? NSNumber)?.intValue ?? 0
                withStateLock { _ = pendingKnownFids.insert(entry.fid) }
                emitEvent("offline_file", [
                    "deviceId": deviceId,
                    "serialNumber": serialNumber,
                    "fid": entry.fid,
                    "oggPath": oggURL.path,
                    "archiveBytes": existingSize,
                    "durationMs": Int(entry.durationSeconds) * 1000,
                    "occurredAt": entry.fid > 1_600_000_000 ? isoFromEpoch(entry.fid) : isoNow(),
                    "alreadyOnDisk": true,
                ])
            }

            let totalToDownload = plan.toDownload.count
            for (idx, entry) in plan.toDownload.enumerated() {
                if controller.isStreaming {
                    deferredReason = "streaming_started"
                    break
                }
                let fileNumber = idx + 1
                let oggURL = outDir.appendingPathComponent("a1_\(snTag)_\(entry.fid).ogg")
                let partStore = A1PartFileStore(outDir: outDir, snTag: snTag, fid: entry.fid)
                withStateLock { activeDownloadingFid = entry.fid }

                logErr("pulling offline [\(fileNumber)/\(totalToDownload)] fid=\(entry.fid) (\(entry.durationSeconds)s, partBytes=\(partStore.bytesWritten))")

                var lastEmitAt = Date.distantPast
                var lastEmitPercent = -1

                let devIdSnapshot = self.deviceId
                let snSnapshot = self.serialNumber
                let emitProgress = { (bytesReceived: Int, totalBytes: Int?, resumedFrom: Int, force: Bool) in
                    let pct: Int = {
                        guard let tot = totalBytes, tot > 0 else { return 0 }
                        return min(100, max(0, Int((Double(bytesReceived) / Double(tot)) * 100.0)))
                    }()
                    let nowDate = Date()
                    if !force && pct == lastEmitPercent && nowDate.timeIntervalSince(lastEmitAt) < 0.35 {
                        return
                    }
                    if !force && abs(pct - lastEmitPercent) < 2 && nowDate.timeIntervalSince(lastEmitAt) < 0.25 {
                        return
                    }
                    lastEmitAt = nowDate
                    lastEmitPercent = pct
                    let overallPct = totalToDownload > 0
                        ? min(100, Int(((Double(idx) + Double(pct) / 100.0) / Double(totalToDownload)) * 100.0))
                        : pct
                    let detail = "正在同步离线录音 \(fileNumber)/\(totalToDownload)（\(pct)%）"
                    emitEvent("offline_sync_progress", [
                        "requestId": requestId ?? "",
                        "deviceId": devIdSnapshot,
                        "serialNumber": snSnapshot,
                        "fid": entry.fid,
                        "fileIndex": fileNumber,
                        "totalFiles": totalToDownload,
                        "bytesReceived": bytesReceived,
                        "totalBytes": totalBytes ?? 0,
                        "percent": pct,
                        "overallPercent": overallPct,
                        "resumedFromBytes": resumedFrom,
                        "detail": detail,
                    ])
                }

                emitProgress(partStore.bytesWritten, partStore.expectedSize, partStore.bytesWritten, true)

                do {
                    let dl = try await client.downloadRecordingToPartFile(
                        did: config.did,
                        fid: entry.fid,
                        partStore: partStore,
                        allowOffsetResume: offsetResumeCapable,
                        transferTimeout: 90,
                        onProgress: { received, total, resumedFrom in
                            emitProgress(received, total, resumedFrom, false)
                        }
                    )
                    if !dl.offsetResumeSupported {
                        offsetResumeCapable = false
                        withStateLock { allowOffsetResume = false }
                    }

                    let raw = try partStore.readCompletedData()
                    let (ogg, parsed) = try A1OggMuxer.convertDTYJToOgg(raw, serial: entry.fid)
                    try ogg.write(to: oggURL, options: .atomic)
                    partStore.cleanup()

                    downloaded += 1
                    withStateLock { _ = pendingKnownFids.insert(entry.fid) }
                    emitProgress(dl.bytesWritten, dl.expectedSize ?? dl.bytesWritten, dl.resumedFromBytes, true)

                    emitEvent("offline_file", [
                        "deviceId": deviceId,
                        "serialNumber": serialNumber,
                        "fid": entry.fid,
                        "oggPath": oggURL.path,
                        "archiveBytes": ogg.count,
                        "durationMs": Int(round(parsed.durationSeconds * 1000)),
                        "occurredAt": entry.fid > 1_600_000_000 ? isoFromEpoch(entry.fid) : isoNow(),
                        "alreadyOnDisk": false,
                        "resumedFromBytes": dl.resumedFromBytes,
                    ])
                } catch A1ProtocolError.transferCancelled(let why) {
                    // Keep .part on disk for seamless resume next time!
                    partStore.close()
                    logErr("offline sync cancelled mid-file fid=\(entry.fid) (\(partStore.bytesWritten)B preserved in .part): \(why)")
                    cancelled = true
                    break
                } catch A1ProtocolError.nonOKStatus(let code, _) where code == 409 {
                    partStore.close()
                    logErr("offline sync got 409 conflict on fid=\(entry.fid) (recording active); deferring cleanly")
                    deferredReason = "recording_conflict"
                    break
                }
            }

            let remaining = max(0, totalToDownload - downloaded)
            emitEvent("state", [
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "state": controller.isStreaming ? "streaming" : "connected",
                "connected": true,
                "detail": "",
            ])
            var resultPayload: [String: Any] = [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": !cancelled,
                "listed": plan.totalListed,
                "downloaded": downloaded,
                "skipped": skipped,
                "skippedWindow": plan.skippedWindowCount,
                "remaining": remaining,
                "cancelled": cancelled,
                "offsetResumeSupported": offsetResumeCapable,
            ]
            if let def = deferredReason { resultPayload["deferred"] = def }
            emitEvent("offline_sync_result", resultPayload)
        } catch {
            let connNow = currentConnected()
            emitEvent("state", [
                "deviceId": deviceId,
                "serialNumber": serialNumber,
                "state": connNow ? (controller.isStreaming ? "streaming" : "connected") : "scanning",
                "connected": connNow,
                "detail": "",
            ])
            emitEvent("offline_sync_result", [
                "requestId": requestId ?? "",
                "deviceId": deviceId,
                "ok": false,
                "listed": 0,
                "downloaded": 0,
                "skipped": 0,
                "skippedWindow": 0,
                "error": error.localizedDescription,
            ])
        }
    }

    func runLoop() async {
        emitEvent("ready", [
            "version": collectorVersion,
            "headless": false,
            "deviceId": deviceId,
            "serialNumber": serialNumber,
            "bluetoothAuth": authString(CBManager.authorization),
            "arbiterManaged": arbiterManaged,
            "supportedCommands": [
                "hello", "ping", "status", "set_known_fids",
                "list_offline", "sync_offline", "cancel_sync",
                "record_start", "record_stop", "shutdown",
            ],
        ])

        // Briefly wait up to 400ms for host `hello` (with knownFids) before first connect
        for _ in 0..<8 {
            if withStateLock({ helloReceived }) { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }

        var backoffSec: UInt64 = 2
        var discovery = A1DiscoveryStrategy(configuredUUID: config.peripheralUUID.flatMap(UUID.init(uuidString:)))
        while true {
            let plan = discovery.nextAttempt()
            do {
                let scanDetail = discovery.consecutiveMissCount >= 2
                    ? "等待附近钉钉 A1 听记卡上线（长期未发现，请确认手机钉钉未占用蓝牙连接）"
                    : "等待附近钉钉 A1 听记卡靠近自动连接"
                emitEvent("state", [
                    "deviceId": deviceId,
                    "serialNumber": serialNumber,
                    "state": "scanning",
                    "connected": false,
                    "bluetoothAuth": authString(CBManager.authorization),
                    "detail": scanDetail,
                ])

                let dev: A1DiscoveredDevice
                if plan.useDualPathReconnect {
                    let (foundDev, _) = try await client.findAndConnectDualPath(
                        preferredUUID: plan.preferredUUID,
                        serialNumber: config.serialNumber,
                        windowSeconds: 20,
                        gattTimeout: 15
                    )
                    dev = foundDev
                } else {
                    let foundDev = try await client.findA1(
                        preferredUUID: plan.preferredUUID,
                        serialNumber: config.serialNumber,
                        timeout: 15,
                        allowCachedRetrieve: plan.allowCachedRetrieve
                    )
                    emitEvent("state", [
                        "deviceId": deviceId,
                        "serialNumber": serialNumber,
                        "state": "connecting",
                        "connected": false,
                        "deviceName": foundDev.name,
                        "detail": "正在连接 \(foundDev.name)",
                    ])
                    _ = try await client.connect(deviceID: foundDev.id, timeout: plan.connectTimeout)
                    dev = foundDev
                }

                let authResp = try await client.authenticate(config: config, timeout: 15)

                discovery.recordConnected(deviceID: dev.id)
                let authTel = A1HostProtocol.extractDeviceTelemetry(from: authResp)
                withStateLock {
                    isConnected = true
                    deviceName = dev.name
                    lastTelemetry.merge(authTel) { _, new in new }
                }
                backoffSec = 2

                emitEvent("state", [
                    "deviceId": deviceId,
                    "serialNumber": serialNumber,
                    "state": controller.isStreaming ? "streaming" : "connected",
                    "connected": true,
                    "streaming": controller.isStreaming,
                    "deviceName": dev.name,
                    "detail": "已连接并认证成功",
                ])

                await queryAndEmitStatus(requestId: nil)
                await emitOfflineInventory(requestId: nil, extraKnownFids: [], lookbackDays: nil, fullSync: false, triggerReason: "on_connect")

                if !arbiterManaged && syncOfflineOnConnect {
                    await performOfflineSync(requestId: nil, knownFids: [], lookbackDays: nil, fullSync: false, maxFiles: nil)
                }

                // Keep alive and periodically poll battery/status while idle
                while true {
                    try await Task.sleep(nanoseconds: 30_000_000_000)
                    if !currentConnected() {
                        throw A1BLEError.disconnected("link dropped")
                    }
                    if !controller.isStreaming && !withStateLock({ isSyncingOffline }) {
                        let statusRaw = try await client.syncStatus(did: config.did, timeout: 10)
                        let tel = A1HostProtocol.extractDeviceTelemetry(from: statusRaw)
                        let (merged, name) = withStateLock { () -> ([String: Any], String) in
                            lastTelemetry.merge(tel) { _, new in new }
                            return (lastTelemetry, deviceName)
                        }
                        var payload: [String: Any] = [
                            "deviceId": deviceId,
                            "serialNumber": serialNumber,
                            "deviceName": name,
                            "connected": true,
                            "streaming": false,
                            "bluetoothAuth": authString(CBManager.authorization),
                        ]
                        for (k, v) in merged { payload[k] = v }
                        emitEvent("device_status", payload)
                    }
                }
            } catch {
                let errMsg = error.localizedDescription
                withStateLock { isConnected = false }
                controller.finalizeAllStreams(reason: "disconnect")
                client.disconnect()

                let action = discovery.recordFailure(
                    errorMessage: errMsg,
                    wasCachedDirectAttempt: plan.allowCachedRetrieve,
                    currentBackoff: backoffSec
                )

                emitEvent("state", [
                    "deviceId": deviceId,
                    "serialNumber": serialNumber,
                    "state": action.mappedState,
                    "connected": false,
                    "streaming": false,
                    "bluetoothAuth": authString(CBManager.authorization),
                    "suggestPhoneCheck": action.suggestPhoneCheck,
                    "detail": action.detail,
                ])

                try? await Task.sleep(nanoseconds: action.retryDelaySeconds * 1_000_000_000)
                backoffSec = action.resetBackoff ? 2 : min(15, backoffSec * 2)
            }
        }
    }
}

// MARK: - Entry Point

let cliArgs = Array(CommandLine.arguments.dropFirst())

if hasFlag(cliArgs, "--headless") {
    runHeadlessMode()
}

let configURL = argValue(cliArgs, "--config").map { URL(fileURLWithPath: NSString(string: $0).expandingTildeInPath) }
    ?? A1DeviceConfig.defaultConfigURL()
let outDirURL = URL(fileURLWithPath: NSString(string: argValue(cliArgs, "--out-dir") ?? "./recordings").expandingTildeInPath)
let deviceIdArg = argValue(cliArgs, "--device-id") ?? "a1-default"
let syncOfflineFlag = !hasFlag(cliArgs, "--no-sync-offline")
let arbiterManagedFlag = hasFlag(cliArgs, "--arbiter-managed")
let chunkMsArg = argValue(cliArgs, "--chunk-ms").flatMap(Int.init) ?? 200
let lookbackDaysArg = argValue(cliArgs, "--lookback-days").flatMap(Int.init) ?? 7

if hasFlag(cliArgs, "--probe-status") {
    Task {
        do {
            let cfg = try A1DeviceConfig.load(from: configURL)
            let client = A1DeviceClient()
            client.logHandler = { logErr($0) }
            let preferredUUID = cfg.peripheralUUID.flatMap(UUID.init(uuidString:))
            let (dev, _) = try await client.findAndConnectDualPath(
                preferredUUID: preferredUUID,
                serialNumber: cfg.serialNumber,
                windowSeconds: 15,
                gattTimeout: 12
            )
            let auth = try await client.authenticate(config: cfg, timeout: 12)
            let status = try await client.syncStatus(did: cfg.did, timeout: 10)
            let entries = (try? await client.getFileList(did: cfg.did, timeout: 12)) ?? []
            var tel = A1HostProtocol.extractDeviceTelemetry(from: auth)
            tel.merge(A1HostProtocol.extractDeviceTelemetry(from: status)) { _, new in new }
            emitEvent("probe_result", [
                "ok": true,
                "deviceName": dev.name,
                "serialNumber": cfg.serialNumber ?? "",
                "rssi": dev.rssi,
                "fileCount": entries.count,
                "telemetry": tel,
            ])
            client.disconnect()
            exit(0)
        } catch {
            emitEvent("probe_result", [
                "ok": false,
                "error": error.localizedDescription,
                "bluetoothAuth": authString(CBManager.authorization),
            ])
            exit(1)
        }
    }
    dispatchMain()
}

do {
    let cfg = try A1DeviceConfig.load(from: configURL)
    let runner = DaemonRunner(
        config: cfg,
        deviceId: deviceIdArg,
        outDir: outDirURL,
        syncOfflineOnConnect: syncOfflineFlag,
        arbiterManaged: arbiterManagedFlag,
        chunkMs: chunkMsArg,
        defaultLookbackDays: lookbackDaysArg
    )

    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    sigInt.setEventHandler { runner.shutdown(reason: "sigint") }
    sigTerm.setEventHandler { runner.shutdown(reason: "sigterm") }
    sigInt.resume()
    sigTerm.resume()

    runner.startStdinListener()
    Task {
        await runner.runLoop()
    }
    dispatchMain()
} catch {
    emitEvent("error", [
        "deviceId": deviceIdArg,
        "code": "config_load_failed",
        "message": "无法读取 A1 配置文件: \(error.localizedDescription)",
    ])
    exit(1)
}
