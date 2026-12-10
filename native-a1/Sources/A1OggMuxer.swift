import Foundation

public enum A1OggError: Error, LocalizedError {
    case invalidContainer(String)
    case unexpectedPrefix(frame: Int, hex: String)
    case fileAlreadyExists(URL)

    public var errorDescription: String? {
        switch self {
        case .invalidContainer(let m): return "Invalid DTYJ/BABA container: \(m)"
        case .unexpectedPrefix(let f, let h): return "Unexpected record prefix at frame \(f): \(h)"
        case .fileAlreadyExists(let u): return "Refusing to overwrite existing file: \(u.path)"
        }
    }
}

public struct DTYJContainer: Sendable {
    public let version: String
    public let sampleRate: UInt32
    public let recordSize: Int
    public let opusPackets: [Data]
    public let durationSeconds: Double
}

public enum A1OggMuxer {
    private static let crcTable: [UInt32] = {
        var table = [UInt32](repeating: 0, count: 256)
        let poly: UInt32 = 0x04C11DB7
        for i in 0..<256 {
            var r = UInt32(i) << 24
            for _ in 0..<8 {
                if (r & 0x80000000) != 0 {
                    r = (r << 1) ^ poly
                } else {
                    r <<= 1
                }
            }
            table[i] = r
        }
        return table
    }()

    public static func oggCRC(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0
        for b in data {
            let idx = Int(((crc >> 24) ^ UInt32(b)) & 0xFF)
            crc = (crc << 8) ^ crcTable[idx]
        }
        return crc
    }

    public static func makePage(
        packet: Data,
        headerType: UInt8,
        granule: UInt64,
        serial: UInt32,
        sequence: UInt32
    ) -> Data {
        var segments: [UInt8] = []
        var remaining = packet.count
        while remaining >= 255 {
            segments.append(255)
            remaining -= 255
        }
        segments.append(UInt8(remaining))

        var page = Data(capacity: 27 + segments.count + packet.count)
        page.append(contentsOf: [0x4F, 0x67, 0x67, 0x53, 0x00]) // "OggS\0"
        page.append(headerType)
        appendLE(&page, granule)
        appendLE(&page, serial)
        appendLE(&page, sequence)
        appendLE(&page, UInt32(0)) // CRC placeholder
        page.append(UInt8(segments.count))
        page.append(contentsOf: segments)
        page.append(packet)

        let crc = oggCRC(page)
        page[22] = UInt8(crc & 0xFF)
        page[23] = UInt8((crc >> 8) & 0xFF)
        page[24] = UInt8((crc >> 16) & 0xFF)
        page[25] = UInt8((crc >> 24) & 0xFF)
        return page
    }

    public static func makeOpusHead(sampleRate: UInt32, channels: UInt8 = 1) -> Data {
        var d = Data("OpusHead".utf8)
        d.append(1) // version
        d.append(channels)
        appendLE(&d, UInt16(0)) // pre-skip
        appendLE(&d, sampleRate)
        appendLE(&d, UInt16(0)) // output gain
        d.append(0) // channel mapping family
        return d
    }

    public static func makeOpusTags(vendor: String) -> Data {
        let vendorBytes = Data(vendor.utf8)
        var d = Data("OpusTags".utf8)
        appendLE(&d, UInt32(vendorBytes.count))
        d.append(vendorBytes)
        appendLE(&d, UInt32(0)) // user comment list length
        return d
    }

    public static func parseDTYJ(_ container: Data) throws -> DTYJContainer {
        guard container.count >= 32,
              container.prefix(4) == Data("BABA".utf8),
              container.subdata(in: 8..<12) == Data("DTYJ".utf8) else {
            throw A1OggError.invalidContainer("missing BABA/DTYJ header")
        }

        let declaredTotal = Int(A1Parsers.readUInt32LE(container, at: 4))
        if declaredTotal != container.count - 8 {
            throw A1OggError.invalidContainer("size mismatch declared=\(declaredTotal) actual=\(container.count - 8)")
        }

        guard let fmtRange = container.range(of: Data("fmt ".utf8), in: 12..<container.count),
              let dataRange = container.range(of: Data("data".utf8), in: (fmtRange.lowerBound + 4)..<container.count) else {
            throw A1OggError.invalidContainer("fmt/data chunks not found")
        }

        let version = String(data: container.subdata(in: 16..<20), encoding: .ascii) ?? "v1"
        let sampleRate = A1Parsers.readUInt32LE(container, at: fmtRange.lowerBound + 12)
        let recordSize = Int(A1Parsers.readUInt16LE(container, at: fmtRange.lowerBound + 24))
        let dataSize = Int(A1Parsers.readUInt32LE(container, at: dataRange.lowerBound + 4))
        let recordsOffset = dataRange.lowerBound + 12

        guard recordSize > 4,
              recordsOffset + dataSize <= container.count,
              dataSize % recordSize == 0 else {
            throw A1OggError.invalidContainer("invalid fixed-frame region size=\(dataSize) recordSize=\(recordSize)")
        }

        var packets: [Data] = []
        let count = dataSize / recordSize
        packets.reserveCapacity(count)

        for i in 0..<count {
            let start = recordsOffset + i * recordSize
            let p0 = container[start]
            let p1 = container[start + 1]
            let p2 = container[start + 2]
            let p3 = container[start + 3]
            if p1 != 0 || p2 != 0 || p3 != 0 || (p0 & 0x3F) != 0 {
                let hex = String(format: "%02x%02x%02x%02x", p0, p1, p2, p3)
                throw A1OggError.unexpectedPrefix(frame: i, hex: hex)
            }
            packets.append(container.subdata(in: (start + 4)..<(start + recordSize)))
        }

        return DTYJContainer(
            version: version,
            sampleRate: sampleRate,
            recordSize: recordSize,
            opusPackets: packets,
            durationSeconds: Double(packets.count) * 0.02
        )
    }

