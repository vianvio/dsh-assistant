import Foundation
import CoreAudio

public struct MacSystemAudioStatus: Sendable {
    public let supported: Bool
    public let active: Bool
    public let detail: String?
    public let fallbackReason: String?

    public init(supported: Bool, active: Bool, detail: String? = nil, fallbackReason: String? = nil) {
        self.supported = supported
        self.active = active
        self.detail = detail
        self.fallbackReason = fallbackReason
    }
}

/// macOS 14.2+ Core Audio Process Tap system-audio loopback capturer.
/// Captures all system output audio (excluding our own PID), resamples to 16kHz mono Float32,
/// and feeds `ringBuffer`. On macOS < 14.2 or missing System Audio Recording TCC permission,
/// degrades gracefully and non-blockingly so Built-in Mic capture always proceeds.
public final class MacSystemAudioLoopback {
    public let ringBuffer: MacPcmRingBuffer
    public var logHandler: ((String) -> Void)?

    private let lock = NSLock()
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var currentStatus: MacSystemAudioStatus

    public init(ringBuffer: MacPcmRingBuffer = MacPcmRingBuffer(capacitySamples: 16000 * 4)) {
        self.ringBuffer = ringBuffer
        if #available(macOS 14.2, *) {
            self.currentStatus = MacSystemAudioStatus(supported: true, active: false, detail: "系统音频回环就绪")
        } else {
            self.currentStatus = MacSystemAudioStatus(
                supported: false,
                active: false,
                detail: "当前 macOS 版本低于 14.2，仅使用 Mac 内置麦克风收音",
                fallbackReason: "macos_version_unsupported"
            )
        }
    }

    deinit {
        stop()
    }

    public var status: MacSystemAudioStatus {
        lock.lock()
        defer { lock.unlock() }
        return currentStatus
    }

    public func start() -> MacSystemAudioStatus {
        lock.lock()
        defer { lock.unlock() }
        if currentStatus.active { return currentStatus }

        guard #available(macOS 14.2, *) else {
            currentStatus = MacSystemAudioStatus(
                supported: false,
                active: false,
                detail: "当前 macOS 版本低于 14.2，自动降级为纯内置麦克风收音",
                fallbackReason: "macos_version_unsupported"
            )
            return currentStatus
        }

        return startProcessTapLocked()
    }

    public func stop() {
        lock.lock()
        defer { lock.unlock() }
        teardownLocked()
        ringBuffer.clear()
        if #available(macOS 14.2, *) {
            currentStatus = MacSystemAudioStatus(supported: true, active: false, detail: nil, fallbackReason: nil)
        }
    }

    @available(macOS 14.2, *)
    private func startProcessTapLocked() -> MacSystemAudioStatus {
        teardownLocked()
        ringBuffer.clear()

        // Exclude our own PID from the global stereo tap to prevent any self-feedback
        var excludeList: [AudioObjectID] = []
        if let selfObj = translatePIDToProcessObject(pid: ProcessInfo.processInfo.processIdentifier),
           selfObj != kAudioObjectUnknown {
            excludeList.append(selfObj)
        }

        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludeList)
        tapDesc.name = "DSHAssistantSystemTap"
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        let tapErr = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard tapErr == noErr, createdTapID != kAudioObjectUnknown else {
            logHandler?("[mac-audio] Process Tap creation unavailable (status=\(tapErr)); falling back to built-in mic only")
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: "系统音频回环未授权或暂不可用，已自动使用 Mac 内置麦克风收音（可在系统设置 → 隐私与安全性 → 录屏与系统录音中授权）",
                fallbackReason: "process_tap_failed_\(tapErr)"
            )
            return currentStatus
        }
        self.tapID = createdTapID

        guard let tapUID = queryTapUID(tapID: createdTapID) else {
            teardownLocked()
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: "系统音频回环初始化失败，已自动降级为纯内置麦克风收音",
                fallbackReason: "tap_uid_unavailable"
            )
            return currentStatus
        }

        let aggUID = "io.github.dsh-assistant.tap.\(UUID().uuidString)"
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "DSHAssistantSystemTapAggregate",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: tapUID,
                    kAudioSubTapDriftCompensationKey: true,
                ] as [String: Any],
            ],
        ]

        var createdAggID: AudioObjectID = kAudioObjectUnknown
        let aggErr = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &createdAggID)
        guard aggErr == noErr, createdAggID != kAudioObjectUnknown else {
            logHandler?("[mac-audio] Aggregate device creation failed (status=\(aggErr)); falling back to built-in mic only")
            teardownLocked()
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: "系统音频回环暂不可用，已自动使用 Mac 内置麦克风收音",
                fallbackReason: "aggregate_create_failed_\(aggErr)"
            )
            return currentStatus
        }
        self.aggregateID = createdAggID

        let tapSampleRate = MacAudioDeviceSelector.queryNominalSampleRate(deviceID: createdAggID) ?? 48000
        let tapChannels = max(1, MacAudioDeviceSelector.queryInputChannelCount(deviceID: createdAggID))
        let buffer = self.ringBuffer

        var createdProcID: AudioDeviceIOProcID?
        let ioErr = AudioDeviceCreateIOProcIDWithBlock(&createdProcID, createdAggID, nil) { _, inInputData, _, _, _ in
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard !abl.isEmpty else { return }

            // Handle both interleaved and non-interleaved float32 tap buffers safely
            if abl.count == 1, let mData = abl[0].mData, abl[0].mDataByteSize > 0 {
                let ch = max(1, Int(abl[0].mNumberChannels))
                let floatCount = Int(abl[0].mDataByteSize) / MemoryLayout<Float>.size
                guard floatCount >= ch else { return }
                let ptr = mData.assumingMemoryBound(to: Float.self)
                let arr = Array(UnsafeBufferPointer(start: ptr, count: floatCount))
                let mono16k = MacAudioMixer.downmixAndResampleTo16kMono(
                    interleaved: arr,
                    channels: ch,
                    inputSampleRate: tapSampleRate,
                    targetSampleRate: 16000
                )
                buffer.write(mono16k)
            } else {
                // Non-interleaved: average across all channel buffers
                var frameCount = 0
                for b in abl where b.mData != nil && b.mDataByteSize > 0 {
                    let c = Int(b.mDataByteSize) / MemoryLayout<Float>.size
                    if frameCount == 0 || c < frameCount { frameCount = c }
                }
                guard frameCount > 0 else { return }
                var mono = [Float](repeating: 0, count: frameCount)
                var validBuffers = 0
                for b in abl {
                    guard let mData = b.mData, b.mDataByteSize > 0 else { continue }
                    let ptr = mData.assumingMemoryBound(to: Float.self)
                    for i in 0..<frameCount {
                        mono[i] += ptr[i]
                    }
                    validBuffers += 1
                }
                guard validBuffers > 0 else { return }
                let inv = 1.0 / Float(validBuffers)
                for i in 0..<frameCount { mono[i] *= inv }
                let mono16k = MacAudioMixer.downmixAndResampleTo16kMono(
                    interleaved: mono,
                    channels: 1,
                    inputSampleRate: tapSampleRate,
                    targetSampleRate: 16000
                )
                buffer.write(mono16k)
            }
        }

        guard ioErr == noErr, let procID = createdProcID else {
            logHandler?("[mac-audio] AudioDeviceCreateIOProcIDWithBlock failed (status=\(ioErr))")
            teardownLocked()
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: "系统音频回环启动失败，已自动降级为纯内置麦克风收音",
                fallbackReason: "ioproc_failed_\(ioErr)"
            )
            return currentStatus
        }
        self.ioProcID = procID

        let startErr = AudioDeviceStart(createdAggID, procID)
        guard startErr == noErr else {
            logHandler?("[mac-audio] AudioDeviceStart on tap aggregate failed (status=\(startErr))")
            teardownLocked()
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: "系统音频回环未授权或暂不可用，已自动使用 Mac 内置麦克风收音",
                fallbackReason: "tap_start_failed_\(startErr)"
            )
            return currentStatus
        }

        logHandler?("[mac-audio] Process Tap active (sr=\(Int(tapSampleRate))Hz ch=\(tapChannels))")
        currentStatus = MacSystemAudioStatus(
            supported: true,
            active: true,
            detail: "系统音频回环运行中",
            fallbackReason: nil
        )
        return currentStatus
    }

    private func teardownLocked() {
        if let procID = ioProcID, aggregateID != kAudioObjectUnknown {
            _ = AudioDeviceStop(aggregateID, procID)
            _ = AudioDeviceDestroyIOProcID(aggregateID, procID)
            ioProcID = nil
        }
        if aggregateID != kAudioObjectUnknown {
            _ = AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = kAudioObjectUnknown
        }
        if #available(macOS 14.2, *) {
            if tapID != kAudioObjectUnknown {
                _ = AudioHardwareDestroyProcessTap(tapID)
                tapID = kAudioObjectUnknown
            }
        }
    }

    @available(macOS 14.2, *)
    private func translatePIDToProcessObject(pid: pid_t) -> AudioObjectID? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var pidVal = pid
        var objID: AudioObjectID = kAudioObjectUnknown
        var outSize = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            UInt32(MemoryLayout<pid_t>.size),
            &pidVal,
            &outSize,
            &objID
        )
        return status == noErr ? objID : nil
    }

    @available(macOS 14.2, *)
    private func queryTapUID(tapID: AudioObjectID) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(tapID, &addr, 0, nil, &size, &cfStr) == noErr,
              let unwrapped = cfStr?.takeRetainedValue() else {
            return nil
        }
        return unwrapped as String
    }
}
