import Foundation
@preconcurrency import CoreBluetooth

public struct A1RecordOptResult: Sendable {
    public let ok: Bool
    public let accepted: Bool
    public let code: Int?
    public let alreadyInState: Bool
    public let unsupported: Bool
    public let detail: String

    public init(
        ok: Bool,
        accepted: Bool,
        code: Int? = nil,
        alreadyInState: Bool = false,
        unsupported: Bool = false,
        detail: String = ""
    ) {
        self.ok = ok
        self.accepted = accepted
        self.code = code
        self.alreadyInState = alreadyInState
        self.unsupported = unsupported
        self.detail = detail
    }
}

public struct A1PartDownloadResult: @unchecked Sendable {
    public let partURL: URL
    public let bytesWritten: Int
    public let expectedSize: Int?
    public let resumedFromBytes: Int
    public let offsetResumeSupported: Bool
    public let attributes: [String: Any]
}

public struct A1DiscoveredDevice: Sendable {
    public let id: UUID
    public let name: String
    public let rssi: Int
    public let serviceUUIDs: [String]
    public let manufacturerHex: String?
    public let isA1: Bool
    public let isConnectable: Bool
}

public enum A1BLEError: Error, LocalizedError {
    case bluetoothUnavailable(String)
    case scanTimeout
    case connectFailed(String)
    case characteristicNotFound(String)
    case responseTimeout(command: UInt16)
    case authRejected(code: Int, raw: String)
    case disconnected(String)
    case invalidResponse(String)

    public var errorDescription: String? {
        switch self {
        case .bluetoothUnavailable(let s): return "Bluetooth unavailable: \(s)"
        case .scanTimeout: return "Timed out waiting for DingTalk A1 BLE advertisement (service 0xFE3C)"
        case .connectFailed(let s): return "BLE connect failed: \(s)"
        case .characteristicNotFound(let s): return "GATT characteristic not found: \(s)"
        case .responseTimeout(let c): return String(format: "Timed out waiting for response to cmd 0x%04X", c)
        case .authRejected(let code, let raw): return "A1 rejected auth (code=\(code)): \(raw)"
        case .disconnected(let s): return "BLE disconnected: \(s)"
        case .invalidResponse(let s): return "Invalid A1 response: \(s)"
        }
    }
}

public protocol A1LiveEventDelegate: AnyObject {
    func a1DidChangeConnectionState(_ connected: Bool, detail: String)
    func a1DidReceiveRecordEvent(frame: A1Frame, json: [String: Any]?)
    func a1DidReceiveStreamHeader(_ header: A1StreamHeader)
    func a1DidReceiveStreamPacket(_ packet: A1StreamPacket, header: A1StreamHeader)
    func a1DidReceiveUnhandledFrame(_ frame: A1Frame)
}

