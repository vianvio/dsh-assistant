import Foundation

/// Host <-> Native A1 Collector NDJSON protocol (v1).
/// Strictly read-only hardware boundary; deviceSecret is NEVER emitted in any outbound event or log.
public enum A1HostProtocol {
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
        public let knownFids: Set<UInt32>
        public let reason: String?
        public let lookbackDays: Int?
        public let fullSync: Bool?
        public let maxFiles: Int?

        public init(
            kind: String,
            requestId: String? = nil,
            knownFids: Set<UInt32> = [],
            reason: String? = nil,
            lookbackDays: Int? = nil,
            fullSync: Bool? = nil,
            maxFiles: Int? = nil
        ) {
            self.kind = kind
            self.requestId = requestId
            self.knownFids = knownFids
            self.reason = reason
            self.lookbackDays = lookbackDays
            self.fullSync = fullSync
            self.maxFiles = maxFiles
        }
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
        let lookbackDays = (obj["lookbackDays"] as? NSNumber)?.intValue
            ?? (obj["syncLookbackDays"] as? NSNumber)?.intValue
        let fullSync = obj["fullSync"] as? Bool
        let maxFiles = (obj["maxFiles"] as? NSNumber)?.intValue

        var fids = Set<UInt32>()
        if let rawFids = obj["knownFids"] as? [Any] {
            for item in rawFids {
                if let n = item as? NSNumber {
                    fids.insert(n.uint32Value)
                } else if let s = item as? String, let u = UInt32(s) {
                    fids.insert(u)
                }
            }
        }
        return IncomingCommand(
            kind: kind,
            requestId: requestId,
            knownFids: fids,
            reason: reason,
            lookbackDays: lookbackDays,
            fullSync: fullSync,
            maxFiles: maxFiles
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

    /// Recursively strips secret-bearing keys so credentials can never leak over IPC.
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
        if let d = value as? [String: Any] {
            return sanitize(dictionary: d)
        }
        if let arr = value as? [Any] {
            return arr.map { sanitizeValue($0) }
        }
        if value is String || value is NSNumber || value is Bool || value is NSNull {
            return value
        }
        return String(describing: value)
    }

    /// Extracts normalized battery/charging/firmware telemetry from 0x0132 syncDevStatus or auth payloads.
    public static func extractDeviceTelemetry(from raw: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        if let battery = findInt(in: raw, keys: ["battery", "bat", "power", "battery_level", "batteryLevel", "elec"]) {
            out["batteryPercent"] = max(0, min(100, battery))
        }
        if let charging = findBool(in: raw, keys: ["charging", "is_charging", "isCharging", "charge_state", "chargeState"]) {
            out["charging"] = charging
        }
        if let fw = findString(in: raw, keys: ["fw_ver", "fwVersion", "firmware", "ver", "version", "rom_ver"]) {
            out["firmwareVersion"] = fw
        }
        if let recState = findInt(in: raw, keys: ["record_state", "recordState", "recording", "rec_status"]) {
            out["recordingActive"] = recState != 0
        }
        return out
    }

    private static func findInt(in value: Any, keys: [String]) -> Int? {
        if let dict = value as? [String: Any] {
            for k in keys {
                if let n = dict[k] as? NSNumber { return n.intValue }
                if let s = dict[k] as? String, let v = Int(s) { return v }
            }
            for child in dict.values {
                if let found = findInt(in: child, keys: keys) { return found }
            }
        }
        return nil
    }

    private static func findBool(in value: Any, keys: [String]) -> Bool? {
        if let dict = value as? [String: Any] {
            for k in keys {
                if let b = dict[k] as? Bool { return b }
                if let n = dict[k] as? NSNumber { return n.intValue != 0 }
                if let s = dict[k] as? String {
                    let low = s.lowercased()
                    if low == "true" || low == "1" || low == "charging" { return true }
                    if low == "false" || low == "0" || low == "idle" { return false }
                }
            }
            for child in dict.values {
                if let found = findBool(in: child, keys: keys) { return found }
            }
        }
        return nil
    }

    private static func findString(in value: Any, keys: [String]) -> String? {
        if let dict = value as? [String: Any] {
            for k in keys {
                if let s = dict[k] as? String, !s.isEmpty { return s }
            }
            for child in dict.values {
                if let found = findString(in: child, keys: keys) { return found }
            }
        }
        return nil
    }
}

