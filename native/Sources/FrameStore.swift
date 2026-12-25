import AppKit

/// 分层懒加载的序列帧仓库（纯文件路径键缓存）。
///
/// 设计：
///   · 按当前播放 clip 的序列帧按需读盘，解成自有 8-bit sRGB `CGImage` 放进 `NSCache`；
///   · 支持每段 clip 各自指定 `root`（用于 `extends: "builtin"` 零拷贝复用内置素材）；
///   · 读取前严格校验路径停留在目标目录内（禁止 `..` 与符号链接逃逸）；
///   · 切换形象包时调用 `purge()` 立刻清空旧位图缓存，避免残留内存占用。
final class FrameStore {
    private let root: URL
    private let cache = NSCache<NSString, CGImage>()

    init(root: URL, baseSize: CGFloat, cacheLimitMB: Int = 32) {
        self.root = root.standardizedFileURL
        let side = max(64, Int(baseSize))
        cache.totalCostLimit = max(side * side * 4 * 2, cacheLimitMB * 1024 * 1024)
        cache.countLimit = 64
    }

    /// 取一帧的解码后位图（已脱离文件，绘制时不再解码）。
    func cgImage(for path: String, in clipRoot: URL? = nil) -> CGImage? {
        let base = (clipRoot ?? root).standardizedFileURL
        let key = cacheKey(root: base, path: path)
        if let cached = cache.object(forKey: key) { return cached }
        guard let url = PetManifest.safeFileURL(root: base, relativePath: path) else {
            FileHandle.standardError.write(Data("dsh-assistant: rejected unsafe frame path \(path)\n".utf8))
            return nil
        }
        guard let image = Self.decode(url) else {
            FileHandle.standardError.write(Data("dsh-assistant: missing frame \(path)\n".utf8))
            return nil
        }
        cache.setObject(image, forKey: key, cost: image.bytesPerRow * image.height)
        return image
    }

    /// 解码并**落成自有 sRGB 位图**。
    ///
    /// 直接拿 `CGImageSourceCreateImageAtIndex` 的结果会在每次绘制时重复解码，
    /// 画进一块自有 `CGBitmapContext` 后 `makeImage()` 出来的才是纯内存位图。
    private static func decode(_ url: URL) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        guard let decoded = CGImageSourceCreateImageAtIndex(
            source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
        ) else { return nil }
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? decoded.colorSpace ?? CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(
            data: nil,
            width: decoded.width,
            height: decoded.height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return decoded }
        context.draw(decoded, in: CGRect(x: 0, y: 0, width: decoded.width, height: decoded.height))
        return context.makeImage() ?? decoded
    }

    /// 预读下一帧（失败静默：真正绘制时会再试）。
    func prefetch(_ path: String, in clipRoot: URL? = nil) {
        _ = cgImage(for: path, in: clipRoot)
    }

    func purge() {
        cache.removeAllObjects()
    }

    private func cacheKey(root: URL, path: String) -> NSString {
        "\(root.path)\u{1}\(path)" as NSString
    }
}
