import Foundation
import AppKit
import CoreAudio

public struct MacSystemAudioStatus: Sendable {
    public let supported: Bool
    public let active: Bool
    public let detail: String?
    public let fallbackReason: String?
    public let excludeMusicApps: Bool
    public let excludedApps: [String]
    public let excludedProcessCount: Int

    public init(
        supported: Bool,
        active: Bool,
        detail: String? = nil,
        fallbackReason: String? = nil,
        excludeMusicApps: Bool = true,
        excludedApps: [String] = [],
        excludedProcessCount: Int = 0
    ) {
        self.supported = supported
        self.active = active
        self.detail = detail
        self.fallbackReason = fallbackReason
        self.excludeMusicApps = excludeMusicApps
        self.excludedApps = excludedApps
        self.excludedProcessCount = excludedProcessCount
    }
}

/// macOS 14.2+ Core Audio Process Tap system-audio loopback capturer.
/// Captures all system output audio (excluding our own PID and configured music-player processes),
/// resamples to 16kHz mono Float32, and feeds `ringBuffer`. Dynamically watches CoreAudio process list
/// so newly launched music players are excluded without interrupting meeting capture.
public final class MacSystemAudioLoopback {
    public let ringBuffer: MacPcmRingBuffer
    public var logHandler: ((String) -> Void)?
    public var onFilterStatusChanged: ((MacSystemAudioStatus) -> Void)?

    private let lock = NSLock()
    private let refreshQueue = DispatchQueue(label: "io.github.dsh-assistant.mac-audio.tap-filter", qos: .utility)
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var processListListenerBlock: AudioObjectPropertyListenerBlock?
    private var excludeMusicAppsEnabled: Bool = true
    private var excludedBlacklist: [String] = MacSystemAudioProcessFilter.defaultExcludedBundleIds
    private var activeExcludedProcessObjectIDs: Set<AudioObjectID> = []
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