/// Accumulates 20ms decoded PCM frames (16kHz s16le mono = 640 bytes/20ms) into ~200ms IPC chunks
/// to reduce stdout JSONL serialization rate by 10x while maintaining low latency.
public final class A1PcmBatcher {
    public struct FlushedChunk: Sendable {
        public let fid: UInt32
        public let startMs: Int
        public let durationMs: Int
        public let seq: Int
        public let pcm: Data
    }

    public let sampleRate: Int
    public let targetBytes: Int
    private var buffer = Data()
    private var totalEmittedSamples: Int = 0
    private var chunkSeq: Int = 0

    public init(sampleRate: Int = 16000, chunkMs: Int = 200) {
        self.sampleRate = max(8000, sampleRate)
        let bytesPerMs = (self.sampleRate * 2) / 1000
        self.targetBytes = max(bytesPerMs * 40, bytesPerMs * max(40, chunkMs))
    }

    public func append(fid: UInt32, pcm: Data) -> [FlushedChunk] {
        guard !pcm.isEmpty else { return [] }
        buffer.append(pcm)
        var out: [FlushedChunk] = []
        while buffer.count >= targetBytes {
            let slice = Data(buffer.prefix(targetBytes))
            buffer.removeFirst(targetBytes)
            out.append(makeChunk(fid: fid, data: slice))
        }
        return out
    }

    public func flush(fid: UInt32) -> FlushedChunk? {
        guard !buffer.isEmpty else { return nil }
        let slice = buffer
        buffer.removeAll(keepingCapacity: true)
        return makeChunk(fid: fid, data: slice)
    }

    public func reset() {
        buffer.removeAll(keepingCapacity: true)
        totalEmittedSamples = 0
        chunkSeq = 0
    }

    private func makeChunk(fid: UInt32, data: Data) -> FlushedChunk {
        let samples = data.count / 2
        let startMs = (totalEmittedSamples * 1000) / sampleRate
        let durationMs = (samples * 1000) / sampleRate
        totalEmittedSamples += samples
        chunkSeq += 1
        return FlushedChunk(fid: fid, startMs: startMs, durationMs: durationMs, seq: chunkSeq, pcm: data)
    }
}

// MARK: - Offline Sync Planner (Known FID Filter + Incremental Lookback Window + Short-File Priority)

public struct A1OfflineSyncPlan: Sendable {
    public let toDownload: [A1RecordingEntry]
    public let existingOnDisk: [A1RecordingEntry]
    public let skippedKnownCount: Int
    public let skippedWindowCount: Int
    public let totalListed: Int

    public var pendingDurationSeconds: Int {
        toDownload.reduce(0) { $0 + Int($1.durationSeconds) }
    }
}