/// CoreBluetooth client for DingTalk A1.
/// Uses ONLY Foundation + CoreBluetooth + CommonCrypto so the exact same code runs on macOS and iOS.
public final class A1DeviceClient: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "local.a1sync.ble", qos: .userInitiated)
    private var central: CBCentralManager!
    private let reassembler = A1FrameReassembler()

    private let serviceUUID = CBUUID(string: A1UUID.serviceString)
    private let commandCharUUID = CBUUID(string: A1UUID.commandCharString)
    private let notifyCharUUID = CBUUID(string: A1UUID.notifyCharString)

    private var peripheralsById: [UUID: CBPeripheral] = [:]
    private var discoveredMap: [UUID: A1DiscoveredDevice] = [:]
    private var activePeripheral: CBPeripheral?
    private var commandChar: CBCharacteristic?
    private var notifyChar: CBCharacteristic?
    private var nextSeq: UInt8 = 0x10

    // One-shot waiter slots (all mutated strictly on `queue`)
    private final class WaiterSlot<T> {
        let id = UUID()
        var cont: CheckedContinuation<T, Error>?
        var timer: DispatchWorkItem?
        init(_ cont: CheckedContinuation<T, Error>) { self.cont = cont }
        func finish(returning value: T) {
            timer?.cancel()
            timer = nil
            if let c = cont {
                cont = nil
                c.resume(returning: value)
            }
        }
        func finish(throwing error: Error) {
            timer?.cancel()
            timer = nil
            if let c = cont {
                cont = nil
                c.resume(throwing: error)
            }
        }
    }

    private struct QueuedWrite {
        let data: Data
        let type: CBCharacteristicWriteType
        let slot: WaiterSlot<Void>
    }

    private var powerOnWaiters: [WaiterSlot<Void>] = []
    private var connectWaiter: WaiterSlot<Void>?
    private var gattReadyWaiter: WaiterSlot<[String]>?
    private var pendingWrites: [QueuedWrite] = []
    private var inFlightWrite: QueuedWrite?
    private var frameWaiters: [(command: UInt16, frameType: UInt8?, slot: WaiterSlot<A1Frame>)] = []
    private var transferCancelReason: String?

    // Dual-path persistent proximity reconnect state (mutated strictly on `queue`)
    private var dualPathWaiter: WaiterSlot<CBPeripheral>?
    private var dualPathPendingPeripheral: CBPeripheral?
    private var dualPathPreferredUUID: UUID?
    private var dualPathMFNeedleHex: String?
    private var dualPathConnectedTarget: CBPeripheral?

    // Live stream state
    public weak var liveDelegate: A1LiveEventDelegate?
    private var activeStreams: [UInt32: A1StreamHeader] = [:]
    private var lastStreamHeader: A1StreamHeader?
    public var logHandler: ((String) -> Void)?

    public private(set) var discoveredGATTLog: [String] = []

    public override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: queue)
    }

    private func log(_ msg: String) {
        logHandler?(msg)
    }

    private func allocSeq() -> UInt8 {
        let s = nextSeq
        nextSeq &+= 1
        return s
    }

    private func scheduleTimeout<T>(for slot: WaiterSlot<T>, seconds: TimeInterval, error: Error, onExpire: (() -> Void)? = nil) {
        let item = DispatchWorkItem {
            onExpire?()
            slot.finish(throwing: error)
        }
        slot.timer = item
        queue.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    // MARK: - Power On

    public func waitForBluetoothReady(timeout: TimeInterval = 10) async throws {
        let auth = CBManager.authorization
        log("[ble] authorization=\(describeAuth(auth))")
        let effectiveTimeout = (auth == .notDetermined) ? max(timeout, 90) : timeout
        if auth == .notDetermined {
            log("[ble] 等待 macOS 蓝牙权限弹窗确认（最多 \(Int(effectiveTimeout))s）...")
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                switch self.central.state {
                case .poweredOn:
                    cont.resume()
                case .unauthorized:
                    cont.resume(throwing: A1BLEError.bluetoothUnavailable("unauthorized (请在系统设置 → 隐私与安全性 → 蓝牙中授权)"))
                case .unsupported:
                    cont.resume(throwing: A1BLEError.bluetoothUnavailable("unsupported"))
                case .poweredOff:
                    cont.resume(throwing: A1BLEError.bluetoothUnavailable("Bluetooth is powered off"))
                default:
                    let slot = WaiterSlot(cont)
                    self.powerOnWaiters.append(slot)
                    self.scheduleTimeout(
                        for: slot,
                        seconds: effectiveTimeout,
                        error: A1BLEError.bluetoothUnavailable("timed out waiting for poweredOn (state=\(self.describeState(self.central.state)), auth=\(self.describeAuth(CBManager.authorization)))")
                    ) {
                        self.powerOnWaiters.removeAll { $0.id == slot.id }
                    }
                }
            }
        }
    }

    // MARK: - Scan

    public func scan(timeout: TimeInterval = 10, includeAll: Bool = false) async throws -> [A1DiscoveredDevice] {
        try await waitForBluetoothReady()
        queue.sync {
            discoveredMap.removeAll()
            peripheralsById.removeAll()
            central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        }

        try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))

        return queue.sync {
            central.stopScan()
            let all = Array(discoveredMap.values)
            let filtered = includeAll ? all : all.filter { $0.isA1 }
            return filtered.sorted { $0.rssi > $1.rssi }
        }
    }

    /// Scans until the matching A1 peripheral is discovered.
    /// Matches by: (1) cached preferredUUID when `allowCachedRetrieve` is true,
    /// (2) active BLE advertisement matching manufacturer data suffix `"p" + serialNumber.suffix(4)` or preferredUUID,
    /// else strongest FE3C A1.
    public func findA1(
        preferredUUID: UUID? = nil,
        serialNumber: String? = nil,
        timeout: TimeInterval = 12,
        allowCachedRetrieve: Bool = true
    ) async throws -> A1DiscoveredDevice {
        try await waitForBluetoothReady()

        let expectedMFNeedleHex: String? = {
            guard let sn = serialNumber, sn.count >= 4 else { return nil }
            let tag = "p" + sn.suffix(4)
            return Data(tag.utf8).map { String(format: "%02x", $0) }.joined()
        }()

        if allowCachedRetrieve, let uuid = preferredUUID {
            let known: CBPeripheral? = queue.sync {
                central.retrievePeripherals(withIdentifiers: [uuid]).first
            }
            if let p = known {
                queue.sync { peripheralsById[p.identifier] = p }
                return A1DiscoveredDevice(
                    id: p.identifier,
                    name: p.name ?? "DingTalk A1",
                    rssi: 0,
                    serviceUUIDs: [A1UUID.serviceString],
                    manufacturerHex: nil,
                    isA1: true,
                    isConnectable: true
                )
            }
        }

        let deadline = Date().addingTimeInterval(timeout)
        queue.sync {
            discoveredMap.removeAll()
            central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
        }
        defer {
            queue.sync { central.stopScan() }
        }

        while Date() < deadline {
            let match: A1DiscoveredDevice? = queue.sync {
                if let needle = expectedMFNeedleHex {
                    if let exact = discoveredMap.values.first(where: { ($0.isA1 || $0.id == preferredUUID) && ($0.manufacturerHex?.contains(needle) == true) }) {
                        return exact
                    }
                    if let pref = preferredUUID, let d = discoveredMap[pref], d.isA1 {
                        return d
                    }
                    // When serialNumber is explicitly configured, do not accidentally connect to a neighbor's A1!
                    return nil
                }
                if let pref = preferredUUID, let d = discoveredMap[pref] {
                    return d
                }
                return discoveredMap.values.filter { $0.isA1 }.sorted { $0.rssi > $1.rssi }.first
            }
            if let found = match {
                return found
            }
            try await Task.sleep(nanoseconds: 150_000_000)
        }

        throw A1BLEError.scanTimeout
    }

    // MARK: - Connect & GATT Discovery

    public func connect(deviceID: UUID, timeout: TimeInterval = 15) async throws -> [String] {
        try await waitForBluetoothReady()

        let peripheral: CBPeripheral = try queue.sync {
            if let cached = peripheralsById[deviceID] { return cached }
            if let retrieved = central.retrievePeripherals(withIdentifiers: [deviceID]).first {
                peripheralsById[deviceID] = retrieved
                return retrieved
            }
            throw A1BLEError.connectFailed("peripheral \(deviceID.uuidString) not found")
        }

        // Step 1: Connect BLE link
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                self.reassembler.reset()
                self.activeStreams.removeAll()
                self.lastStreamHeader = nil
                self.commandChar = nil
                self.notifyChar = nil
                self.discoveredGATTLog.removeAll()
                self.activePeripheral = peripheral
                peripheral.delegate = self

                let slot = WaiterSlot(cont)
                self.connectWaiter = slot
                self.scheduleTimeout(for: slot, seconds: timeout, error: A1BLEError.connectFailed("connection timeout")) {
                    if self.connectWaiter?.id == slot.id { self.connectWaiter = nil }
                    self.central.cancelPeripheralConnection(peripheral)
                }
                self.central.connect(peripheral, options: nil)
            }
        }

        // Step 2: Discover services & characteristics and enable FE1B notifications
        return try await discoverGATTAndEnableNotify(peripheral: peripheral, timeout: timeout)
    }

    private func discoverGATTAndEnableNotify(peripheral: CBPeripheral, timeout: TimeInterval = 15) async throws -> [String] {
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<[String], Error>) in
            queue.async {
                let slot = WaiterSlot(cont)
                self.gattReadyWaiter = slot
                self.scheduleTimeout(for: slot, seconds: timeout, error: A1BLEError.characteristicNotFound("GATT discovery timeout (found: \(self.discoveredGATTLog.joined(separator: "; ")))")) {
                    if self.gattReadyWaiter?.id == slot.id { self.gattReadyWaiter = nil }
                }
                peripheral.discoverServices(nil)
            }
        }
    }

    /// Dual-path proximity instant reconnect:
    /// Runs CoreBluetooth persistent pending `central.connect(cachedPeripheral)` IN PARALLEL with
    /// active BLE advertisement scanning (matching `"p" + serialNumber.suffix(4)` or `preferredUUID`),
    /// so returning into BLE range connects in <1s AND UUID rotations are caught automatically.
    public func findAndConnectDualPath(
        preferredUUID: UUID? = nil,
        serialNumber: String? = nil,
        windowSeconds: TimeInterval = 25,
        gattTimeout: TimeInterval = 15
    ) async throws -> (device: A1DiscoveredDevice, gattLog: [String]) {
        try await waitForBluetoothReady()

        let expectedMFNeedleHex: String? = {
            guard let sn = serialNumber, sn.count >= 4 else { return nil }
            let tag = "p" + sn.suffix(4)
            return Data(tag.utf8).map { String(format: "%02x", $0) }.joined()
        }()

        let connectedPeripheral: CBPeripheral = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<CBPeripheral, Error>) in
            queue.async {
                self.reassembler.reset()
                self.activeStreams.removeAll()
                self.lastStreamHeader = nil
                self.commandChar = nil
                self.notifyChar = nil
                self.discoveredGATTLog.removeAll()
                self.discoveredMap.removeAll()
                self.dualPathPreferredUUID = preferredUUID
                self.dualPathMFNeedleHex = expectedMFNeedleHex
                self.dualPathConnectedTarget = nil

                // Fast check: already connected at OS CoreBluetooth level?
                let alreadyConnected = self.central.retrieveConnectedPeripherals(withServices: [self.serviceUUID])
                if let existing = alreadyConnected.first(where: { p in
                    preferredUUID == nil || p.identifier == preferredUUID
                }) {
                    self.peripheralsById[existing.identifier] = existing
                    self.activePeripheral = existing
                    existing.delegate = self
                    if existing.state == .connected {
                        cont.resume(returning: existing)
                        return
                    }
                }

                let slot = WaiterSlot(cont)
                self.dualPathWaiter = slot
                self.scheduleTimeout(for: slot, seconds: windowSeconds, error: A1BLEError.scanTimeout) {
                    if self.dualPathWaiter?.id == slot.id {
                        self.dualPathWaiter = nil
                    }
                    self.central.stopScan()
                    if let p = self.dualPathPendingPeripheral, p.state != .connected {
                        self.central.cancelPeripheralConnection(p)
                    }
                    self.dualPathPendingPeripheral = nil
                }

                // Path A: CoreBluetooth persistent pending auto-reconnect for known UUID
                if let uuid = preferredUUID,
                   let cached = self.peripheralsById[uuid] ?? self.central.retrievePeripherals(withIdentifiers: [uuid]).first {
                    self.peripheralsById[cached.identifier] = cached
                    self.dualPathPendingPeripheral = cached
                    cached.delegate = self
                    self.log("[ble] dual-path: armed persistent pending connect for \(cached.identifier.uuidString)")
                    self.central.connect(cached, options: nil)
                }

                // Path B: Parallel BLE advertisement scan (catches rotated UUIDs & uncached A1)
                self.central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
            }
        }

        let devInfo: A1DiscoveredDevice = queue.sync {
            if let d = discoveredMap[connectedPeripheral.identifier] {
                return d
            }
            return A1DiscoveredDevice(
                id: connectedPeripheral.identifier,
                name: connectedPeripheral.name ?? "DingTalk A1",
                rssi: 0,
                serviceUUIDs: [A1UUID.serviceString],
                manufacturerHex: nil,
                isA1: true,
                isConnectable: true
            )
        }

        let gatt = try await discoverGATTAndEnableNotify(peripheral: connectedPeripheral, timeout: gattTimeout)
        return (devInfo, gatt)
    }

    public func disconnect() {
        queue.sync {
            central.stopScan()
            if let p = dualPathPendingPeripheral {
                central.cancelPeripheralConnection(p)
                dualPathPendingPeripheral = nil
            }
            if let w = dualPathWaiter {
                dualPathWaiter = nil
                w.finish(throwing: A1BLEError.disconnected("disconnect requested"))
            }
            if let p = activePeripheral {
                central.cancelPeripheralConnection(p)
            }
            activePeripheral = nil
            commandChar = nil
            notifyChar = nil
        }
    }

    // MARK: - Low-Level Send / Receive (Serialized FIFO Write Queue)

    public func writeFrame(_ data: Data) async throws {
        let (p, ch): (CBPeripheral, CBCharacteristic) = try queue.sync {
            guard let p = activePeripheral, let ch = commandChar else {
                throw A1BLEError.disconnected("not connected or FE1C not ready")
            }
            return (p, ch)
        }

        let writeType: CBCharacteristicWriteType = ch.properties.contains(.write) ? .withResponse : .withoutResponse
        let maxChunk = max(20, p.maximumWriteValueLength(for: writeType))

        var offset = 0
        while offset < data.count {
            let end = min(offset + maxChunk, data.count)
            let slice = data.subdata(in: offset..<end)
            if writeType == .withResponse {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    self.queue.async {
                        let slot = WaiterSlot(cont)
                        let item = QueuedWrite(data: slice, type: .withResponse, slot: slot)
                        self.scheduleTimeout(for: slot, seconds: 10, error: A1BLEError.disconnected("write timeout")) {
                            if self.inFlightWrite?.slot.id == slot.id {
                                self.inFlightWrite = nil
                                self.pumpNextWrite()
                            } else {
                                self.pendingWrites.removeAll { $0.slot.id == slot.id }
                            }
                        }
                        self.pendingWrites.append(item)
                        self.pumpNextWrite()
                    }
                }
            } else {
                queue.sync { p.writeValue(slice, for: ch, type: .withoutResponse) }
                try await Task.sleep(nanoseconds: 15_000_000)
            }
            offset = end
        }
    }

    private func pumpNextWrite() {
        guard inFlightWrite == nil, !pendingWrites.isEmpty else { return }
        guard let p = activePeripheral, let ch = commandChar else {
            let err = A1BLEError.disconnected("not connected during queued write")
            let rest = pendingWrites
            pendingWrites.removeAll()
            rest.forEach { $0.slot.finish(throwing: err) }
            return
        }
        let next = pendingWrites.removeFirst()
        inFlightWrite = next
        p.writeValue(next.data, for: ch, type: next.type)
    }

    public func sendJSON(
        command: A1Command,
        body: [String: Any],
        frameType: A1FrameType = .request,
        sequence: UInt8? = nil
    ) async throws -> UInt8 {
        let seq = sequence ?? queue.sync { allocSeq() }
        let frameData = try A1Frame.makeJSON(command: command, sequence: seq, body: body, frameType: frameType)
        try await writeFrame(frameData)
        return seq
    }

    public func sendAck(command: UInt16, sequence: UInt8, code: Int = 200) async throws {
        let payload = try JSONSerialization.data(withJSONObject: ["code": code], options: [.sortedKeys])
        let frameData = A1Frame(frameType: A1FrameType.response.rawValue, command: command, sequence: sequence, payload: payload).encode()
        try await writeFrame(frameData)
    }

    public func waitForFrame(command: UInt16, frameType: UInt8? = nil, timeout: TimeInterval = 15) async throws -> A1Frame {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<A1Frame, Error>) in
            queue.async {
                let slot = WaiterSlot(cont)
                self.frameWaiters.append((command: command, frameType: frameType, slot: slot))
                self.scheduleTimeout(for: slot, seconds: timeout, error: A1BLEError.responseTimeout(command: command)) {
                    self.frameWaiters.removeAll { $0.slot.id == slot.id }
                }
            }
        }
    }

    public func requestJSON(
        command: A1Command,
        body: [String: Any],
        timeout: TimeInterval = 15,
        expectedFrameType: UInt8? = nil
    ) async throws -> [String: Any] {
        async let replyTask = waitForFrame(command: command.rawValue, frameType: expectedFrameType, timeout: timeout)
        _ = try await sendJSON(command: command, body: body)
        let frame = try await replyTask
        guard let json = frame.jsonObject() else {
            throw A1BLEError.invalidResponse("cmd 0x\(String(format: "%04X", command.rawValue)) payload not JSON")
        }
        return json
    }

    // MARK: - High-Level A1 Commands

    public func getRandom(did: String, corpId: String, timeout: TimeInterval = 12) async throws -> (challenge: String, raw: [String: Any]) {
        let resp = try await requestJSON(
            command: .getRandom,
            body: ["did": did, "corp_id": corpId],
            timeout: timeout
        )
        guard let challenge = resp["random"] as? String, !challenge.isEmpty else {
            throw A1BLEError.invalidResponse("getRandom missing 'random': \(resp)")
        }
        return (challenge, resp)
    }

    public func authenticate(config: A1DeviceConfig, timeout: TimeInterval = 15) async throws -> [String: Any] {
        let (challenge, _) = try await getRandom(did: config.did, corpId: config.corpId, timeout: timeout)
        let token = try A1Crypto.makeAuthToken(deviceSecret: config.deviceSecret, challenge: challenge)
        let ts = String(Int(Date().timeIntervalSince1970))

        let authResp = try await requestJSON(
            command: .connectDevice,
            body: [
                "did": config.did,
                "model": config.model,
                "sdk_ver": config.sdkVersion,
                "corp_id": config.corpId,
                "token": token,
                "timestamp": ts
            ],
            timeout: timeout
        )

        let code = (authResp["code"] as? NSNumber)?.intValue ?? -1
        guard code == 200 else {
            let rawStr = (try? String(data: JSONSerialization.data(withJSONObject: authResp), encoding: .utf8)) ?? "\(authResp)"
            throw A1BLEError.authRejected(code: code, raw: rawStr)
        }
        return authResp
    }

    public func syncStatus(did: String, timeout: TimeInterval = 12) async throws -> [String: Any] {
        try await requestJSON(command: .syncDevStatus, body: ["did": did], timeout: timeout)
    }

    public func getFileList(did: String, recently: Int = 100, timeout: TimeInterval = 15) async throws -> [A1RecordingEntry] {
        async let replyTask = waitForFrame(command: A1Command.getFileList.rawValue, timeout: timeout)
        _ = try await sendJSON(
            command: .getFileList,
            body: ["did": did, "s_fid": "0", "e_fid": "0", "recently": recently]
        )
        let frame = try await replyTask
        return try A1Parsers.parseFileIndex(frame.payload)
    }

    /// Safely sends 0x0100 (audioRecordOpt) remote start/stop recording command.
    /// Never throws fatal errors or disconnects if firmware rejects remote control —
    /// returns a structured `A1RecordOptResult` so the host Arbiter can smoothly degrade.
    public func sendRecordOpt(did: String, action: String, timeout: TimeInterval = 8) async -> A1RecordOptResult {
        let normalizedAction = action.lowercased() == "stop" ? "stop" : "start"
        do {
            let resp = try await requestJSON(
                command: .audioRecordOpt,
                body: [
                    "did": did,
                    "action": normalizedAction,
                    "timestamp": String(Int(Date().timeIntervalSince1970)),
                ],
                timeout: timeout,
                expectedFrameType: A1FrameType.response.rawValue
            )
            let code = (resp["code"] as? NSNumber)?.intValue
                ?? (resp["status"] as? NSNumber)?.intValue
                ?? 200
            if code == 200 || code == 202 {
                return A1RecordOptResult(
                    ok: true,
                    accepted: true,
                    code: code,
                    alreadyInState: false,
                    unsupported: false,
                    detail: "0x0100 \(normalizedAction) accepted (code=\(code))"
                )
            }
            if code == 409 {
                return A1RecordOptResult(
                    ok: true,
                    accepted: false,
                    code: code,
                    alreadyInState: true,
                    unsupported: false,
                    detail: "0x0100 \(normalizedAction) already in state (code=409)"
                )
            }
            return A1RecordOptResult(
                ok: false,
                accepted: false,
                code: code,
                alreadyInState: false,
                unsupported: code == 400 || code == 403 || code == 404 || code == 405 || code == 501,
                detail: "0x0100 \(normalizedAction) rejected (code=\(code))"
            )
        } catch {
            let msg = error.localizedDescription
            let timedOut = msg.lowercased().contains("timed out")
            return A1RecordOptResult(
                ok: false,
                accepted: false,
                code: nil,
                alreadyInState: false,
                unsupported: timedOut,
                detail: "0x0100 \(normalizedAction) failed: \(msg)"
            )
        }
    }

    /// Cancels any in-flight file sync transfer locally (waking blocked frame waiters immediately)
    /// and optionally sends 0x0112 (fileSyncCancel) to the A1 card.
    public func cancelActiveTransfer(reason: String = "cancelled") {
        queue.sync {
            transferCancelReason = reason
            let err = A1ProtocolError.transferCancelled(reason)
            let toFail = frameWaiters.filter {
                $0.command == A1Command.fileHeader.rawValue || $0.command == A1Command.fileBlock.rawValue
            }
            frameWaiters.removeAll {
                $0.command == A1Command.fileHeader.rawValue || $0.command == A1Command.fileBlock.rawValue
            }
            toFail.forEach { $0.slot.finish(throwing: err) }
        }
    }

    public func clearTransferCancelFlag() {
        queue.sync {
            transferCancelReason = nil
        }
    }

    public func cancelFileSync(did: String, fid: UInt32? = nil, timeout: TimeInterval = 5) async -> Bool {
        cancelActiveTransfer(reason: "host_cancel_sync")
        var body: [String: Any] = ["did": did]
        if let f = fid {
            body["fid"] = String(f)
        }
        do {
            let resp = try await requestJSON(
                command: .fileSyncCancel,
                body: body,
                timeout: timeout,
                expectedFrameType: A1FrameType.response.rawValue
            )
            let code = (resp["code"] as? NSNumber)?.intValue ?? 200
            return code == 200 || code == 202 || code == 404
        } catch {
            log("[ble] 0x0112 fileSyncCancel non-fatal: \(error.localizedDescription)")
            return false
        }
    }

    /// Streams an offline recording block-by-block into a `.dtyj.part` file on disk.
    /// Supports probing non-zero `offset` resume via 0x0111 and automatically falls back to `offset=0`
    /// if the firmware rejects or ignores non-zero offsets.
    public func downloadRecordingToPartFile(
        did: String,
        fid: UInt32,
        partStore: A1PartFileStore,
        allowOffsetResume: Bool = true,
        transferTimeout: TimeInterval = 90,
        onProgress: ((Int, Int?, Int) -> Void)? = nil
    ) async throws -> A1PartDownloadResult {
        clearTransferCancelFlag()

        var requestedOffset = allowOffsetResume ? partStore.bytesWritten : 0
        var offsetResumeSupported = allowOffsetResume
        var accepted: [String: Any]

        if requestedOffset > 0 {
            let tryResp = try await requestJSON(
                command: .fileSyncRequest,
                body: ["did": did, "fid": String(fid), "offset": requestedOffset, "progress": 65537],
                timeout: 15,
                expectedFrameType: A1FrameType.response.rawValue
            )
            let code = (tryResp["code"] as? NSNumber)?.intValue ?? -1
            if code == 200 || code == 202 {
                accepted = tryResp
            } else if code == 409 {
                throw A1ProtocolError.nonOKStatus(code: code, message: "fileSyncRequest conflict (recording active): \(tryResp)")
            } else {
                // Firmware rejected non-zero offset; smoothly fall back to offset=0
                log("[ble] 0x0111 offset=\(requestedOffset) rejected (code=\(code)); falling back to offset=0")
                offsetResumeSupported = false
                requestedOffset = 0
                try partStore.openForWriting(truncate: true)
                accepted = try await requestJSON(
                    command: .fileSyncRequest,
                    body: ["did": did, "fid": String(fid), "offset": 0, "progress": 65537],
                    timeout: 15,
                    expectedFrameType: A1FrameType.response.rawValue
                )
            }
        } else {
            try partStore.openForWriting(truncate: true)
            accepted = try await requestJSON(
                command: .fileSyncRequest,
                body: ["did": did, "fid": String(fid), "offset": 0, "progress": 65537],
                timeout: 15,
                expectedFrameType: A1FrameType.response.rawValue
            )
        }

        let code = (accepted["code"] as? NSNumber)?.intValue ?? -1
        guard code == 200 || code == 202 else {
            throw A1ProtocolError.nonOKStatus(code: code, message: "fileSyncRequest rejected: \(accepted)")
        }

        if requestedOffset > 0 {
            try partStore.openForWriting(truncate: false)
        }

        let attrFrame = try await waitForFrame(command: A1Command.fileHeader.rawValue, timeout: transferTimeout)
        let attrs = attrFrame.jsonObject() ?? ["raw_hex": attrFrame.payload.map { String(format: "%02x", $0) }.joined()]
        let headerSize = A1Parsers.findExpectedFileSize(in: attrs)
        var expectedTotalSize: Int? = headerSize ?? partStore.expectedSize
        if let hs = headerSize, requestedOffset > 0, let prevExp = partStore.expectedSize, hs + requestedOffset == prevExp {
            expectedTotalSize = prevExp
        }
        partStore.setExpectedSize(expectedTotalSize)
        try await sendAck(command: A1Command.fileHeader.rawValue, sequence: attrFrame.sequence, code: 200)

        var resumedFromBytes = requestedOffset
        var isFirstBlock = true
        onProgress?(partStore.bytesWritten, expectedTotalSize, resumedFromBytes)

        while expectedTotalSize == nil || partStore.bytesWritten < expectedTotalSize! {
            if let cancelReason = queue.sync(execute: { transferCancelReason }) {
                throw A1ProtocolError.transferCancelled(cancelReason)
            }
            let blockFrame = try await waitForFrame(command: A1Command.fileBlock.rawValue, timeout: transferTimeout)
            let blk = try A1Parsers.parseFileBlock(blockFrame.payload)
            guard blk.fid == fid else {
                throw A1ProtocolError.invalidHeader("unexpected fid \(blk.fid) != \(fid)")
            }

            if isFirstBlock {
                isFirstBlock = false
                if A1PartFileStore.didFirmwareIgnoreOffset(firstBlock: blk, requestedOffset: requestedOffset) {
                    log("[ble] firmware ignored offset=\(requestedOffset) and restarted from BABA block 0; truncating .part cleanly")
                    try partStore.resetToBeginning()
                    resumedFromBytes = 0
                    offsetResumeSupported = false
                    if let hs = headerSize { expectedTotalSize = hs; partStore.setExpectedSize(hs) }
                }
            }

            try partStore.appendBlock(blk)
            onProgress?(partStore.bytesWritten, expectedTotalSize, resumedFromBytes)

            try await sendAck(command: A1Command.fileBlock.rawValue, sequence: blockFrame.sequence, code: 200)

            if expectedTotalSize == nil && blk.data.count < 48000 {
                break
            }
        }

        partStore.close()
        if let exp = expectedTotalSize, partStore.bytesWritten != exp {
            throw A1ProtocolError.sizeMismatch(expected: exp, actual: partStore.bytesWritten)
        }
        return A1PartDownloadResult(
            partURL: partStore.partURL,
            bytesWritten: partStore.bytesWritten,
            expectedSize: expectedTotalSize,
            resumedFromBytes: resumedFromBytes,
            offsetResumeSupported: offsetResumeSupported,
            attributes: attrs
        )
    }

    public func downloadRecording(
        did: String,
        fid: UInt32,
        transferTimeout: TimeInterval = 90,
        onProgress: ((Int, Int?) -> Void)? = nil
    ) async throws -> (data: Data, attributes: [String: Any]) {
        let tmpDir = FileManager.default.temporaryDirectory
        let partStore = A1PartFileStore(outDir: tmpDir, snTag: "mem", fid: fid)
        defer { partStore.cleanup() }
        let res = try await downloadRecordingToPartFile(
            did: did,
            fid: fid,
            partStore: partStore,
            allowOffsetResume: false,
            transferTimeout: transferTimeout,
            onProgress: { received, total, _ in onProgress?(received, total) }
        )
        let data = try partStore.readCompletedData()
        return (data, res.attributes)
    }

    // MARK: - CBCentralManagerDelegate

    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        log("[ble] state=\(describeState(central.state)) auth=\(describeAuth(CBManager.authorization))")
        if central.state == .poweredOn {
            let waiters = powerOnWaiters
            powerOnWaiters.removeAll()
            waiters.forEach { $0.finish(returning: ()) }
        } else if central.state == .unauthorized || central.state == .unsupported || central.state == .poweredOff {
            let err = A1BLEError.bluetoothUnavailable(describeState(central.state))
            let waiters = powerOnWaiters
            powerOnWaiters.removeAll()
            waiters.forEach { $0.finish(throwing: err) }
        }
    }

    public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        peripheralsById[peripheral.identifier] = peripheral
        let name = peripheral.name
            ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String)
            ?? "(no-name)"
        let svcUUIDs = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? [])
            .map { $0.uuidString.lowercased() }
        let overflowUUIDs = (advertisementData[CBAdvertisementDataOverflowServiceUUIDsKey] as? [CBUUID] ?? [])
            .map { $0.uuidString.lowercased() }
        let allSvcs = svcUUIDs + overflowUUIDs
        let isA1 = allSvcs.contains(where: { $0 == "fe3c" || $0 == A1UUID.serviceString })
            || name.localizedCaseInsensitiveContains("dingtalk")
            || name.localizedCaseInsensitiveContains("dta1")
        let mfHex = (advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data)?
            .map { String(format: "%02x", $0) }.joined()
        let connectable = (advertisementData[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue ?? true

        let prev = discoveredMap[peripheral.identifier]
        let mergedSvcs = Array(Set((prev?.serviceUUIDs ?? []) + allSvcs))
        let mergedName = (name != "(no-name)") ? name : (prev?.name ?? name)
        let mergedMfHex = mfHex ?? prev?.manufacturerHex
        let mergedIsA1 = isA1 || (prev?.isA1 ?? false)

        let entry = A1DiscoveredDevice(
            id: peripheral.identifier,
            name: mergedName,
            rssi: RSSI.intValue,
            serviceUUIDs: mergedSvcs,
            manufacturerHex: mergedMfHex,
            isA1: mergedIsA1,
            isConnectable: connectable
        )
        discoveredMap[peripheral.identifier] = entry

        // Dual-path Path B match: if we're waiting in findAndConnectDualPath, connect immediately on match
        if dualPathWaiter != nil && dualPathConnectedTarget == nil {
            let matchesTarget: Bool = {
                if let needle = dualPathMFNeedleHex {
                    if (entry.isA1 || entry.id == dualPathPreferredUUID) && (entry.manufacturerHex?.contains(needle) == true) {
                        return true
                    }
                    if let pref = dualPathPreferredUUID, entry.id == pref, entry.isA1 {
                        return true
                    }
                    return false
                }
                if let pref = dualPathPreferredUUID, entry.id == pref {
                    return true
                }
                return entry.isA1
            }()

            if matchesTarget {
                if let oldPending = dualPathPendingPeripheral, oldPending.identifier != peripheral.identifier {
                    central.cancelPeripheralConnection(oldPending)
                }
                let alreadyConnectingSame = (dualPathPendingPeripheral?.identifier == peripheral.identifier)
                dualPathPendingPeripheral = peripheral
                dualPathConnectedTarget = peripheral
                peripheral.delegate = self
                if !alreadyConnectingSame {
                    log("[ble] dual-path: discovered matching A1 \(entry.name) (\(entry.id.uuidString)), connecting immediately")
                    central.connect(peripheral, options: nil)
                }
            }
        }
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        log("[ble] connected: \(peripheral.name ?? peripheral.identifier.uuidString)")
        if let dw = dualPathWaiter {
            dualPathWaiter = nil
            central.stopScan()
            if let pending = dualPathPendingPeripheral, pending.identifier != peripheral.identifier {
                central.cancelPeripheralConnection(pending)
            }
            dualPathPendingPeripheral = nil
            dualPathConnectedTarget = nil
            activePeripheral = peripheral
            peripheral.delegate = self
            dw.finish(returning: peripheral)
            liveDelegate?.a1DidChangeConnectionState(true, detail: peripheral.name ?? peripheral.identifier.uuidString)
            return
        }
        let waiter = connectWaiter
        connectWaiter = nil
        waiter?.finish(returning: ())
        liveDelegate?.a1DidChangeConnectionState(true, detail: peripheral.name ?? peripheral.identifier.uuidString)
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        let msg = error?.localizedDescription ?? "unknown"
        log("[ble] connect failed: \(msg)")
        if dualPathWaiter != nil {
            if dualPathConnectedTarget?.identifier == peripheral.identifier {
                dualPathConnectedTarget = nil
            }
            if dualPathPendingPeripheral?.identifier == peripheral.identifier {
                dualPathPendingPeripheral = nil
            }
            // Keep dual-path scan alive until window expires or another advertisement arrives
            return
        }
        let waiter = connectWaiter
        connectWaiter = nil
        waiter?.finish(throwing: A1BLEError.connectFailed(msg))
    }

    public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        let msg = error?.localizedDescription ?? "normal disconnect"
        log("[ble] disconnected: \(msg)")
        let err = A1BLEError.disconnected(msg)

        if let w = gattReadyWaiter { gattReadyWaiter = nil; w.finish(throwing: err) }
        if let w = inFlightWrite { inFlightWrite = nil; w.slot.finish(throwing: err) }
        let queued = pendingWrites
        pendingWrites.removeAll()
        queued.forEach { $0.slot.finish(throwing: err) }
        let pendingFrames = frameWaiters
        frameWaiters.removeAll()
        pendingFrames.forEach { $0.slot.finish(throwing: err) }

        liveDelegate?.a1DidChangeConnectionState(false, detail: msg)
    }

    // MARK: - CBPeripheralDelegate

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        if let error = error {
            let w = gattReadyWaiter
            gattReadyWaiter = nil
            w?.finish(throwing: error)
            return
        }
        guard let services = peripheral.services, !services.isEmpty else {
            let w = gattReadyWaiter
            gattReadyWaiter = nil
            w?.finish(throwing: A1BLEError.characteristicNotFound("no GATT services"))
            return
        }
        for svc in services {
            discoveredGATTLog.append("SVC \(svc.uuid.uuidString)")
            peripheral.discoverCharacteristics(nil, for: svc)
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        if let error = error {
            log("[ble] char discovery error on \(service.uuid.uuidString): \(error.localizedDescription)")
            return
        }
        for ch in service.characteristics ?? [] {
            discoveredGATTLog.append("  CHR \(service.uuid.uuidString) / \(ch.uuid.uuidString) props=0x\(String(format: "%02x", ch.properties.rawValue))")
            let u = ch.uuid.uuidString.lowercased()
            if u == "fe1c" || u == A1UUID.commandCharString {
                commandChar = ch
            } else if u == "fe1b" || u == A1UUID.notifyCharString {
                notifyChar = ch
                peripheral.setNotifyValue(true, for: ch)
            }
        }
        if commandChar != nil && notifyChar != nil && notifyChar!.isNotifying {
            if let w = gattReadyWaiter {
                gattReadyWaiter = nil
                w.finish(returning: discoveredGATTLog)
            }
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        if let error = error {
            let w = gattReadyWaiter
            gattReadyWaiter = nil
            w?.finish(throwing: error)
            return
        }
        log("[ble] notify enabled on \(characteristic.uuid.uuidString) = \(characteristic.isNotifying)")
        if commandChar != nil && notifyChar != nil && characteristic.isNotifying {
            if let w = gattReadyWaiter {
                gattReadyWaiter = nil
                w.finish(returning: discoveredGATTLog)
            }
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        let current = inFlightWrite
        inFlightWrite = nil
        if let error = error {
            current?.slot.finish(throwing: error)
        } else {
            current?.slot.finish(returning: ())
        }
        pumpNextWrite()
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard error == nil, let data = characteristic.value, !data.isEmpty else { return }
        let frames = reassembler.append(data)
        for frame in frames {
            if let idx = frameWaiters.firstIndex(where: { $0.command == frame.command && ($0.frameType == nil || $0.frameType == frame.frameType) }) {
                let waiter = frameWaiters.remove(at: idx)
                waiter.slot.finish(returning: frame)
                continue
            }
            handleUnsolicitedFrame(frame)
        }
    }

    private func handleUnsolicitedFrame(_ frame: A1Frame) {
        switch frame.command {
        case A1Command.streamHeader.rawValue: // 0x0116
            if frame.frameType == A1FrameType.request.rawValue {
                Task { try? await self.sendAck(command: frame.command, sequence: frame.sequence, code: 200) }
            }
            if let header = try? A1Parsers.parseStreamHeader(frame.payload) {
                activeStreams[header.fid] = header
                lastStreamHeader = header
                liveDelegate?.a1DidReceiveStreamHeader(header)
            } else {
                liveDelegate?.a1DidReceiveUnhandledFrame(frame)
            }

        case A1Command.streamPacket.rawValue: // 0x0117 (DO NOT blindly ACK every 0x0117 packet!)
            let fid = frame.payload.count >= 8 ? A1Parsers.readUInt32BE(frame.payload, at: 4) : 0
            let header = activeStreams[fid] ?? lastStreamHeader ?? A1StreamHeader(
                fid: fid, fileVersion: "v1", streamType: 0, frameBytes: 84, sampleRate: 16000, rawAttrs: "", rawJSONString: "{}"
            )
            if let pkt = try? A1Parsers.parseStreamPacket(frame.payload, frameBytes: header.frameBytes) {
                liveDelegate?.a1DidReceiveStreamPacket(pkt, header: header)
            } else {
                liveDelegate?.a1DidReceiveUnhandledFrame(frame)
            }

        case A1Command.audioRecordOpt.rawValue: // 0x0100
            if frame.frameType == A1FrameType.request.rawValue {
                Task { try? await self.sendAck(command: frame.command, sequence: frame.sequence, code: 200) }
            }
            liveDelegate?.a1DidReceiveRecordEvent(frame: frame, json: frame.jsonObject())

        default:
            liveDelegate?.a1DidReceiveUnhandledFrame(frame)
        }
    }

    // MARK: - Helpers

    private func describeState(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOn: return "poweredOn"
        case .poweredOff: return "poweredOff"
        case .unauthorized: return "unauthorized"
        case .unsupported: return "unsupported"
        case .resetting: return "resetting"
        case .unknown: return "unknown"
        @unknown default: return "unknown(\(state.rawValue))"
        }
    }

    private func describeAuth(_ auth: CBManagerAuthorization) -> String {
        switch auth {
        case .allowedAlways: return "allowedAlways"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown(\(auth.rawValue))"
        }
    }
}
