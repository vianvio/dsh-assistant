import Foundation

// MARK: - GATT Constants

public enum A1UUID {
    public static let serviceString = "0000fe3c-0000-1000-8000-00805f9b34fb"
    public static let commandCharString = "0000fe1c-0000-1000-8000-00805f9b34fb"
    public static let notifyCharString = "0000fe1b-0000-1000-8000-00805f9b34fb"
}

// MARK: - Protocol Constants

public enum A1FrameType: UInt8, Sendable {
    case request = 0x13
    case notify = 0x14
    case response = 0x31
}

/// Safe read-only & audio-streaming command set.
/// Destructive commands (reset 0x0004, file delete 0x0113, OTA, format) are intentionally omitted.
public enum A1Command: UInt16, Sendable {
    case getRandom = 0x0008
    case utReport = 0x000C
    case audioRecordOpt = 0x0100
    case audioRemark = 0x0102
    case getFileList = 0x0110
    case fileSyncRequest = 0x0111
    case fileSyncCancel = 0x0112
    case fileHeader = 0x0114
    case fileBlock = 0x0115
    case streamHeader = 0x0116
    case streamPacket = 0x0117
    case queryFileUpdate = 0x0118
    case syncTime = 0x0131
    case syncDevStatus = 0x0132
    case connectDevice = 0x0133
    case disconnectDevice = 0x0134
    case queryFwVersion = 0x0135
}

// MARK: - Application Frame

public struct A1Frame: Sendable {
    public let frameType: UInt8
    public let command: UInt16
    public let sequence: UInt8
    public let payload: Data

    public init(frameType: UInt8, command: UInt16, sequence: UInt8, payload: Data) {
        self.frameType = frameType
        self.command = command
        self.sequence = sequence
        self.payload = payload
    }

    public func encode() -> Data {
        var out = Data(capacity: 8 + payload.count)
        out.append(frameType)
        out.append(UInt8((command >> 8) & 0xFF))
        out.append(UInt8(command & 0xFF))
        out.append(sequence)
        let len = UInt32(payload.count)
        out.append(UInt8((len >> 24) & 0xFF))
        out.append(UInt8((len >> 16) & 0xFF))
        out.append(UInt8((len >> 8) & 0xFF))
        out.append(UInt8(len & 0xFF))
        out.append(payload)
        return out
    }

    public static func makeJSON(
        command: A1Command,
        sequence: UInt8,
        body: [String: Any],
        frameType: A1FrameType = .request
    ) throws -> Data {
        let payload = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        return A1Frame(
            frameType: frameType.rawValue,
            command: command.rawValue,
            sequence: sequence,
            payload: payload
        ).encode()
    }

    public func jsonObject() -> [String: Any]? {
        guard let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
            return nil
        }
        return obj
    }
}

// MARK: - Cross-ATT Reassembler

public final class A1FrameReassembler {
    private var buffer = Data()

    public init() {}

    public func reset() {
        buffer.removeAll(keepingCapacity: true)
    }

    /// Feeds raw BLE notification bytes and returns all completed application frames.
    public func append(_ chunk: Data) -> [A1Frame] {
        buffer.append(chunk)
        var frames: [A1Frame] = []

        while buffer.count >= 8 {
            let first = buffer[buffer.startIndex]
            guard first == A1FrameType.response.rawValue
                || first == A1FrameType.request.rawValue
                || first == A1FrameType.notify.rawValue else {
                buffer.removeFirst()
                continue
            }

            let base = buffer.startIndex
            let cmd = (UInt16(buffer[base + 1]) << 8) | UInt16(buffer[base + 2])
            let seq = buffer[base + 3]
            let payloadLen =
                (UInt32(buffer[base + 4]) << 24)
                | (UInt32(buffer[base + 5]) << 16)
                | (UInt32(buffer[base + 6]) << 8)
                | UInt32(buffer[base + 7])

            // Sanity guard against corrupted length (> 8 MB is impossible for a single BLE frame)
            if payloadLen > 8 * 1024 * 1024 {
                buffer.removeFirst()
                continue
            }

            let totalLen = 8 + Int(payloadLen)
            if buffer.count < totalLen {
                break
            }

            let payload = Data(buffer[(base + 8)..<(base + totalLen)])
            buffer.removeFirst(totalLen)
            frames.append(A1Frame(frameType: first, command: cmd, sequence: seq, payload: payload))
        }

        return frames
    }
}

// MARK: - Binary Payload Parsers

public struct A1RecordingEntry: Codable, Sendable {
    public let fid: UInt32
    public let flag: UInt16
    public let durationSeconds: UInt16