public enum A1OfflineSyncPlanner {
    /// Plans which A1 recordings need downloading:
    /// - Always skips `knownFids` (already in host DB, including DWS cloud deduplicated ones)
    /// - Always skips active streaming fid when `excludeActiveFid` is provided
    /// - Separates files already present as `.ogg` on disk
    /// - In seamless incremental mode (`fullSync == false && lookbackDays > 0`), skips stale multi-week old files
    ///   (still reachable via explicit `fullSync: true`)
    /// - Sorts downloads short-files-first (with partial `.part` files & newest `fid` prioritized) so short recent
    ///   recordings never stall behind a giant old recording.
    public static func plan(
        entries: [A1RecordingEntry],
        knownFids: Set<UInt32>,
        existingDiskFids: Set<UInt32>,
        partBytesByFid: [UInt32: Int] = [:],
        nowEpoch: UInt32 = UInt32(Date().timeIntervalSince1970),
        lookbackDays: Int = 7,
        fullSync: Bool = false,
        excludeActiveFid: UInt32? = nil,
        maxFiles: Int? = nil
    ) -> A1OfflineSyncPlan {
        var toDownload: [A1RecordingEntry] = []
        var existingOnDisk: [A1RecordingEntry] = []
        var skippedKnownCount = 0
        var skippedWindowCount = 0

        let cutoffEpoch: UInt32 = {
            guard !fullSync, lookbackDays > 0 else { return 0 }
            let delta = UInt64(lookbackDays) * 86_400
            return UInt64(nowEpoch) > delta ? UInt32(UInt64(nowEpoch) - delta) : 0
        }()

        for entry in entries {
            if let active = excludeActiveFid, entry.fid == active {
                skippedKnownCount += 1
                continue
            }
            if knownFids.contains(entry.fid) {
                skippedKnownCount += 1
                continue
            }
            if existingDiskFids.contains(entry.fid) {
                existingOnDisk.append(entry)
                continue
            }
            if cutoffEpoch > 0 && entry.fid > 1_600_000_000 && entry.fid < cutoffEpoch {
                skippedWindowCount += 1
                continue
            }
            toDownload.append(entry)
        }

        // Sort: estimate remaining bytes (~4200 B/s for 32kbps Opus DTYJ minus existing .part bytes) ascending,
        // tie-break by newest fid descending so quick recent recordings complete first!
        toDownload.sort { a, b in
            let estA = max(0, Int(a.durationSeconds) * 4200 - (partBytesByFid[a.fid] ?? 0))
            let estB = max(0, Int(b.durationSeconds) * 4200 - (partBytesByFid[b.fid] ?? 0))
            if estA != estB { return estA < estB }
            return a.fid > b.fid
        }

        if let cap = maxFiles, cap > 0, toDownload.count > cap {
            toDownload = Array(toDownload.prefix(cap))
        }

        return A1OfflineSyncPlan(
            toDownload: toDownload,
            existingOnDisk: existingOnDisk,
            skippedKnownCount: skippedKnownCount,
            skippedWindowCount: skippedWindowCount,
            totalListed: entries.count
        )
    }
}

// MARK: - Streaming .part File Store (Incremental Disk Persistence + Resume)

public struct A1PartMeta: Codable, Sendable {
    public let fid: UInt32
    public var expectedSize: Int?
    public var bytesWritten: Int
    public var lastBlockNumber: UInt32?
    public var updatedAt: String
}

public final class A1PartFileStore {
    public let partURL: URL
    public let metaURL: URL
    public let fid: UInt32
    private var handle: FileHandle?
    public private(set) var bytesWritten: Int = 0
    public private(set) var expectedSize: Int?
    public private(set) var lastBlockNumber: UInt32?

    public init(outDir: URL, snTag: String, fid: UInt32) {
        self.fid = fid
        self.partURL = outDir.appendingPathComponent("a1_\(snTag)_\(fid).dtyj.part")
        self.metaURL = outDir.appendingPathComponent("a1_\(snTag)_\(fid).dtyj.part.json")
        loadExistingState()
    }

    deinit {
        close()
    }

    public static func existingPartBytes(outDir: URL, snTag: String, fid: UInt32) -> Int {
        let url = outDir.appendingPathComponent("a1_\(snTag)_\(fid).dtyj.part")
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
        return max(0, size)
    }

    private func loadExistingState() {
        let fm = FileManager.default
        let diskBytes = (try? fm.attributesOfItem(atPath: partURL.path)[.size] as? NSNumber)?.intValue ?? 0
        if diskBytes > 0, let data = try? Data(contentsOf: metaURL),
           let meta = try? JSONDecoder().decode(A1PartMeta.self, from: data),
           meta.fid == fid {
            bytesWritten = min(diskBytes, max(0, meta.bytesWritten))
            expectedSize = meta.expectedSize
            lastBlockNumber = meta.lastBlockNumber
            // Truncate any unacknowledged trailing bytes if disk > meta
            if diskBytes > bytesWritten, let fh = try? FileHandle(forUpdating: partURL) {
                try? fh.truncate(atOffset: UInt64(bytesWritten))
                try? fh.close()
            }
        } else {
            bytesWritten = diskBytes > 0 ? diskBytes : 0
        }
    }

