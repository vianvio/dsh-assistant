import Foundation

public struct A1DeviceConfig: Codable, Sendable {
    public var did: String
    public var corpId: String
    public var deviceSecret: String
    public var serialNumber: String?
    public var deviceId: String?
    public var model: String
    public var sdkVersion: String
    public var peripheralUUID: String?

    enum CodingKeys: String, CodingKey {
        case did
        case corpId = "corp_id"
        case deviceSecret = "device_secret"
        case serialNumber = "serial_number"
        case deviceId = "device_id"
        case model
        case sdkVersion = "sdk_version"
        case peripheralUUID = "peripheral_uuid"
    }

    public init(
        did: String,
        corpId: String,
        deviceSecret: String,
        serialNumber: String? = nil,
        deviceId: String? = nil,
        model: String = "macOS_A1Sync",
        sdkVersion: String = "V2.1.3",
        peripheralUUID: String? = nil
    ) {
        self.did = did
        self.corpId = corpId
        self.deviceSecret = deviceSecret
        self.serialNumber = serialNumber
        self.deviceId = deviceId
        self.model = model
        self.sdkVersion = sdkVersion
        self.peripheralUUID = peripheralUUID
    }

    public static func defaultConfigURL() -> URL {
        #if os(macOS)
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/a1sync/device.json")
        #else
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("a1sync/device.json")
        #endif
    }

    public static func load(from url: URL) throws -> A1DeviceConfig {
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(A1DeviceConfig.self, from: data)
    }

    public func save(to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try enc.encode(self)
        try data.write(to: url, options: .atomic)
        // Restrict file permissions to 0600 on POSIX platforms since it stores deviceSecret
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}

public struct A1ExtractedDevice: Sendable {
    public let sn: String
    public let deviceId: String
    public let corpId: String
    public let deviceSecret: String
    public let name: String?
}

public enum A1PrefsExtractorError: Error, LocalizedError {
    case xmlParseFailed(String)
    case noDevicesFound

    public var errorDescription: String? {
        switch self {
        case .xmlParseFailed(let m): return "Failed to parse PreferenceUtils.xml: \(m)"
        case .noDevicesFound: return "No A1 device with deviceSecret found in PreferenceUtils.xml"
        }
    }
}

/// Pure-Swift DingTalk PreferenceUtils.xml parser (zero external dependencies, works on macOS & iOS).
public final class A1PreferenceExtractor: NSObject, XMLParserDelegate {
    private var currentName: String?
    private var currentText = ""
    private var rawJSONStrings: [String] = []
    private var candidateDIDs: [String] = []

    public static func extract(from xmlData: Data) throws -> (devices: [A1ExtractedDevice], candidateDIDs: [String]) {
        let delegate = A1PreferenceExtractor()
        let parser = XMLParser(data: xmlData)
        parser.delegate = delegate
        guard parser.parse() else {
            throw A1PrefsExtractorError.xmlParseFailed(parser.parserError?.localizedDescription ?? "unknown")
        }

        var devices: [A1ExtractedDevice] = []
        var seen = Set<String>()
        for raw in delegate.rawJSONStrings {
            guard let data = raw.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) else {
                continue
            }
            collectDevices(from: obj, into: &devices, seen: &seen)
        }
        guard !devices.isEmpty else {
            throw A1PrefsExtractorError.noDevicesFound
        }
        return (devices, Array(Set(delegate.candidateDIDs)).sorted())
    }

    public func parser(
        _ parser: XMLParser,
        didStartElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?,
        attributes attributeDict: [String: String] = [:]
    ) {
        currentName = attributeDict["name"]
        currentText = ""
    }

    public func parser(_ parser: XMLParser, foundCharacters string: String) {
        if currentName != nil {
            currentText.append(string)
        }
    }

    public func parser(
        _ parser: XMLParser,
        didEndElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?
    ) {
        if let name = currentName {
            let trimmed = currentText.trimmingCharacters(in: .whitespacesAndNewlines)
            if name.contains("device_list_id"), !trimmed.isEmpty {
                rawJSONStrings.append(trimmed)
            } else if (name.lowercased().contains("did") || name.lowercased().contains("device_id") || name.lowercased().contains("client_id")),
                      !trimmed.isEmpty, trimmed.count <= 128 {
                candidateDIDs.append("\(name)=\(trimmed)")
            }
        }
        currentName = nil
        currentText = ""
    }

    private static func collectDevices(from value: Any, into out: inout [A1ExtractedDevice], seen: inout Set<String>) {
        if let dict = value as? [String: Any] {
            if let secret = dict["deviceSecret"] as? String, !secret.isEmpty {
                let sn = (dict["sn"] as? String) ?? (dict["deviceSn"] as? String) ?? ""
                let devId: String
                if let s = dict["deviceId"] as? String {
                    devId = s
                } else if let n = dict["deviceId"] as? NSNumber {
                    devId = n.stringValue
                } else {
                    devId = ""
                }
                let corpId: String
                if let s = dict["corpId"] as? String {
                    corpId = s
                } else if let n = dict["corpId"] as? NSNumber {
                    corpId = n.stringValue
                } else {
                    corpId = ""
                }
                let key = "\(sn)|\(devId)"
                if (!sn.isEmpty || !devId.isEmpty) && !seen.contains(key) {
                    seen.insert(key)
                    out.append(A1ExtractedDevice(
                        sn: sn,
                        deviceId: devId,
                        corpId: corpId,
                        deviceSecret: secret,
                        name: (dict["nick"] as? String) ?? (dict["deviceName"] as? String)
                    ))
                }
            }
            for child in dict.values {
                collectDevices(from: child, into: &out, seen: &seen)
            }
        } else if let arr = value as? [Any] {
            for child in arr {
                collectDevices(from: child, into: &out, seen: &seen)
            }
        }
    }

    public static func mask(_ s: String, keep: Int = 4) -> String {
        guard !s.isEmpty else { return "-" }
        if s.count <= keep * 2 { return String(repeating: "*", count: s.count) }
        return "\(s.prefix(keep))…\(s.suffix(keep))"
    }
}