    public var timestampDate: Date {
        Date(timeIntervalSince1970: TimeInterval(fid))
    }
}

public struct A1FileBlock: Sendable {
    public let fid: UInt32
    public let blockNumber: UInt32
    public let data: Data
}

public struct A1StreamHeader: Sendable {
    public let fid: UInt32
    public let fileVersion: String
    public let streamType: Int
    public let frameBytes: Int
    public let sampleRate: Int
    public let rawAttrs: String
    public let rawJSONString: String
}

public struct A1StreamPacket: Sendable {
    public let fid: UInt32
    /// Sequence index of the LAST frame in this packet (device increments by frameCount per packet).
    public let endSequence: UInt32
    /// Sequence index of the FIRST frame in this packet.
    public let firstSequence: UInt32
    public let frameBytes: Int
    /// Individual raw fixed-size records (each length == frameBytes).
    public let records: [Data]
    /// Raw Opus packets stripped of 4-byte prefix if applicable.
    public let opusPackets: [Data]
}

public enum A1ProtocolError: Error, LocalizedError {
    case shortPayload(String)
    case nonOKStatus(code: Int, message: String)
    case invalidHeader(String)
    case sizeMismatch(expected: Int, actual: Int)
    case transferCancelled(String)

    public var errorDescription: String? {
        switch self {
        case .shortPayload(let m): return "Short payload: \(m)"
        case .nonOKStatus(let c, let m): return "Device error code \(c): \(m)"
        case .invalidHeader(let m): return "Invalid header: \(m)"
        case .sizeMismatch(let e, let a): return "Size mismatch: expected \(e), got \(a)"
        case .transferCancelled(let m): return "Transfer cancelled: \(m)"
        }
    }
}

public enum A1Parsers {
    public static func readUInt16BE(_ data: Data, at offset: Int) -> UInt16 {
        let i = data.startIndex + offset
        return (UInt16(data[i]) << 8) | UInt16(data[i + 1])
    }

    public static func readUInt32BE(_ data: Data, at offset: Int) -> UInt32 {
        let i = data.startIndex + offset
        return (UInt32(data[i]) << 24)
            | (UInt32(data[i + 1]) << 16)
            | (UInt32(data[i + 2]) << 8)
            | UInt32(data[i + 3])
    }

    public static func readUInt16LE(_ data: Data, at offset: Int) -> UInt16 {
        let i = data.startIndex + offset
        return UInt16(data[i]) | (UInt16(data[i + 1]) << 8)
    }

    public static func readUInt32LE(_ data: Data, at offset: Int) -> UInt32 {
        let i = data.startIndex + offset
        return UInt32(data[i])
            | (UInt32(data[i + 1]) << 8)
            | (UInt32(data[i + 2]) << 16)
            | (UInt32(data[i + 3]) << 24)
    }

    public static func parseFileIndex(_ payload: Data) throws -> [A1RecordingEntry] {
        guard payload.count >= 4 else {
            throw A1ProtocolError.shortPayload("file index \(payload.count)B < 4B")
        }
        let code = Int(readUInt16BE(payload, at: 0))
        let count = Int(readUInt16BE(payload, at: 2))
        guard code == 200 else {
            throw A1ProtocolError.nonOKStatus(code: code, message: "getFileList")
        }
        var entries: [A1RecordingEntry] = []
        entries.reserveCapacity(count)
        for idx in 0..<count {
            let off = 4 + idx * 8
            guard off + 8 <= payload.count else {
                throw A1ProtocolError.shortPayload("file index entry \(idx + 1)/\(count)")
            }
            let flag = readUInt16BE(payload, at: off)
            let fid = readUInt32BE(payload, at: off + 2)
            let duration = readUInt16BE(payload, at: off + 6)
            entries.append(A1RecordingEntry(fid: fid, flag: flag, durationSeconds: duration))
        }
        return entries
    }

    public static func parseFileBlock(_ payload: Data) throws -> A1FileBlock {
        guard payload.count >= 16 else {
            throw A1ProtocolError.shortPayload("file block \(payload.count)B < 16B")
        }
        let fid = readUInt32BE(payload, at: 2)
        let blockNumber = readUInt32BE(payload, at: 8)
        let blockLen = Int(readUInt32BE(payload, at: 12))
        guard 16 + blockLen <= payload.count else {
            throw A1ProtocolError.sizeMismatch(expected: blockLen, actual: payload.count - 16)
        }
        let start = payload.startIndex + 16
        let blockData = Data(payload[start..<(start + blockLen)])
        return A1FileBlock(fid: fid, blockNumber: blockNumber, data: blockData)
    }