    public func updateProcessFilter(enabled: Bool, blacklist: [String]?) -> MacSystemAudioStatus {
        lock.lock()
        let prevEnabled = excludeMusicAppsEnabled
        let prevList = excludedBlacklist
        excludeMusicAppsEnabled = enabled
        if let list = blacklist {
            excludedBlacklist = MacSystemAudioProcessFilter.normalizeBlacklist(list)
        }
        let changed = (prevEnabled != excludeMusicAppsEnabled) || (prevList != excludedBlacklist)
        let isRunning = currentStatus.active
        if !isRunning {
            currentStatus = MacSystemAudioStatus(
                supported: currentStatus.supported,
                active: false,
                detail: currentStatus.detail,
                fallbackReason: currentStatus.fallbackReason,
                excludeMusicApps: excludeMusicAppsEnabled,
                excludedApps: [],
                excludedProcessCount: 0
            )
            let snap = currentStatus
            lock.unlock()
            return snap
        }
        if !changed {
            let snap = currentStatus
            lock.unlock()
            return snap
        }
        if #available(macOS 14.2, *) {
            let refreshed = startProcessTapLocked()
            lock.unlock()
            return refreshed
        } else {
            let snap = currentStatus
            lock.unlock()
            return snap
        }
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
                fallbackReason: "macos_version_unsupported",
                excludeMusicApps: excludeMusicAppsEnabled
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
            currentStatus = MacSystemAudioStatus(
                supported: true,
                active: false,
                detail: nil,
                fallbackReason: nil,
                excludeMusicApps: excludeMusicAppsEnabled,
                excludedApps: [],
                excludedProcessCount: 0
            )
        }
    }

    @available(macOS 14.2, *)
    private func collectExcludedAudioProcessesLocked() -> (objectIDs: [AudioObjectID], matchedApps: [String]) {
        var excludeList: [AudioObjectID] = []
        var seenObjIDs = Set<AudioObjectID>()
        if let selfObj = translatePIDToProcessObject(pid: ProcessInfo.processInfo.processIdentifier),
           selfObj != kAudioObjectUnknown {
            excludeList.append(selfObj)
            seenObjIDs.insert(selfObj)
        }
        guard excludeMusicAppsEnabled, !excludedBlacklist.isEmpty else {
            return (excludeList, [])
        }
        var matchedApps: [String] = []
        var seenLabels = Set<String>()
        for objID in enumerateAudioProcessObjects() {
            if seenObjIDs.contains(objID) { continue }
            let bid = queryProcessBundleID(processObjectID: objID)
            let pid = queryProcessPID(processObjectID: objID)
            let runningApp = pid.flatMap { NSRunningApplication(processIdentifier: $0) }
            let resolvedBid = (bid?.isEmpty == false ? bid : runningApp?.bundleIdentifier)
            let appName = runningApp?.localizedName
            if MacSystemAudioProcessFilter.shouldExcludeProcess(
                bundleId: resolvedBid,
                appName: appName,
                enabled: excludeMusicAppsEnabled,
                blacklist: excludedBlacklist
            ) {
                excludeList.append(objID)
                seenObjIDs.insert(objID)
                let label = (resolvedBid?.isEmpty == false ? resolvedBid! : (appName ?? "pid:\(pid ?? 0)"))
                if seenLabels.insert(label).inserted {
                    matchedApps.append(label)
                }
            }
        }
        return (excludeList, matchedApps)
    }

    @available(macOS 14.2, *)
    private func handleProcessListChanged() {
        var updatedStatus: MacSystemAudioStatus?
        lock.lock()
        if currentStatus.active {
            let (nextObjIDs, matchedApps) = collectExcludedAudioProcessesLocked()
            let nextSet = Set(nextObjIDs)
            if nextSet != activeExcludedProcessObjectIDs {
                logHandler?("[mac-audio] Audio process list changed; refreshing Process Tap exclusions (excluded=\(matchedApps.joined(separator: ",")))")
                updatedStatus = startProcessTapLocked()
            }
        }
        lock.unlock()
        if let st = updatedStatus {
            onFilterStatusChanged?(st)
        }
    }

    @available(macOS 14.2, *)
    private func startProcessTapLocked() -> MacSystemAudioStatus {
        teardownLocked()
        ringBuffer.clear()

        // Exclude our own PID + matched music player processes from the global stereo tap
        let (excludeList, matchedApps) = collectExcludedAudioProcessesLocked()
        activeExcludedProcessObjectIDs = Set(excludeList)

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

        installProcessListListenerLocked()
        let filterSummary = matchedApps.isEmpty ? "" : "（已排除音乐应用：\(matchedApps.joined(separator: ", "))）"
        logHandler?("[mac-audio] Process Tap active (sr=\(Int(tapSampleRate))Hz ch=\(tapChannels) excludedApps=\(matchedApps.count))")
        currentStatus = MacSystemAudioStatus(
            supported: true,
            active: true,
            detail: "系统音频回环运行中\(filterSummary)",
            fallbackReason: nil,
            excludeMusicApps: excludeMusicAppsEnabled,
            excludedApps: matchedApps,
            excludedProcessCount: matchedApps.count
        )
        return currentStatus
    }

    @available(macOS 14.2, *)
    private func installProcessListListenerLocked() {
        guard processListListenerBlock == nil else { return }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.handleProcessListChanged()
        }
        let status = AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            refreshQueue,
            block
        )
        if status == noErr {
            processListListenerBlock = block
        }
    }

    private func teardownLocked() {
        if #available(macOS 14.2, *) {
            if let block = processListListenerBlock {
                var addr = AudioObjectPropertyAddress(
                    mSelector: kAudioHardwarePropertyProcessObjectList,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                _ = AudioObjectRemovePropertyListenerBlock(
                    AudioObjectID(kAudioObjectSystemObject),
                    &addr,
                    refreshQueue,
                    block
                )
                processListListenerBlock = nil
            }
        }
        activeExcludedProcessObjectIDs.removeAll()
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
    private func enumerateAudioProcessObjects() -> [AudioObjectID] {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size >= MemoryLayout<AudioObjectID>.size else {
            return []
        }
        let count = Int(size) / MemoryLayout<AudioObjectID>.size
        var ids = [AudioObjectID](repeating: kAudioObjectUnknown, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
            return []
        }
        return ids.filter { $0 != kAudioObjectUnknown }
    }

    @available(macOS 14.2, *)
    private func queryProcessBundleID(processObjectID: AudioObjectID) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(processObjectID, &addr, 0, nil, &size, &cfStr) == noErr,
              let unwrapped = cfStr?.takeRetainedValue() else {
            return nil
        }
        return unwrapped as String
    }

    @available(macOS 14.2, *)
    private func queryProcessPID(processObjectID: AudioObjectID) -> pid_t? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var pidVal: pid_t = 0
        var size = UInt32(MemoryLayout<pid_t>.size)
        guard AudioObjectGetPropertyData(processObjectID, &addr, 0, nil, &size, &pidVal) == noErr, pidVal > 0 else {
            return nil
        }
        return pidVal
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
