import Foundation
import CommonCrypto

public enum A1CryptoError: Error, LocalizedError {
    case invalidSecretLength
    case invalidChallengeLength
    case aesFailed(CCCryptorStatus)

    public var errorDescription: String? {
        switch self {
        case .invalidSecretLength: return "deviceSecret must contain at least 16 ASCII characters"
        case .invalidChallengeLength: return "challenge ASCII byte length must be a multiple of 16"
        case .aesFailed(let status): return "CommonCrypto AES-128-CBC failed (status=\(status))"
        }
    }
}

public enum A1Crypto {
    /// Computes the A1 BLE connectDevice (0x0133) challenge-response token:
    /// key = iv = ASCII(deviceSecret[0..<16])
    /// pt  = ASCII(challenge) (32 bytes, no padding)
    /// token = lowercase_hex(AES-128-CBC(key, iv, pt, noPadding))
    public static func makeAuthToken(deviceSecret: String, challenge: String) throws -> String {
        guard let secretData = deviceSecret.data(using: .ascii), secretData.count >= 16 else {
            throw A1CryptoError.invalidSecretLength
        }
        guard let plainData = challenge.data(using: .ascii),
              !plainData.isEmpty,
              plainData.count % kCCBlockSizeAES128 == 0 else {
            throw A1CryptoError.invalidChallengeLength
        }

        let key = Data(secretData.prefix(16))
        let encrypted = try aes128CBCNoPadding(operation: CCOperation(kCCEncrypt), key: key, iv: key, input: plainData)
        return encrypted.map { String(format: "%02x", $0) }.joined()
    }

    public static func aes128CBCNoPadding(
        operation: CCOperation,
        key: Data,
        iv: Data,
        input: Data
    ) throws -> Data {
        var outBytes = Data(count: input.count + kCCBlockSizeAES128)
        var outLength: size_t = 0

        let status: CCCryptorStatus = outBytes.withUnsafeMutableBytes { outBuf in
            input.withUnsafeBytes { inBuf in
                key.withUnsafeBytes { keyBuf in
                    iv.withUnsafeBytes { ivBuf in
                        CCCrypt(
                            operation,
                            CCAlgorithm(kCCAlgorithmAES),
                            CCOptions(0), // CBC, no padding
                            keyBuf.baseAddress, kCCKeySizeAES128,
                            ivBuf.baseAddress,
                            inBuf.baseAddress, input.count,
                            outBuf.baseAddress, outBuf.count,
                            &outLength
                        )
                    }
                }
            }
        }

        guard status == kCCSuccess else {
            throw A1CryptoError.aesFailed(status)
        }
        outBytes.count = outLength
        return outBytes
    }
}