    /// Parses 0x0116 stream header JSON.
    public static func parseStreamHeader(_ payload: Data) throws -> A1StreamHeader {
        guard let json = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
            throw A1ProtocolError.invalidHeader("0x0116 not valid JSON")
        }
        let fidVal: UInt32
        if let n = json["fid"] as? NSNumber {
            fidVal = n.uint32Value
        } else if let s = json["fid"] as? String, let u = UInt32(s) {
            fidVal = u
        } else {
            fidVal = 0
        }
        let fileVer = (json["file_ver"] as? String) ?? "unknown"
        let streamType = (json["stream_type"] as? NSNumber)?.intValue ?? 0
        let attrs = (json["attrs"] as? String) ?? ""
        let parts = attrs.split(separator: "@").map(String.init)
        // Real A1 Lite format: "audio@opus@16000@84@1@16@32000@4" -> sampleRate=parts[2], frameBytes=parts[3]
        let sampleRate = (parts.count > 2 ? Int(parts[2]) : nil)
            ?? (parts.count > 1 ? Int(parts[1]) : nil)
            ?? 16000
        let frameBytes = parts.count > 3 ? (Int(parts[3]) ?? 84) : 84
        let rawJSONString = String(data: payload, encoding: .utf8) ?? "{}"
        return A1StreamHeader(
            fid: fidVal,
            fileVersion: fileVer,
            streamType: streamType,
            frameBytes: frameBytes,
            sampleRate: sampleRate,
            rawAttrs: attrs,
            rawJSONString: rawJSONString
        )
    }

    /// Parses 0x0117 real-time audio packet (supports combined multi-frame packets).
    public static func parseStreamPacket(_ payload: Data, frameBytes: Int) throws -> A1StreamPacket {
        guard payload.count >= 28 else {
            throw A1ProtocolError.shortPayload("0x0117 packet \(payload.count)B < 28B")
        }
        let fid = readUInt32BE(payload, at: 4)
        let endSeq = readUInt32BE(payload, at: 16)
        let size = Int(readUInt32BE(payload, at: 20))
        guard size > 0, 28 + size <= payload.count else {
            throw A1ProtocolError.sizeMismatch(expected: size, actual: max(0, payload.count - 28))
        }
        let effFrameBytes = frameBytes > 0 ? frameBytes : size
        let count = max(1, size / effFrameBytes)
        let firstSeq = endSeq >= UInt32(count) ? (endSeq - UInt32(count) + 1) : 0

        var records: [Data] = []
        var opusPackets: [Data] = []
        records.reserveCapacity(count)
        opusPackets.reserveCapacity(count)

        let base = payload.startIndex + 28
        if size % effFrameBytes == 0 {
            var offset = 0
            while offset + effFrameBytes <= size {
                let rec = Data(payload[(base + offset)..<(base + offset + effFrameBytes)])
                records.append(rec)
                opusPackets.append(stripRecordPrefixIfPresent(rec))
                offset += effFrameBytes
            }
        } else {
            let raw = Data(payload[base..<(base + size)])
            records.append(raw)
            opusPackets.append(stripRecordPrefixIfPresent(raw))
        }

        return A1StreamPacket(
            fid: fid,
            endSequence: endSeq,
            firstSequence: firstSeq,
            frameBytes: effFrameBytes,
            records: records,
            opusPackets: opusPackets
        )
    }

    /// Strips the 4-byte A1 fixed-frame prefix ([0x00|0xC0, 0x00, 0x00, 0x00]) when present.
    public static func stripRecordPrefixIfPresent(_ record: Data) -> Data {
        guard record.count > 4 else { return record }
        let b0 = record[record.startIndex]
        let b1 = record[record.startIndex + 1]
        let b2 = record[record.startIndex + 2]
        let b3 = record[record.startIndex + 3]
        if b1 == 0 && b2 == 0 && b3 == 0 && (b0 & 0x3F) == 0 {
            return Data(record[(record.startIndex + 4)...])
        }
        return record
    }

    public static func findExpectedFileSize(in value: Any) -> Int? {
        if let dict = value as? [String: Any] {
            for key in ["size", "file_size", "fileSize", "total_size", "totalSize"] {
                if let n = dict[key] as? NSNumber {
                    return n.intValue
                }
                if let s = dict[key] as? String, let v = Int(s) {
                    return v
                }
            }
            for child in dict.values {
                if let found = findExpectedFileSize(in: child) {
                    return found
                }
            }
        } else if let arr = value as? [Any] {
            for child in arr {
                if let found = findExpectedFileSize(in: child) {
                    return found
                }
            }
        }
        return nil
    }
}