    public static func convertDTYJToOgg(_ container: Data, serial: UInt32 = 0xA1D1A1D1) throws -> (ogg: Data, parsed: DTYJContainer) {
        let parsed = try parseDTYJ(container)
        var out = Data(capacity: container.count + parsed.opusPackets.count * 32)
        out.append(makePage(packet: makeOpusHead(sampleRate: parsed.sampleRate), headerType: 0x02, granule: 0, serial: serial, sequence: 0))
        out.append(makePage(packet: makeOpusTags(vendor: "a1sync/\(parsed.version)"), headerType: 0x00, granule: 0, serial: serial, sequence: 1))

        var granule: UInt64 = 0
        for (idx, pkt) in parsed.opusPackets.enumerated() {
            granule += 960 // 20 ms frame @ 48 kHz Opus granule clock
            let isLast = (idx == parsed.opusPackets.count - 1)
            out.append(makePage(
                packet: pkt,
                headerType: isLast ? 0x04 : 0x00,
                granule: granule,
                serial: serial,
                sequence: UInt32(idx + 2)
            ))
        }
        return (out, parsed)
    }

    private static func appendLE<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
        var v = value.littleEndian
        withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
    }
}

/// Incremental real-time Ogg/Opus writer: writes valid Ogg pages to disk packet-by-packet as 0x0117 frames arrive.
public final class StreamingOggWriter {
    private let handle: FileHandle
    private let serial: UInt32
    private var sequence: UInt32 = 0
    private var granule: UInt64 = 0
    private var pendingPacket: Data?
    private var finalized = false
    public private(set) var packetCount: Int = 0
    public let url: URL

    public init(url: URL, sampleRate: UInt32 = 16000, serial: UInt32 = 0xA1D1A1D1, vendor: String = "a1sync-live") throws {
        self.url = url
        self.serial = serial
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.handle = try FileHandle(forWritingTo: url)

        let headPage = A1OggMuxer.makePage(
            packet: A1OggMuxer.makeOpusHead(sampleRate: sampleRate),
            headerType: 0x02,
            granule: 0,
            serial: serial,
            sequence: 0
        )
        let tagsPage = A1OggMuxer.makePage(
            packet: A1OggMuxer.makeOpusTags(vendor: vendor),
            headerType: 0x00,
            granule: 0,
            serial: serial,
            sequence: 1
        )
        sequence = 2
        try handle.write(contentsOf: headPage)
        try handle.write(contentsOf: tagsPage)
    }

    /// Buffers 1 packet ahead so `finalize()` can mark the true last packet with EOS (0x04).
    public func appendOpusPacket(_ packet: Data) throws {
        guard !finalized else { return }
        if let prev = pendingPacket {
            granule += 960
            let page = A1OggMuxer.makePage(
                packet: prev,
                headerType: 0x00,
                granule: granule,
                serial: serial,
                sequence: sequence
            )
            sequence &+= 1
            try handle.write(contentsOf: page)
        }
        pendingPacket = packet
        packetCount += 1
    }

    public func finalize() throws {
        guard !finalized else { return }
        finalized = true
        if let last = pendingPacket {
            granule += 960
            let page = A1OggMuxer.makePage(
                packet: last,
                headerType: 0x04,
                granule: granule,
                serial: serial,
                sequence: sequence
            )
            sequence &+= 1
            try handle.write(contentsOf: page)
            pendingPacket = nil
        }
        try handle.synchronize()
        try handle.close()
    }

    deinit {
        try? finalize()
    }
}
