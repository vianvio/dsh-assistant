import Foundation
import AudioToolbox

public enum A1AudioError: Error, LocalizedError {
    case converterCreationFailed(OSStatus)
    case decodeFailed(OSStatus)

    public var errorDescription: String? {
        switch self {
        case .converterCreationFailed(let s): return "AudioConverterNew failed: OSStatus \(s)"
        case .decodeFailed(let s): return "AudioConverterFillComplexBuffer failed: OSStatus \(s)"
        }
    }
}

/// Pure Apple-native Opus -> 16-bit signed LE mono PCM decoder using AudioToolbox.
/// Works identically on macOS 13+ and iOS 16+ with ZERO third-party dependencies (no ffmpeg/libopus).
public final class A1OpusDecoder {
    private var converter: AudioConverterRef?
    public let outputSampleRate: Double
    public let channels: UInt32 = 1

    public init(outputSampleRate: Double = 16000) throws {
        self.outputSampleRate = outputSampleRate

        // Opus RFC 6716 always uses a 48 kHz internal clock; 20 ms frame = 960 samples @ 48 kHz.
        var inDesc = AudioStreamBasicDescription(
            mSampleRate: 48000,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: 960,
            mBytesPerFrame: 0,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 0,
            mReserved: 0
        )

        var outDesc = AudioStreamBasicDescription(
            mSampleRate: outputSampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )

        var conv: AudioConverterRef?
        let status = AudioConverterNew(&inDesc, &outDesc, &conv)
        guard status == noErr, let created = conv else {
            throw A1AudioError.converterCreationFailed(status)
        }
        self.converter = created
    }

    deinit {
        if let conv = converter {
            AudioConverterDispose(conv)
        }
    }

    private static let kNeedMoreInput: OSStatus = 0x6E6F6461 // 'noda' — tells AudioConverter "pause, not permanent EOF"

    /// Decodes a single raw Opus packet (typically 20 ms) into 16-bit signed little-endian mono PCM bytes.
    public func decode(opusPacket: Data) throws -> Data {
        guard let conv = converter, !opusPacket.isEmpty else { return Data() }

        final class InputBox {
            let packet: Data
            var consumed = false
            var packetDesc = AudioStreamPacketDescription()
            init(_ p: Data) { self.packet = p }
        }

        let box = InputBox(opusPacket)
        // 20 ms at outputSampleRate (e.g. 320 frames @ 16 kHz); allocate 60 ms headroom
        let maxFrames = UInt32(ceil(outputSampleRate * 0.06))
        var pcm = Data(count: Int(maxFrames) * 2)
        var ioOutputPackets: UInt32 = maxFrames

        let status: OSStatus = pcm.withUnsafeMutableBytes { outRaw in
            var bufferList = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: 1,
                    mDataByteSize: UInt32(outRaw.count),
                    mData: outRaw.baseAddress
                )
            )

            let userData = Unmanaged.passUnretained(box).toOpaque()
            let callback: AudioConverterComplexInputDataProc = { _, ioNumberDataPackets, ioData, outDataPacketDescription, inUserData in
                guard let ptr = inUserData else {
                    ioNumberDataPackets.pointee = 0
                    return A1OpusDecoder.kNeedMoreInput
                }
                let input = Unmanaged<InputBox>.fromOpaque(ptr).takeUnretainedValue()
                if input.consumed {
                    ioNumberDataPackets.pointee = 0
                    return A1OpusDecoder.kNeedMoreInput
                }
                input.consumed = true
                ioNumberDataPackets.pointee = 1

                let nsData = input.packet as NSData
                ioData.pointee.mNumberBuffers = 1
                ioData.pointee.mBuffers.mNumberChannels = 1
                ioData.pointee.mBuffers.mDataByteSize = UInt32(input.packet.count)
                ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: nsData.bytes)

                if let outDescPtr = outDataPacketDescription {
                    input.packetDesc = AudioStreamPacketDescription(
                        mStartOffset: 0,
                        mVariableFramesInPacket: 0,
                        mDataByteSize: UInt32(input.packet.count)
                    )
                    withUnsafeMutablePointer(to: &input.packetDesc) { descPtr in
                        outDescPtr.pointee = descPtr
                    }
                }
                return noErr
            }

            return AudioConverterFillComplexBuffer(
                conv,
                callback,
                userData,
                &ioOutputPackets,
                &bufferList,
                nil
            )
        }

        guard status == noErr || status == A1OpusDecoder.kNeedMoreInput else {
            throw A1AudioError.decodeFailed(status)
        }

        let producedBytes = Int(ioOutputPackets) * 2
        pcm.count = min(producedBytes, pcm.count)
        return pcm
    }

    public func reset() {
        if let conv = converter {
            AudioConverterReset(conv)
        }
    }
}

/// Incremental WAV writer (16-bit signed LE mono PCM). Updates RIFF/data sizes on finalize().
public final class StreamingWavWriter {
    private let handle: FileHandle
    private let sampleRate: UInt32
    private var dataBytes: UInt32 = 0
    private var finalized = false
    public let url: URL

    public init(url: URL, sampleRate: UInt32 = 16000) throws {
        self.url = url
        self.sampleRate = sampleRate
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.handle = try FileHandle(forWritingTo: url)
        try handle.write(contentsOf: Self.makeHeader(sampleRate: sampleRate, dataBytes: 0))
    }

    public func appendPCM(_ pcm: Data) throws {
        guard !finalized, !pcm.isEmpty else { return }
        try handle.write(contentsOf: pcm)
        dataBytes &+= UInt32(pcm.count)
    }

    public func finalize() throws {
        guard !finalized else { return }
        finalized = true
        try handle.seek(toOffset: 0)
        try handle.write(contentsOf: Self.makeHeader(sampleRate: sampleRate, dataBytes: dataBytes))
        try handle.synchronize()
        try handle.close()
    }

    deinit {
        try? finalize()
    }

    public static func makeHeader(sampleRate: UInt32, dataBytes: UInt32, channels: UInt16 = 1, bitsPerSample: UInt16 = 16) -> Data {
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        var d = Data(capacity: 44)
        d.append(contentsOf: "RIFF".utf8)
        appendLE(&d, UInt32(36) &+ dataBytes)
        d.append(contentsOf: "WAVE".utf8)
        d.append(contentsOf: "fmt ".utf8)
        appendLE(&d, UInt32(16)) // PCM chunk size
        appendLE(&d, UInt16(1))  // PCM format
        appendLE(&d, channels)
        appendLE(&d, sampleRate)
        appendLE(&d, byteRate)
        appendLE(&d, blockAlign)
        appendLE(&d, bitsPerSample)
        d.append(contentsOf: "data".utf8)
        appendLE(&d, dataBytes)
        return d
    }

    private static func appendLE<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
        var v = value.littleEndian
        withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
    }
}