    public func openForWriting(truncate: Bool) throws {
        close()
        let fm = FileManager.default
        try fm.createDirectory(at: partURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if truncate || !fm.fileExists(atPath: partURL.path) {
            fm.createFile(atPath: partURL.path, contents: nil)
            bytesWritten = 0
            lastBlockNumber = nil
        }
        let fh = try FileHandle(forUpdating: partURL)
        if truncate {
            try fh.truncate(atOffset: 0)
            bytesWritten = 0
            lastBlockNumber = nil
        } else {
            try fh.seek(toOffset: UInt64(bytesWritten))
        }
        self.handle = fh
        persistMeta()
    }

    /// Detects if firmware ignored non-zero `offset` in 0x0111 and restarted from byte 0 ("BABA" magic).
    public static func didFirmwareIgnoreOffset(firstBlock: A1FileBlock, requestedOffset: Int) -> Bool {
        guard requestedOffset > 0 else { return false }
        if firstBlock.blockNumber == 0 && firstBlock.data.count >= 4 && firstBlock.data.prefix(4) == Data("BABA".utf8) {
            return true
        }
        return false
    }

    public func setExpectedSize(_ size: Int?) {
        if let s = size, s > 0 {
            expectedSize = s
            persistMeta()
        }
    }

    public func resetToBeginning() throws {
        if handle == nil {
            try openForWriting(truncate: true)
            return
        }
        try handle?.truncate(atOffset: 0)
        try handle?.seek(toOffset: 0)
        bytesWritten = 0
        lastBlockNumber = nil
        persistMeta()
    }

    public func appendBlock(_ block: A1FileBlock) throws {
        if handle == nil {
            try openForWriting(truncate: false)
        }
        guard let fh = handle else { return }
        try fh.seek(toOffset: UInt64(bytesWritten))
        try fh.write(contentsOf: block.data)
        bytesWritten += block.data.count
        lastBlockNumber = block.blockNumber
        persistMeta()
    }

    public func readCompletedData() throws -> Data {
        close()
        return try Data(contentsOf: partURL)
    }

    public func close() {
        if let fh = handle {
            try? fh.synchronize()
            try? fh.close()
            handle = nil
        }
    }

    public func cleanup() {
        close()
        try? FileManager.default.removeItem(at: partURL)
        try? FileManager.default.removeItem(at: metaURL)
        bytesWritten = 0
        lastBlockNumber = nil
    }

    private func persistMeta() {
        let fmt = ISO8601DateFormatter()
        let meta = A1PartMeta(
            fid: fid,
            expectedSize: expectedSize,
            bytesWritten: bytesWritten,
            lastBlockNumber: lastBlockNumber,
            updatedAt: fmt.string(from: Date())
        )
        if let data = try? JSONEncoder().encode(meta) {
            try? data.write(to: metaURL, options: .atomic)
        }
    }
}

/// Stateful BLE discovery & dual-path proximity auto-reconnect strategy for DingTalk A1.
/// - Combines CoreBluetooth persistent pending connect for the known/cached UUID WITH parallel BLE
///   advertisement scanning (`"p" + serialNumber.suffix(4)`) so proximity reconnect happens in <1s
///   even after earlier timeouts or UUID rotations.
/// - Tracks consecutive misses and surfaces a gentle hint to check phone DingTalk Bluetooth occupancy.
/// - Offline / phone-occupied / scan-timeout states stay gracefully in `"scanning"` instead of red `"degraded"`.
public struct A1DiscoveryStrategy: Sendable {
    public struct AttemptPlan: Sendable, Equatable {
        public let preferredUUID: UUID?
        public let allowCachedRetrieve: Bool
        public let useDualPathReconnect: Bool
        public let connectTimeout: TimeInterval

        public init(
            preferredUUID: UUID?,
            allowCachedRetrieve: Bool,
            connectTimeout: TimeInterval,
            useDualPathReconnect: Bool = false
        ) {
            self.preferredUUID = preferredUUID
            self.allowCachedRetrieve = allowCachedRetrieve
            self.useDualPathReconnect = useDualPathReconnect
            self.connectTimeout = connectTimeout
        }
    }

    public struct FailureAction: Sendable, Equatable {
        public let mappedState: String
        public let detail: String
        public let retryDelaySeconds: UInt64
        public let resetBackoff: Bool
        public let suggestPhoneCheck: Bool

        public init(
            mappedState: String,
            detail: String,
            retryDelaySeconds: UInt64,
            resetBackoff: Bool,
            suggestPhoneCheck: Bool = false
        ) {
            self.mappedState = mappedState
            self.detail = detail
            self.retryDelaySeconds = retryDelaySeconds
            self.resetBackoff = resetBackoff
            self.suggestPhoneCheck = suggestPhoneCheck
        }
    }

    public let configuredUUID: UUID?
    public private(set) var lastConnectedUUID: UUID?
    public private(set) var useCachedDirectAttempt: Bool
    public private(set) var consecutiveMissCount: Int

    public init(configuredUUID: UUID?) {
        self.configuredUUID = configuredUUID
        self.lastConnectedUUID = nil
        self.useCachedDirectAttempt = (configuredUUID != nil)
        self.consecutiveMissCount = 0
    }

    public func nextAttempt() -> AttemptPlan {
        let targetUUID = lastConnectedUUID ?? configuredUUID
        if useCachedDirectAttempt, let uuid = targetUUID {
            return AttemptPlan(
                preferredUUID: uuid,
                allowCachedRetrieve: true,
                connectTimeout: 8,
                useDualPathReconnect: true
            )
        }
        return AttemptPlan(
            preferredUUID: targetUUID,
            allowCachedRetrieve: false,
            connectTimeout: 15,
            useDualPathReconnect: targetUUID != nil
        )
    }

    public mutating func recordConnected(deviceID: UUID) {
        lastConnectedUUID = deviceID
        useCachedDirectAttempt = true
        consecutiveMissCount = 0
    }

    public mutating func recordFailure(
        errorMessage: String,
        wasCachedDirectAttempt: Bool,
        currentBackoff: UInt64
    ) -> FailureAction {
        let low = errorMessage.lowercased()
        if low.contains("unauthorized") {
            return FailureAction(
                mappedState: "unauthorized",
                detail: errorMessage,
                retryDelaySeconds: min(60, max(currentBackoff, 15)),
                resetBackoff: false
            )
        }
        if low.contains("powered off") || low.contains("poweredoff") {
            return FailureAction(
                mappedState: "powered_off",
                detail: errorMessage,
                retryDelaySeconds: min(60, max(currentBackoff, 15)),
                resetBackoff: false
            )
        }
        if low.contains("timed out waiting for dingtalk a1") {
            useCachedDirectAttempt = false
            consecutiveMissCount += 1
            let hintPhone = consecutiveMissCount >= 2
            let detail = hintPhone
                ? "等待附近钉钉 A1 听记卡上线（长期未发现，请确认手机钉钉未占用蓝牙连接）"
                : "等待附近钉钉 A1 听记卡上线（未检测到蓝牙广播）"
            return FailureAction(
                mappedState: "scanning",
                detail: detail,
                retryDelaySeconds: min(4, max(1, currentBackoff)),
                resetBackoff: false,
                suggestPhoneCheck: hintPhone
            )
        }
        if low.contains("connection timeout") || (low.contains("ble connect failed") && low.contains("timeout")) {
            useCachedDirectAttempt = false
            consecutiveMissCount += 1
            if wasCachedDirectAttempt {
                return FailureAction(
                    mappedState: "scanning",
                    detail: "缓存设备直连超时，自动切换双路挂起+蓝牙扫描等待 A1 秒连",
                    retryDelaySeconds: 1,
                    resetBackoff: true,
                    suggestPhoneCheck: false
                )
            }
            let hintPhone = consecutiveMissCount >= 2
            return FailureAction(
                mappedState: "scanning",
                detail: "A1 暂不可连接，请确认手机钉钉未占用蓝牙连接，继续等待靠近自动连接",
                retryDelaySeconds: min(5, max(2, currentBackoff)),
                resetBackoff: false,
                suggestPhoneCheck: hintPhone
            )
        }
        if low.contains("ble disconnected") || low.contains("disconnected") {
            useCachedDirectAttempt = false
            consecutiveMissCount = 0
            return FailureAction(
                mappedState: "scanning",
                detail: "A1 蓝牙连接已断开，等待设备靠近自动重连",
                retryDelaySeconds: 1,
                resetBackoff: true
            )
        }
        useCachedDirectAttempt = false
        return FailureAction(
            mappedState: "degraded",
            detail: errorMessage,
            retryDelaySeconds: currentBackoff,
            resetBackoff: false
        )
    }
}
