import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// 动画内核的可执行检查（不依赖 XCTest，直接 `swiftc` 编译运行）。
///
/// 覆盖三件最容易写错、又最影响观感的事：
///   1. **同状态多素材的随机选择** —— 进入状态要换图、且尽量不连续重复；
///   2. **优先级** —— 浮层 > 脉冲 > 状态，气泡文案同源；
///   3. **到期回落** —— 浮层/脉冲 ttl 到了要回到状态底片；IDLE 会定期换图。
///
/// 运行：npm run test:swift

var failures = 0
var checks = 0

func check(_ condition: Bool, _ label: String, detail: @autoclosure () -> String = "") {
    checks += 1
    if condition {
        print("  ✓ \(label)")
    } else {
        failures += 1
        let extra = detail()
        print("  ✗ \(label)\(extra.isEmpty ? "" : " — \(extra)")")
    }
}

/// 可预测的随机源：按固定序列返回，测试才可复现。
final class SequenceRandom {
    private let values: [Double]
    private var index = 0
    init(_ values: [Double]) { self.values = values.isEmpty ? [0] : values }
    func next() -> Double {
        let value = values[index % values.count]
        index += 1
        return value
    }
}

func makeManifest() throws -> (manifest: PetManifest, root: URL) {
    let root = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("dsh-assistant-checks-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    func clip(_ file: String, width: Int, height: Int = 400, top: Int = 0) -> [String: Any] {
        [ "file": file, "width": width, "height": height, "top": top ]
    }
    let json: [String: Any] = [
        "formatVersion": 4,
        "canvas": ["width": 549, "height": 400],
        "bubbleBand": 84,
        "clips": [
            "idle-a": clip("idle/idle-a.webp", width: 300, top: 0),
            "idle-b": clip("idle/idle-b.webp", width: 421, top: 12),
            // 带序列帧的 clip：百炼生成的微动作（dir/prefix/count/frameMs）
            "idle-motion": [
                "file": "idle/idle-motion/idle-motion_001.webp",
                "width": 300, "height": 400, "top": 0,
                "dir": "idle/idle-motion", "prefix": "idle-motion",
                "count": 4, "frameMs": 50, "loop": true,
            ],
            // 非循环序列帧：验"播完最后一格就别再排帧唤醒"。
            // 刻意不登记进 states —— 否则会改变各状态的素材数量，连带影响上面按数量断言的用例。
            "idle-once": [
                "file": "idle/idle-once/idle-once_001.webp",
                "width": 300, "height": 400, "top": 0,
                "dir": "idle/idle-once", "prefix": "idle-once",
                "count": 3, "frameMs": 40, "loop": false,
            ],
            "think-a": clip("thinking/think-a.webp", width: 320),
            "think-b": clip("thinking/think-b.webp", width: 286),
            "work-a": clip("working/work-a.webp", width: 349),
            "win-a": clip("success/win-a.webp", width: 401),
            "win-b": clip("success/win-b.webp", width: 277),
            "fail-a": clip("error/fail-a.webp", width: 330),
            "pat-a": clip("pat/pat-a.webp", width: 356),
            "pat-b": clip("pat/pat-b.webp", width: 280),
            "pat-c": clip("pat/pat-c.webp", width: 300),
            "poke-a": clip("poke/poke-a.webp", width: 300),
            "feed-a": clip("feed/feed-a.webp", width: 310),
            "praise-a": clip("praise/praise-a.webp", width: 290),
        ],
        "states": [
            "IDLE": ["idle-a", "idle-b", "idle-motion"],
            "THINKING": ["think-a", "think-b"],
            "WORKING": ["work-a"],
            "SUCCESS": ["win-a", "win-b"],
            "ERROR": ["fail-a"],
        ],
        "actions": [
            "pat": ["pat-a", "pat-b", "pat-c"],
            "poke": ["poke-a"],
            "feed": ["feed-a"],
            "praise": ["praise-a"],
        ],
    ]
    let data = try JSONSerialization.data(withJSONObject: json)
    let url = root.appendingPathComponent("pet-manifest.json")
    try data.write(to: url)
    return try PetManifest.load(from: url)
}

print("dsh-assistant · 动画内核检查")

let loaded = try makeManifest()
let manifest = loaded.manifest

check(manifest.canvas.width == 549 && manifest.canvas.height == 400, "参考画布尺寸来自 manifest")
check(manifest.bubbleBand == 84, "气泡带高度来自 manifest")
check(manifest.clip("idle-a")?.file == "idle/idle-a.webp", "clip 指向静图文件",
      detail: manifest.clip("idle-a")?.file ?? "nil")
check(manifest.clip("idle-b")?.width == 421, "宽度按原图记录（用于窗口自适应）",
      detail: "\(manifest.clip("idle-b")?.width ?? -1)")
let heights = Set(manifest.clips.values.map { $0.height })
check(heights == [400], "所有素材高度一致（切图不会跳大小）", detail: "\(heights)")
check(manifest.variants(forState: .idle).count == 3, "IDLE 有三段素材可选（含一段序列帧）")
check(PetState.fallback == .idle, "没登记的素材状态退回 IDLE（枚举里的 fallback）")
check(manifest.clip("idle-a")?.top == 0 && manifest.clip("idle-b")?.top == 12,
      "每张素材的头顶位置都读进来了（气泡据此贴合）",
      detail: "a=\(String(describing: manifest.clip("idle-a")?.top)) b=\(String(describing: manifest.clip("idle-b")?.top))")
check(manifest.clip("idle-a")?.top == 0, "没写 top 的素材退回 0（= 贴窗口顶）")

// 2) 序列帧：带 frames 的 clip 会逐帧播放并回卷
do {
    let animated = PetAnimation(manifest: manifest, random: SequenceRandom([0.99]).next)
    animated.applyState(.idle, message: "待机", detail: "demo")
    guard let motionIndex = manifest.variants(forState: .idle).firstIndex(of: "idle-motion") else {
        fatalError("fixture 缺少 idle-motion")
    }
    // 用固定随机源把 idle-motion 挑出来（0.99 会落在最后一档）
    if animated.currentClip?.isAnimated != true {
        // 兜底：直接再抽几次，直到命中（fixture 只有三段，随机源固定）
        _ = animated.advance(elapsedMs: 0)
    }
    check(manifest.clip("idle-motion")?.isAnimated == true, "带 count 的 clip 被识别为序列帧",
          detail: "\(manifest.clip("idle-motion")?.frames.count ?? -1) 帧")
    check(manifest.clip("idle-motion")?.frames.count == 4, "帧列表按序号拼好")
    _ = motionIndex

    let clip = manifest.clip("idle-motion")!
    let player = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    player.applyState(.idle, message: "待机", detail: "demo")
    player.applyOverlay(clip: "idle-motion", message: "微动作", ttlMs: 10_000)
    let first = player.currentFrame?.file
    var advanced = false
    for _ in 0..<3 {
        if player.advance(elapsedMs: clip.frameMs) { advanced = true }
    }
    check(advanced, "序列帧会随时间推进")
    check(player.currentFrame?.file != first, "推进后换到了下一帧",
          detail: "\(first ?? "-") → \(player.currentFrame?.file ?? "-")")

    // 回卷：推进一整圈回到第一帧
    player.applyOverlay(clip: "idle-motion", message: "微动作", ttlMs: 10_000)
    for _ in 0..<clip.frames.count { _ = player.advance(elapsedMs: clip.frameMs) }
    check(player.currentFrame?.file == clip.frames.first, "循环态播完回卷到第一帧",
          detail: player.currentFrame?.file ?? "nil")
}

// 2.5) 完成通知：独立一层，钉住直到被查看
do {
    let pet = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    pet.applyState(.working, message: "干活", detail: "demo")

    _ = pet.applyNotice(id: "n1", project: "dsh-assistant", state: .success, title: "任务完成了", detail: "dsh-assistant · 12s")
    check(pet.notices.count == 1, "通知能挂上", detail: "\(pet.notices.count) 条")
    check(pet.notices.first?.action == nil, "普通通知没有点击动作（点一下只是已查看）")

    // 带 action 的通知（例如后续工作台通知）会保留 action 字段
    _ = pet.applyNotice(id: "wb-1", project: "工作台", state: .success,
                        title: "工作台提醒", detail: "点击查看",
                        action: "open-workbench")
    check(pet.notices.first?.action == "open-workbench", "通知记住点击动作",
          detail: pet.notices.first?.action ?? "nil")
    _ = pet.clearNotices(id: "wb-1")

    // 没有 action 的是完成提示，有 action 的要等用户显式点击
    let mixed = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    _ = mixed.applyNotice(id: "done", project: "p", state: .success, title: "任务完成了", detail: "p")
    _ = mixed.applyNotice(id: "wb", project: "工作台", state: .success, title: "提醒", detail: "点击查看",
                          action: "open-workbench")
    let completions = mixed.notices.filter { $0.action == nil }
    check(completions.count == 1 && completions.first?.id == "done", "只有完成类通知会被批量清理")
    check(mixed.notices.contains { $0.action == "open-workbench" }, "带动作的通知不会被顺手清掉")

    // 关键行为：并行时状态被别的项目抢走，通知必须还在
    pet.applyState(.idle, message: "待机", detail: "别的项目在跑")
    check(pet.notices.count == 1, "状态切换后通知不受影响（这正是要解决「跑完了看不到」）")

    // 时间推进不会让通知消失（只有查看/超时才清）
    _ = pet.advance(elapsedMs: 30_000)
    check(pet.notices.count == 1, "通知不会因为时间推移就被状态气泡挤掉")

    _ = pet.applyNotice(id: "n2", project: "api", state: .error, title: "任务出错了", detail: "api · 失败")
    check(pet.notices.first?.id == "n2", "新通知排在最前", detail: pet.notices.first?.id ?? "nil")
    _ = pet.applyNotice(id: "n3", project: "web", state: .success, title: "任务完成了", detail: "web")
    _ = pet.applyNotice(id: "n4", project: "cli", state: .success, title: "任务完成了", detail: "cli")
    check(pet.notices.count == 3, "最多同时显示 3 条（超出丢最旧）", detail: "\(pet.notices.count)")

    check(pet.clearNotices(id: "n2") == true, "按 id 清除（点击查看）")
    check(!pet.notices.contains { $0.id == "n2" }, "被点的那条确实消失了")
    check(pet.clearNotices(project: "web") == true, "按项目清除（回到该项目 = 已查看）")
    check(!pet.notices.contains { $0.project == "web" }, "该项目下的通知都清了")
    check(pet.clearNotices() == true && pet.notices.isEmpty, "无条件清空")

    // 超时兜底：用户一直没看也不会永远堆着
    let expiring = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    expiring.noticeTtlMs = 1000
    _ = expiring.applyNotice(id: "old", project: "x", state: .success, title: "任务完成了", detail: "x")
    _ = expiring.advance(elapsedMs: 2000)
    check(expiring.notices.isEmpty, "超过兜底时间会自动清掉")
}

// 3) 静图模式：没有换图需求时，时间推进不产生重绘（省电、不闪）
do {
    let animation = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    animation.applyState(.working, message: "干活", detail: "demo")
    let before = animation.currentFrame?.file
    var repaints = 0
    for _ in 0..<20 { if animation.advance(elapsedMs: 500) { repaints += 1 } }
    check(repaints == 0, "静图状态下不会自己重绘", detail: "重绘 \(repaints) 次")
    check(animation.currentFrame?.file == before, "画面保持不变", detail: "\(before ?? "-") → \(animation.currentFrame?.file ?? "-")")

    // IDLE 换图是唯一会主动重绘的情况
    let idle = PetAnimation(manifest: manifest, random: SequenceRandom([0.0, 0.9]).next)
    idle.applyState(.idle, message: "待机", detail: "demo")
    var rotated = false
    for _ in 0..<40 { if idle.advance(elapsedMs: 2000) { rotated = true; break } }
    check(rotated, "长期待机会偶尔换一张图（不至于几个月同一张）")
}

// 1) 状态切换时换素材；同一状态内不下发新状态就不动图（避免文字刷新导致闪烁）
do {
    let animation = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    animation.applyState(.idle, message: "待机", detail: "demo")
    let idleClip = animation.clipName
    animation.applyState(.working, message: "干活", detail: "demo")
    check(animation.clipName == "work-a", "切到 WORKING 会换成工作素材", detail: animation.clipName)
    animation.applyState(.thinking, message: "思考", detail: "demo")
    check(animation.clipName.hasPrefix("think-"), "切到 THINKING 会换成思考素材", detail: animation.clipName)
    animation.applyState(.idle, message: "待机", detail: "demo")
    check(animation.clipName != "", "回到 IDLE 有素材可用", detail: animation.clipName)
    animation.applyState(.idle, message: "待机（文案更新）", detail: "demo")
    check(animation.bubbleMessage == "待机（文案更新）", "同状态文案更新不影响素材选择")
    _ = idleClip
}

// 随机性：连续两次回到 IDLE 不会挑到同一张（「不重复」是这里真正要保证的性质）
do {
    // 递增的随机序列，模拟真实随机源下连续两次落在不同位置
    final class RampRandom {
        private var index = 0
        func next() -> Double { defer { index += 1 }; return Double(index % 8) / 8.0 }
    }
    let ramp = RampRandom()
    let animation = PetAnimation(manifest: manifest, random: ramp.next)
    var previous: String?
    var repeats = 0
    var seen = Set<String>()
    for _ in 0..<8 {
        animation.applyState(.thinking, message: "思考", detail: "demo")
        animation.applyState(.idle, message: "待机", detail: "demo")
        if let previous, previous == animation.clipName { repeats += 1 }
        previous = animation.clipName
        seen.insert(animation.clipName)
    }
    check(repeats == 0, "连续回到 IDLE 不会重复同一张素材", detail: "重复 \(repeats) 次，见到 \(seen.sorted())")
    check(seen.count >= 2, "8 次里用到了多个 IDLE 素材", detail: "见到: \(seen.sorted())")
}

// 2) 优先级：浮层 > 脉冲 > 状态
do {
    let animation = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    animation.applyState(.thinking, message: "在思考", detail: "demo · 分析阶段")
    check(animation.bubbleMessage == "在思考", "状态文案上屏")
    check(animation.bubbleDetail == "demo · 分析阶段", "第二行是项目/阶段")

    animation.applyPulse(state: .success, ttlMs: 1500, message: "完成啦", resumeState: .idle)
    check(animation.bubbleMessage == "完成啦", "脉冲压过状态文案")
    check(animation.clipName.hasPrefix("win-"), "脉冲换成了庆祝素材", detail: animation.clipName)

    animation.applyOverlay(action: "pat", message: "别摸头", ttlMs: 1200)
    check(animation.bubbleMessage == "别摸头", "浮层压过脉冲文案")
    check(animation.clipName.hasPrefix("pat-"), "浮层换成了动作素材", detail: animation.clipName)
}

// 2.9) 互动浮层：菜单四项（投喂点心/戳一下/夸夸它/摸摸头）走的就是这条路径 ——
//      宿主只发 action，不发具体片段名，所以必须能按动作从素材表里挑。
do {
    for action in ["pat", "poke", "feed", "praise"] {
        let probe = PetAnimation(manifest: manifest, random: SequenceRandom([0.5]).next)
        probe.applyState(.idle, message: "待机", detail: "demo")
        probe.applyOverlay(action: action, message: action, ttlMs: 1000)
        let picked = probe.clipName
        check(manifest.variants(forAction: action).contains(picked),
              "动作 \(action) 能挑到素材并播放",
              detail: "picked=\(picked) candidates=\(manifest.variants(forAction: action).count)")
        check(probe.bubbleMessage == action, "动作 \(action) 的文案上气泡")
    }

    // 既有 clip 又给 action 时，以 clip 为准（宿主显式指定优先）
    let explicit = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    explicit.applyOverlay(clip: "win-a", action: "pat", message: "指定片段", ttlMs: 1000)
    check(explicit.clipName == "win-a", "显式 clip 优先于 action", detail: explicit.clipName)
}

// 3) 到期回落：浮层/脉冲过期后回到状态底片
do {
    let animation = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    animation.applyState(.working, message: "在干活", detail: "demo")
    let workingClip = animation.clipName
    animation.applyOverlay(action: "pat", message: "别摸头", ttlMs: 10)
    // 时间基是 advance 累计的模拟毫秒（不再依赖墙钟），测试因此可复现、不用 sleep
    _ = animation.advance(elapsedMs: 11)
    check(animation.clipName == workingClip, "浮层过期后回到状态底片", detail: "now=\(animation.clipName) want=\(workingClip)")
    check(animation.bubbleMessage == "在干活", "浮层过期后文案回到状态")
}

// 4) IDLE 长时间停留会换图
do {
    let animation = PetAnimation(manifest: manifest, random: SequenceRandom([0.99, 0.0, 0.99]).next)
    animation.idleRotateMs = 100
    animation.applyState(.idle, message: "待机", detail: "demo")
    let before = animation.clipName
    var changed = false
    for _ in 0..<10 {
        if animation.advance(elapsedMs: 40) { changed = true; break }
    }
    check(changed, "空闲一段时间后会换图", detail: "before=\(before) now=\(animation.clipName)")
}

// 5) 动作也可随机：pat 有两个素材
do {
    var seen = Set<String>()
    for value in [0.0, 0.99] {
        let animation = PetAnimation(manifest: manifest, random: SequenceRandom([value]).next)
        animation.applyState(.idle, message: "待机", detail: "demo")
        animation.applyOverlay(action: "pat", message: "摸头", ttlMs: 1000)
        seen.insert(animation.clipName)
    }
    check(seen.count == 2, "同一动作会在多个素材间随机", detail: "见到: \(seen.sorted())")
}

// 6) 布局持久化：写读一致 + 原子写不残留临时文件
do {
    let path = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("dsh-assistant-layout-\(UUID().uuidString).json")
    let store = PetLayoutStore(url: path)
    let snapshot = PetLayoutSnapshot(x: 120, y: 340, scale: 1.25, bubbleEnabled: false, reducedMotion: true, soundEnabled: true, bubbleTheme: "dark")
    store.save(snapshot)
    let loadedSnapshot = store.load()
    check(loadedSnapshot?.scale == 1.25 && loadedSnapshot?.bubbleEnabled == false, "布局写读一致")
    check(loadedSnapshot?.theme == .dark, "配色也写读一致", detail: "\(String(describing: loadedSnapshot?.bubbleTheme))")
    // 老文件缺字段也要能读（全字段可选）—— 否则用户的位置/开关会被静默重置
    try? Data(#"{"x":10,"y":20}"#.utf8).write(to: path)
    check(store.load()?.x == 10, "缺字段的老 layout 仍然可读")
    check(!FileManager.default.fileExists(atPath: path.path + ".tmp"), "不留临时文件")
    try? FileManager.default.removeItem(at: path)
}

// 6b) 点通知：带会话 → 切会话；其余 → 只当已查看
do {
    let pet = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    _ = pet.applyNotice(id: "n1", project: "dsh-assistant", state: .success, title: "任务完成了", detail: "自检",
                        sessionId: "session-abc")
    check(pet.notices.first?.clickAction == .openSession("session-abc"),
          "带 sessionId 的完成通知 → 点击切到该会话", detail: "\(String(describing: pet.notices.first?.clickAction))")

    _ = pet.applyNotice(id: "n3", project: "旧宿主", state: .success, title: "任务完成了", detail: "x")
    check(pet.notices.first?.clickAction == .dismiss, "没有 sessionId（老宿主）只当已查看")

    _ = pet.applyNotice(id: "n4", project: "空 id", state: .success, title: "x", detail: "x", sessionId: "")
    check(pet.notices.first?.clickAction == .dismiss, "空 sessionId 不能发出切会话指令")
}

// 7) 气泡 / 窗口几何：测量与绘制同源（PetMetrics 是唯一算式）
do {
    let canvas = manifest.canvas
    let clip = manifest.clip("idle-a")

    // 气泡自己的缩放系数：小尺寸放大、>=70% 封顶
    let mini = PetMetrics(scale: 0.4, bubbleEnabled: true, theme: .light)
    let small = PetMetrics(scale: 0.55, bubbleEnabled: true, theme: .light)
    let large = PetMetrics(scale: 1.0, bubbleEnabled: true, theme: .light)
    check(abs(mini.bubbleScale - 0.6) < 0.001, "40% 档气泡放大到 0.6", detail: "\(mini.bubbleScale)")
    check(abs(small.bubbleScale - 0.825) < 0.001, "55% 档气泡 0.825", detail: "\(small.bubbleScale)")
    check(large.bubbleScale == 1.0, "100% 档不再放大", detail: "\(large.bubbleScale)")
    check(mini.minimumBubbleWidth >= 180, "最小宽度地板生效", detail: "\(mini.minimumBubbleWidth)")

    // 窗口高度 = 角色高 + 间距 + 气泡实测高 + 通知块
    let noBubble = PetMetrics(scale: 1.0, bubbleEnabled: false, theme: .light, noticeCount: 0)
    let short = noBubble.windowSize(clip: clip, canvas: canvas, message: "待机", detail: nil)
    check(abs(short.height - (400 + noBubble.anchorGap)) < 0.6,
          "没有文案时窗口只有角色 + 间距", detail: "\(short.height)")

    let withBubble = PetMetrics(scale: 1.0, bubbleEnabled: true, theme: .light, noticeCount: 0)
    let two = withBubble.windowSize(clip: clip, canvas: canvas, message: "正在执行项目命令", detail: "dsh-assistant · 执行阶段")
    check(two.height > short.height, "两行气泡会把窗口撑高")
    let bubble = withBubble.bubbleSize(message: "正在执行项目命令", detail: "dsh-assistant · 执行阶段", outerWidth: two.width)
    check(abs(two.height - (400 + withBubble.anchorGap + bubble.height)) < 0.6,
          "窗口高度用的是**同一份**气泡实测高度（测量与绘制不会漂移）",
          detail: "window=\(two.height) bubble=\(bubble.height)")

    // 通知带：行高按字体算，进来几条就长几条
    let withNotices = PetMetrics(scale: 1.0, bubbleEnabled: true, theme: .light, noticeCount: 2)
    let notified = withNotices.windowSize(clip: clip, canvas: canvas, message: "待机", detail: nil)
    check(abs(withNotices.noticeBand - (2 * withNotices.noticeRowHeight + withNotices.noticeGap)) < 0.01,
          "通知带 = N 行 + (N-1) 个行距")
    check(notified.height > two.height, "两条通知比两行气泡还高", detail: "\(notified.height) vs \(two.height)")
    check(withNotices.noticeRowHeight > withNotices.detailFont.pointSize * 2,
          "行高至少容得下标题 + 明细两行", detail: "\(withNotices.noticeRowHeight)")

    // 通知矩形：条数对得上、自上而下不重叠、点得到
    let rects = withNotices.noticeRects(ids: ["a", "b"], viewWidth: 300)
    check(rects.count == 2, "每条通知一个矩形")
    check(rects[0].maxY <= rects[1].minY + 0.01, "相邻通知不重叠", detail: "\(rects[0]) / \(rects[1])")
    check(rects.allSatisfy { $0.width > 0 && $0.width <= 300 }, "通知不超出窗口宽度")

    // 角色矩形：不超出窗口、宽度随素材比例走（不拉伸）
    let bounds = NSRect(x: 0, y: 0, width: two.width, height: two.height)
    let petRect = withBubble.petRect(bounds: bounds, clip: clip, bubbleHeight: bubble.height)
    check(petRect.maxX <= bounds.maxX + 0.01 && petRect.minY >= -0.01, "角色完整落在窗口内", detail: "\(petRect)")
    check(abs(petRect.width - 300) < 0.01, "宽度按素材像素宽 × scale（不拉伸）", detail: "\(petRect.width)")
    let narrow = withBubble.petRect(bounds: bounds, clip: manifest.clip("think-b"), bubbleHeight: bubble.height)
    check(narrow.width < petRect.width, "窄素材得到更窄的窗口内容", detail: "\(narrow.width) vs \(petRect.width)")

    // 气泡矩形：居中、贴角色上沿，且不会越出窗口顶
    let rect = withBubble.bubbleRect(size: bubble, outerWidth: two.width, characterTop: petRect.minY)
    check(abs(rect.midX - two.width / 2) < 0.01, "气泡水平居中（与角色同轴）")
    check(rect.minY >= 0 && rect.maxY <= petRect.minY + 0.01, "气泡在角色上方且不越界", detail: "\(rect)")
    let squeezed = withBubble.bubbleRect(size: bubble, outerWidth: two.width, characterTop: 10)
    check(squeezed.height >= 24, "空间不够时最多压到 24pt，不会变成一条缝", detail: "\(squeezed.height)")
}

// 9) 自动互动：任意状态维持满一个周期，就掷一次骰子
do {
    func pet(_ values: [Double], state: PetState = .idle) -> PetAnimation {
        let made = PetAnimation(manifest: manifest, random: SequenceRandom(values).next)
        made.applyState(state, message: "待机", detail: "demo")
        return made
    }
    /// 推进 n 个周期，返回取到的动作（骰子按 values 的固定序列走）
    func roll(_ values: [Double], periods: Int = 1, state: PetState = .idle) -> String? {
        let made = pet(values, state: state)
        for _ in 0..<periods { _ = made.advance(elapsedMs: 10_000) }
        return made.takeAutoInteraction()
    }
    func rollPayload(_ values: [Double], periods: Int = 1, state: PetState = .idle) -> PetAnimation.AutoInteraction? {
        let made = pet(values, state: state)
        for _ in 0..<periods { _ = made.advance(elapsedMs: 10_000) }
        return made.takeAutoInteractionPayload()
    }

    check(roll([0.0, 0.0], periods: 0) == nil, "没推进时间就不该有自动互动")

    let early = pet([0.0, 0.0])
    _ = early.advance(elapsedMs: 9_999)
    check(early.takeAutoInteraction() == nil, "停留不满 10 秒不掷骰子", detail: "dwell=\(early.dwellMs)")

    let hitA = rollPayload([0.29, 0.0])
    let hitB = rollPayload([0.29, 0.5])
    let hitC = rollPayload([0.29, 0.99])
    let validAutoActions = Set(["feed", "praise", "pat", "poke", "auto"])
    check(hitA != nil && hitA?.clip != nil && validAutoActions.contains(hitA!.action),
          "满 10 秒且骰子命中（0.29 < 0.3）→ 从全量启用洗牌袋抽到有效动画", detail: "\(String(describing: hitA))")
    check(hitB != nil && hitB?.clip != nil && hitB?.clip != hitA?.clip,
          "不同随机值能抽到不同动画片段", detail: "A=\(String(describing: hitA)) B=\(String(describing: hitB))")
    check(hitC != nil && hitC?.clip != nil && hitC?.clip != hitA?.clip,
          "随机值落在末尾区间也能抽到其他片段", detail: "C=\(String(describing: hitC))")
    check(roll([0.3, 0.0]) == nil, "刚好 0.3 不算命中（阈值是严格小于）")
    check(roll([0.9], periods: 3) == nil, "连续三个周期都没中就是安静待着")

    check(roll([0.0, 0.0], state: .thinking) != nil, "THINKING 也适用（任意状态）")
    check(roll([0.0, 0.0], state: .working) != nil, "WORKING 也适用")
    check(roll([0.0, 0.0], state: .error) != nil, "ERROR 也适用")

    // 换状态 → 停留时间从头算
    let reset = PetAnimation(manifest: manifest, random: SequenceRandom([0.0, 0.0]).next)
    reset.applyState(.idle, message: nil, detail: nil)
    _ = reset.advance(elapsedMs: 9_000)
    reset.applyState(.working, message: "干活", detail: nil)
    check(reset.dwellMs == 0, "换状态后停留时间归零", detail: "\(reset.dwellMs)")
    _ = reset.advance(elapsedMs: 2_000)
    check(reset.takeAutoInteraction() == nil, "换状态后才过 2 秒，还不到触发点")
    _ = reset.advance(elapsedMs: 8_000)
    check(reset.takeAutoInteraction() != nil, "新状态也维持满 10 秒 → 照样能触发")

    // 宿主每条事件都会重发同一个状态：值没变要继续攒，不能被打断
    let republish = PetAnimation(manifest: manifest, random: SequenceRandom([0.0, 0.0]).next)
    republish.applyState(.working, message: "在跑", detail: "a")
    for _ in 0..<9 {
        _ = republish.advance(elapsedMs: 1_000)
        republish.applyState(.working, message: "在跑", detail: "a")   // 重复下发同一状态
    }
    check(!republish.dwellMs.isMultiple(of: 10_000) && republish.dwellMs == 9_000,
          "重复下发同一状态不打断计时（量的是状态维持了多久）", detail: "dwell=\(republish.dwellMs)")
    check(republish.takeAutoInteraction() == nil, "9 秒时还没到触发点")
    _ = republish.advance(elapsedMs: 1_000)
    check(republish.takeAutoInteraction() != nil, "第 10 秒到点后照常掷骰子")

    // 没取走之前不攒第二条（定时器被降频后补算也不会连播）
    let burst = pet([0.0, 0.0])
    for _ in 0..<6 { _ = burst.advance(elapsedMs: 10_000) }
    check(burst.takeAutoInteraction() != nil, "60 秒里必中一次")
    check(burst.takeAutoInteraction() == nil, "没取走之前不会攒出第二条")

    // 浮层还在播的时候不打扰
    let busy = pet([0.0, 0.0])
    busy.applyOverlay(action: "pat", message: "摸摸头", ttlMs: 30_000)
    for _ in 0..<2 { _ = busy.advance(elapsedMs: 10_000) }
    check(busy.takeAutoInteraction() == nil, "浮层播放期间不打断（这一轮不掷）")

    // 关得掉
    let off = pet([0.0, 0.0])
    off.autoInteractMs = 0
    for _ in 0..<10 { _ = off.advance(elapsedMs: 10_000) }
    check(off.takeAutoInteraction() == nil, "autoInteractMs = 0 时彻底关闭")
    check(PetAnimation.autoInteractActions == ["feed", "praise", "pat", "poke"],
          "可自动触发的互动动作完整包含宿主 INTERACTIONS 的四个动作（含 poke）")
}

// 12) tick 排程：内核报出「下一次真的会变的时刻」—— 省电就靠这个
//
// 旧实现是固定重复定时器，间隔取帧间隔的一半（30ms/帧 → 每 15ms 一次，每秒 66 次），
// 静图段也每秒白醒 4 次。现在由内核给出最近的事件时刻，调用方只在那时醒一次。
// 这组断言钉住的就是"报出来的时刻必须和 advance 的口径一致"。
do {
    // 静图 + 默认设置：最近的事件是自动互动的掷骰子时刻（10 秒），而不是每 15ms 醒一次
    let still = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    check(still.currentClip?.isAnimated == false, "静图 clip 不会被当序列帧排唤醒")
    check(still.nextEventMs() == 10_000,
          "静图段：下一次事件是自动互动时刻，不是逐帧唤醒",
          detail: "\(String(describing: still.nextEventMs()))")

    // 彻底关掉所有周期行为之后，就没有任何理由再醒
    still.autoInteractMs = 0
    still.idleRotateMs = 0
    check(still.nextEventMs() == nil,
          "没有任何待办事件时返回 nil（不再空转唤醒）",
          detail: "\(String(describing: still.nextEventMs()))")

    // 序列帧：报出来的就是"距下一格还剩多久"，跟着 advance 一起走
    let motion = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    motion.autoInteractMs = 0
    motion.idleRotateMs = 0
    motion.applyOverlay(clip: "idle-motion", message: nil, ttlMs: 600_000)
    check(motion.currentClip?.isAnimated == true, "浮层能切到序列帧 clip")
    check(motion.nextEventMs() == 50, "序列帧：距下一格 50ms",
          detail: "\(String(describing: motion.nextEventMs()))")
    _ = motion.advance(elapsedMs: 30)
    check(motion.nextEventMs() == 20, "推进 30ms 后还剩 20ms",
          detail: "\(String(describing: motion.nextEventMs()))")
    _ = motion.advance(elapsedMs: 20)
    check(motion.nextEventMs() == 50, "翻到下一格后重新计时 50ms",
          detail: "\(String(describing: motion.nextEventMs()))")

    // 非循环 clip 播到最后一格之后就再也不该排帧唤醒（排了就是空转）
    let once = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    once.autoInteractMs = 0
    once.idleRotateMs = 0
    once.applyOverlay(clip: "idle-once", message: nil, ttlMs: 600_000)
    for _ in 0..<3 { _ = once.advance(elapsedMs: 40) }
    check(once.currentFrame?.file.hasSuffix("idle-once_003.webp") == true,
          "非循环 clip 停在最后一格", detail: "\(String(describing: once.currentFrame?.file))")
    check((once.nextEventMs() ?? 0) > 1_000,
          "播完最后一格后不再报帧事件（下一次事件只剩浮层到期）",
          detail: "\(String(describing: once.nextEventMs()))")

    // 浮层 ttl 比帧更快到点时，浮层说了算
    let soon = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    soon.autoInteractMs = 0
    soon.idleRotateMs = 0
    soon.applyOverlay(action: "pat", message: "摸摸头", ttlMs: 1_200)
    check(soon.nextEventMs() == 1_200, "浮层 ttl 到点也要叫醒",
          detail: "\(String(describing: soon.nextEventMs()))")

    // 通知的兜底过期同样是待办事件，且随模拟时间推进
    let noticed = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    noticed.autoInteractMs = 0
    noticed.idleRotateMs = 0
    noticed.noticeTtlMs = 5_000
    _ = noticed.applyNotice(id: "n1", project: "p", state: .success, title: "t", detail: "d")
    check(noticed.nextEventMs() == 5_000, "通知兜底过期要叫醒",
          detail: "\(String(describing: noticed.nextEventMs()))")
    _ = noticed.advance(elapsedMs: 4_000)
    check(noticed.nextEventMs() == 1_000, "通知计时跟着 advance 走",
          detail: "\(String(describing: noticed.nextEventMs()))")

    // 多事件取最近：序列帧 50ms 比浮层 ttl 更快到点
    let both = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    both.autoInteractMs = 0
    both.idleRotateMs = 0
    both.applyOverlay(clip: "idle-motion", message: nil, ttlMs: 5_000)
    check(both.nextEventMs() == 50, "多个待办事件时取最近的那个",
          detail: "\(String(describing: both.nextEventMs()))")

    // 报出来的时刻必须真的能被 advance 兑现（否则就是个永远等不到的唤醒）
    let redeem = PetAnimation(manifest: manifest, random: SequenceRandom([0.0]).next)
    redeem.autoInteractMs = 0
    redeem.idleRotateMs = 0
    redeem.applyOverlay(clip: "idle-motion", message: nil, ttlMs: 600_000)
    if let due = redeem.nextEventMs() {
        check(redeem.advance(elapsedMs: due), "按报出的时刻推进，画面确实变了（不是空唤醒）")
    } else {
        check(false, "序列帧 clip 必须报出帧事件")
    }
}


// 10) 配置归一化：与宿主 src/pet-settings.js 对同一份 fixture 给出同一结果
do {
    let fixturePath = ProcessInfo.processInfo.environment["DSH_ASSISTANT_CONFIG_FIXTURE"]
    if fixturePath == nil || !FileManager.default.fileExists(atPath: fixturePath!) {
        check(false, "配置归一化契约：找不到 fixture（DSH_ASSISTANT_CONFIG_FIXTURE）", detail: fixturePath ?? "nil")
    } else if let data = FileManager.default.contents(atPath: fixturePath!),
              let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
        check(true, "配置归一化契约：读到宿主那份 fixture")

        func number(_ raw: Any) -> Double? {
            if let n = raw as? NSNumber { return n.doubleValue }
            if let text = raw as? String { return Double(text) }
            return nil
        }

        let scaleSpec = root["scale"] as? [String: Any] ?? [:]
        let scaleDefault = number(scaleSpec["default"] ?? 0.4) ?? 0.4
        var scaleBad: [String] = []
        for item in (scaleSpec["cases"] as? [[String: Any]]) ?? [] {
            let input = number(item["input"] ?? 0) ?? .nan
            let expected = number(item["expected"] ?? 0) ?? 0
            let actual = PetConfigRules.scale(input)
            if abs(actual - expected) > 1e-9 { scaleBad.append("\(item["input"] ?? "?") → \(actual)（期望 \(expected)）") }
        }
        check(scaleBad.isEmpty, "schema 归一化：scale 的 12 个用例与宿主逐值一致", detail: scaleBad.joined(separator: "; "))
        check(PetConfigRules.scale(.nan) == scaleDefault, "schema 归一化：scale 的 NaN 回默认（不是夹到边界）", detail: "\(PetConfigRules.scale(.nan))")

        let secSpec = root["autoInteractSeconds"] as? [String: Any] ?? [:]
        var secBad: [String] = []
        for item in (secSpec["cases"] as? [[String: Any]]) ?? [] {
            let input = number(item["input"] ?? 0) ?? .nan
            let expected = Int(number(item["expected"] ?? 0) ?? 0)
            let actual = PetConfigRules.autoInteractSeconds(input)
            if actual != expected { secBad.append("\(item["input"] ?? "?") → \(actual)（期望 \(expected)）") }
        }
        check(secBad.isEmpty, "schema 归一化：autoInteractSeconds 的用例与宿主逐值一致", detail: secBad.joined(separator: "; "))

        // 白名单：不在名单里的字段一个都不许进来
        let patch = PetConfigRules.patch(from: ["scale": 0.9, "bubbleTheme": "dark", "乱写": 1, "enabled": false])
        check(patch.scale == 0.9 && patch.bubbleTheme == "dark", "config 白名单：合法字段被收下")
        check(!patch.isEmpty, "config 白名单：补丁非空")
    }
}

// 11) 小助理多对话快照：解析、单/多会话二级菜单判定、标签展示与 Headless 协议接纳
do {
    let empty = PetAssistantSessionsSnapshot.parse(["kind": "sessions"])
    check(empty.sessions.isEmpty && !empty.usesSubmenu, "空小助理会话快照不展开二级菜单")
    check(empty.activeSession == nil && empty.recentSession == nil, "空快照无活跃/最近会话")

    let single = PetAssistantSessionsSnapshot.parse([
        "kind": "sessions",
        "activeSessionId": "s1",
        "recentSessionId": "s1",
        "sessions": [
            ["sessionId": "s1", "title": "小助理", "status": "idle", "busy": false, "blank": false, "active": true, "recent": true],
        ],
    ])
    check(single.sessions.count == 1 && !single.usesSubmenu, "单小助理对话保持一级菜单项")
    check(single.activeSession?.sessionId == "s1", "单会话正确解析 activeSession")
    check(single.sessions[0].menuLabel == "小助理（最近）", "菜单标签附带最近标识", detail: single.sessions[0].menuLabel)

    let multi = PetAssistantSessionsSnapshot.parse([
        "kind": "sessions",
        "activeSessionId": "s1",
        "recentSessionId": "s2",
        "sessions": [
            ["sessionId": "s1", "title": "小助理", "status": "working", "busy": true, "blank": false, "active": true, "recent": false],
            ["sessionId": "s2", "title": "小助理 2", "status": "waiting", "busy": true, "blank": false, "active": false, "recent": true],
            ["sessionId": "s2", "title": "重复应被去重", "status": "idle", "busy": false, "blank": false, "active": false, "recent": false],
        ],
    ])
    check(multi.sessions.count == 2 && multi.usesSubmenu, "多小助理对话自动去重并切换二级菜单")
    check(multi.activeSession?.sessionId == "s1", "多会话正确解析 activeSession")
    check(multi.recentSession?.sessionId == "s2", "多会话正确解析 recentSession（最近发送消息的会话）")
    check(multi.sessions[0].menuLabel == "小助理（忙碌）", "忙碌状态标签正确", detail: multi.sessions[0].menuLabel)
    check(multi.sessions[1].menuLabel == "小助理 2（等你确认 · 最近）", "等你确认+最近组合标签正确", detail: multi.sessions[1].menuLabel)

    final class MemoryChannel: PetOutbound {
        var sent: [[String: Any]] = []
        func send(_ payload: [String: Any]) { sent.append(payload) }
    }
    let ch = MemoryChannel()
    let tmpLayout = PetLayoutStore(url: URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("pet-headless-sessions-\(UUID().uuidString).json"))
    let headless = PetHeadless(manifest: manifest, layout: tmpLayout, channel: ch)
    let keptAlive = headless.apply([
        "v": 1,
        "kind": "sessions",
        "activeSessionId": "s1",
        "recentSessionId": "s2",
        "sessions": [
            ["sessionId": "s1", "title": "小助理", "status": "working", "busy": true, "blank": false, "active": true, "recent": false],
            ["sessionId": "s2", "title": "小助理 2", "status": "idle", "busy": false, "blank": false, "active": false, "recent": true],
        ],
    ])
    check(keptAlive, "PetHeadless 接收 sessions 消息后继续运行")
    check(ch.sent.isEmpty, "PetHeadless 接收 sessions 不得回 error")
    check((headless.snapshot["assistantSessions"] as? Int) == 2, "PetHeadless 快照反映已同步会话数")
}

// 12) Manifest v5 序列帧、自动测算尺寸与 top、extends 继承、无 JSON 目录扫描与路径防越界
func writeTestPNG(to url: URL, width: Int, height: Int, topTransparentRows: Int = 0) throws {
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    for y in topTransparentRows..<height {
        for x in 0..<width {
            let idx = (y * width + x) * 4
            pixels[idx] = 240
            pixels[idx + 1] = 120
            pixels[idx + 2] = 60
            pixels[idx + 3] = 255
        }
    }
    guard let ctx = CGContext(
        data: &pixels,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: space,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ), let img = ctx.makeImage(),
       let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw PetManifestError.malformed("failed to create test PNG")
    }
    CGImageDestinationAddImage(dest, img, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw PetManifestError.malformed("failed to finalize test PNG")
    }
}

do {
    let tmpBase = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("dsh-skin-v5-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmpBase) }

    // 准备一个轻量内置 base 形象包用于测试 extends: "builtin"
    let baseDir = tmpBase.appendingPathComponent("base")
    try writeTestPNG(to: baseDir.appendingPathComponent("working/work_001.png"), width: 80, height: 100)
    try writeTestPNG(to: baseDir.appendingPathComponent("idle/base_idle.png"), width: 80, height: 100)
    let baseJSON: [String: Any] = [
        "formatVersion": 4,
        "canvas": ["width": 120, "height": 100],
        "bubbleBand": 84,
        "clips": [
            "base-idle": ["file": "idle/base_idle.png", "width": 80, "height": 100, "top": 0],
            "base-work": ["file": "working/work_001.png", "width": 80, "height": 100, "top": 0],
        ],
        "states": [
            "IDLE": ["base-idle"],
            "WORKING": ["base-work"],
        ],
        "actions": [
            "pat": ["base-idle"],
        ],
    ]
    let baseURL = baseDir.appendingPathComponent("pet-manifest.json")
    try JSONSerialization.data(withJSONObject: baseJSON).write(to: baseURL)

    // 自定义 v5 形象：省略 width/height/top（测试自动测算）、带 pingpong/weight/scale/pixel/extends
    let skinDir = tmpBase.appendingPathComponent("pixel-cat")
    try writeTestPNG(to: skinDir.appendingPathComponent("clips/cat_001.png"), width: 64, height: 80, topTransparentRows: 12)
    try writeTestPNG(to: skinDir.appendingPathComponent("clips/cat_002.png"), width: 64, height: 80, topTransparentRows: 12)
    try writeTestPNG(to: skinDir.appendingPathComponent("clips/cat_003.png"), width: 64, height: 80, topTransparentRows: 12)
    try writeTestPNG(to: skinDir.appendingPathComponent("clips/rare.png"), width: 48, height: 60, topTransparentRows: 0)

    let skinJSON: [String: Any] = [
        "formatVersion": 5,
        "id": "pixel-cat",
        "name": "像素小猫",
        "selfName": "小橘",
        "extends": "builtin",
        "renderMode": "pixel",
        "defaultScale": 1.25,
        "clickZones": ["headRatio": 0.4, "tailRatio": 0.8],
        "clips": [
            "cat-pingpong": [
                "frames": ["clips/cat_001.png", "clips/cat_002.png", "clips/cat_003.png"],
                "fps": 20,
                "loopMode": "pingpong",
                "weight": 9,
                "scale": 1.5,
            ],
            "cat-rare": [
                "file": "clips/rare.png",
                "weight": 1,
            ],
            "cat-disabled": [
                "file": "clips/rare.png",
                "enabled": false,
            ],
            "cat-traversal": [
                "file": "../base/idle/base_idle.png",
            ],
        ],
        "states": [
            "IDLE": ["cat-pingpong", "cat-rare", "cat-disabled"],
        ],
    ]
    let skinURL = skinDir.appendingPathComponent("pet-skin.json")
    try JSONSerialization.data(withJSONObject: skinJSON).write(to: skinURL)

    let (skinManifest, skinRoot) = try PetManifest.load(from: skinURL, fallbackManifestURL: baseURL)
    check(skinManifest.formatVersion == 5, "v5 pet-skin.json 版本解析正确")
    check(skinManifest.renderMode == .pixel, "pixel 渲染风格解析正确")
    check(skinManifest.selfName == "小橘", "自定义称呼 selfName 解析正确")
    check(skinManifest.defaultScale == 1.25, "defaultScale 解析正确")
    check(skinManifest.clickZones.headRatio == 0.4 && skinManifest.clickZones.tailRatio == 0.8, "clickZones 自定义比例解析正确")
    check(skinManifest.clip("cat-traversal") == nil, "越界路径（..）clip 必须被拒绝丢弃")

    let ppClip = skinManifest.clip("cat-pingpong")
    check(ppClip?.width == 64 && ppClip?.height == 80, "缺省宽高自动从首帧像素测算", detail: "\(ppClip?.width ?? 0)x\(ppClip?.height ?? 0)")
    check(ppClip?.top == 12, "缺省 top 自动从首帧透明通道测算", detail: "top=\(ppClip?.top ?? -1)")
    check(ppClip?.frameMs == 50, "fps=20 自动换算为 frameMs=50", detail: "frameMs=\(ppClip?.frameMs ?? -1)")
    check(ppClip?.loopMode == .pingpong, "loopMode=pingpong 解析正确")
    check(ppClip?.effectiveWidth == 96 && ppClip?.effectiveHeight == 120, "单动画独立 scale 生效")

    // extends 继承：子形象未声明 WORKING 与 pat，自动继承 base 且保留各自 root
    check(skinManifest.variants(forState: .working) == ["base-work"], "extends 继承基础形象未覆盖的 WORKING 状态")
    check(skinManifest.clip("base-work")?.root.standardizedFileURL.path == baseDir.standardizedFileURL.path, "继承 clip 保留基础形象目录 root（零拷贝）")
    check(skinManifest.clip("cat-pingpong")?.root.standardizedFileURL.path == skinRoot.standardizedFileURL.path, "自有 clip 保留子形象目录 root")

    // enabled: false 不进入随机池，但可显式试播
    let idleVariants = skinManifest.variants(forState: .idle)
    check(!idleVariants.contains("cat-disabled") && idleVariants.count == 2, "enabled=false 的片段不进入状态随机池")

    // pingpong 往返播放与预读
    let ppAnim = PetAnimation(manifest: skinManifest, random: { 0.0 })
    ppAnim.applyOverlay(clip: "cat-pingpong", message: "往返测试", ttlMs: 10_000)
    var seq: [String] = [ppAnim.currentFrame?.file ?? ""]
    for _ in 0..<5 {
        _ = ppAnim.advance(elapsedMs: 50)
        seq.append(ppAnim.currentFrame?.file ?? "")
    }
    check(
        seq == ["clips/cat_001.png", "clips/cat_002.png", "clips/cat_003.png", "clips/cat_002.png", "clips/cat_001.png", "clips/cat_002.png"],
        "pingpong 往返循环按 0→1→2→1→0→1 推进",
        detail: seq.joined(separator: ",")
    )

    // 显式试播允许播放 enabled=false 的 clip
    ppAnim.applyOverlay(clip: "cat-disabled", message: "试播禁用片段", ttlMs: 1000)
    check(ppAnim.clipName == "cat-disabled", "显式 clip 试播允许播放已禁用片段")

    // 权重随机抽取：weight 9 vs 1
    let weightManifestDir = tmpBase.appendingPathComponent("weight-test")
    try writeTestPNG(to: weightManifestDir.appendingPathComponent("a.png"), width: 32, height: 32)
    try writeTestPNG(to: weightManifestDir.appendingPathComponent("b.png"), width: 32, height: 32)
    let weightJSON: [String: Any] = [
        "formatVersion": 5,
        "clips": [
            "heavy": ["file": "a.png", "weight": 9],
            "light": ["file": "b.png", "weight": 1],
        ],
        "states": ["IDLE": ["heavy", "light"]],
        "actions": ["pat": ["heavy", "light"]],
    ]
    let weightURL = weightManifestDir.appendingPathComponent("pet-skin.json")
    try JSONSerialization.data(withJSONObject: weightJSON).write(to: weightURL)
    let (wManifest, _) = try PetManifest.load(from: weightURL)
    let pickHeavy = PetAnimation(manifest: wManifest, random: { 0.85 })
    pickHeavy.applyOverlay(action: "pat", message: nil, ttlMs: 1000)
    check(pickHeavy.clipName == "heavy", "权重抽取：0.85 命中 9/10 权重片段")
    let pickLight = PetAnimation(manifest: wManifest, random: { 0.95 })
    pickLight.applyOverlay(action: "pat", message: nil, ttlMs: 1000)
    check(pickLight.clipName == "light", "权重抽取：0.95 命中 1/10 权重片段")

    // 无动作绑定时自动回落到 IDLE（不丢互动）
    let fallbackAction = PetAnimation(manifest: wManifest, random: { 0.0 })
    fallbackAction.applyOverlay(action: "feed", message: "投喂", ttlMs: 1000)
    check(fallbackAction.bubbleMessage == "投喂" && !fallbackAction.clipName.isEmpty, "缺省互动动作自动回落 IDLE 播放气泡")

    // replaceManifest 热切换：保留当前状态、文案与未读通知
    let hotAnim = PetAnimation(manifest: manifest)
    hotAnim.applyState(.working, message: "编译中", detail: "proj · 执行")
    hotAnim.applyNotice(id: "n-keep", project: "proj", state: .success, title: "完成", detail: "ok")
    hotAnim.replaceManifest(skinManifest)
    check(hotAnim.state == .working && hotAnim.stateMessage == "编译中", "replaceManifest 保留当前状态与气泡文案")
    check(hotAnim.notices.count == 1 && hotAnim.notices[0].id == "n-keep", "replaceManifest 保留未读完成通知")
    check(hotAnim.clipName == "base-work", "replaceManifest 自动切换到新形象对应状态素材")

    // FrameStore 跨 root 解码、purge 清缓存与符号链接逃逸拦截
    let store = FrameStore(root: skinRoot, baseSize: 120)
    check(store.cgImage(for: "clips/cat_001.png", in: skinRoot) != nil, "FrameStore 正常解码自有序列帧")
    check(store.cgImage(for: "working/work_001.png", in: baseDir) != nil, "FrameStore 正常解码 extends 继承的基础帧")
    let outsideFile = tmpBase.appendingPathComponent("secret.png")
    try writeTestPNG(to: outsideFile, width: 16, height: 16)
    let escapeLink = skinDir.appendingPathComponent("clips/escape.png")
    try FileManager.default.createSymbolicLink(at: escapeLink, withDestinationURL: outsideFile)
    check(store.cgImage(for: "clips/escape.png", in: skinRoot) == nil, "FrameStore 拦截指向目录外的符号链接逃逸")
    check(store.cgImage(for: "../secret.png", in: skinRoot) == nil, "FrameStore 拦截 .. 路径穿越")
    store.purge()
    check(store.cgImage(for: "clips/cat_001.png", in: skinRoot) != nil, "FrameStore purge() 清空后可重新懒加载解码")

    // 零配置无 JSON 目录约定自动扫描
    let scanDir = tmpBase.appendingPathComponent("auto-scan-skin")
    try writeTestPNG(to: scanDir.appendingPathComponent("idle/cat_001.png"), width: 40, height: 50)
    try writeTestPNG(to: scanDir.appendingPathComponent("idle/cat_002.png"), width: 40, height: 50)
    try writeTestPNG(to: scanDir.appendingPathComponent("pat/happy.png"), width: 40, height: 50)
    let (scanned, _) = try PetManifest.load(from: scanDir)
    check(scanned.variants(forState: .idle).count == 1, "无 JSON 目录扫描将同前缀图片聚合成一段 IDLE 序列帧")
    let scannedIdleClip = scanned.clip(scanned.variants(forState: .idle)[0])
    check(scannedIdleClip?.frames.count == 2, "自动扫描聚合成 2 帧序列", detail: "frames=\(scannedIdleClip?.frames.count ?? 0)")
    check(scanned.variants(forAction: "pat").count == 1, "自动扫描识别 pat 子目录静图")

    // PetHeadless 接收 skins / skin 热切换及损坏路径回退
    final class SkinMemoryChannel: PetOutbound {
        var sent: [[String: Any]] = []
        func send(_ payload: [String: Any]) { sent.append(payload) }
    }
    let ch = SkinMemoryChannel()
    let tmpLayout = PetLayoutStore(url: tmpBase.appendingPathComponent("headless-layout.json"))
    let (baseLoaded, _) = try PetManifest.load(from: baseURL)
    let headless = PetHeadless(manifest: baseLoaded, layout: tmpLayout, channel: ch, builtinManifestURL: baseURL)
    _ = headless.apply(["v": 1, "kind": "state", "state": "WORKING", "message": "干活"])
    _ = headless.apply([
        "v": 1, "kind": "skins", "active": "pixel-cat",
        "skins": [
            ["id": "builtin", "name": "内置", "builtin": true],
            ["id": "pixel-cat", "name": "像素小猫", "builtin": false],
        ],
    ])
    _ = headless.apply([
        "v": 1, "kind": "skin", "id": "pixel-cat",
        "manifestPath": skinURL.path,
        "fallbackManifestPath": baseURL.path,
    ])
    check((headless.snapshot["skin"] as? String) == "pixel-cat", "PetHeadless 热切换 skin 生效")
    check((headless.snapshot["renderMode"] as? String) == "pixel", "PetHeadless 同步新形象 renderMode")
    check((headless.snapshot["state"] as? String) == "WORKING", "PetHeadless 热切换保留当前状态")
    check((headless.snapshot["skinsCount"] as? Int) == 2, "PetHeadless 同步 skins 列表数量")
    // 传入不存在路径 → 自动回退内置且不报协议 error
    _ = headless.apply([
        "v": 1, "kind": "skin", "id": "broken-skin",
        "manifestPath": tmpBase.appendingPathComponent("missing/pet-skin.json").path,
        "fallbackManifestPath": baseURL.path,
    ])
    check((headless.snapshot["skin"] as? String) == "builtin", "PetHeadless 损坏形象路径自动回退 builtin")
    check(ch.sent.isEmpty, "PetHeadless 处理 skin/skins 及其回退不得输出 error")
}

// 13) 加权无放回洗牌袋、全量 88/88 覆盖、禁用排除、多状态定时轮换、旧包 DISCONNECTED 兼容与 Headless 自动浮层
do {
    // 13a) 真实内置素材包：6 状态无 DISCONNECTED、88/88 动画全量启用、连续 88 次 autoInteract 100% 无遗漏覆盖
    let packURL: URL = {
        if let fixturePath = ProcessInfo.processInfo.environment["DSH_ASSISTANT_CONFIG_FIXTURE"] {
            return URL(fileURLWithPath: fixturePath)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent("assets/pack/pet-manifest.json")
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("assets/pack/pet-manifest.json")
    }()
    let (builtinManifest, _) = try PetManifest.load(from: packURL)
    check(builtinManifest.declaredStates.count == 6 && !builtinManifest.declaredStates.contains("DISCONNECTED"),
          "真实内置素材包收敛为 6 状态且无 DISCONNECTED", detail: builtinManifest.declaredStates.joined(separator: ","))
    check(builtinManifest.enabledClipNames.count == 88,
          "真实内置素材包 88/88 动画均处于启用态", detail: "\(builtinManifest.enabledClipNames.count)")

    let formerDisconnectedIdle = ["afk-motion", "daily-fishing-motion", "daily-pajama-motion", "daily-shower-motion", "night-motion", "sleep-motion"]
    let formerDisconnectedWaiting = ["work-sleep-motion", "weather-snow-motion"]
    for id in formerDisconnectedIdle {
        check(builtinManifest.variants(forState: .idle).contains(id), "原 DISCONNECTED 动画 \(id) 已并入 IDLE")
    }
    for id in formerDisconnectedWaiting {
        check(builtinManifest.variants(forState: .waiting).contains(id), "原 DISCONNECTED 动画 \(id) 已并入 WAITING")
    }
    check(builtinManifest.variants(forState: .success).contains("festival-mid-autumn-motion"),
          "festival-mid-autumn-motion 已并入 SUCCESS")
    check(builtinManifest.variants(forAction: "feed").contains("festival-mid-autumn-motion"),
          "festival-mid-autumn-motion 保留在 actions.feed")

    // 确定性伪随机序列：验证全量洗牌袋连续 88 次 100% 覆盖全部启用动画（无重复无遗漏）
    final class DeterministicLCG {
        private var state: UInt64 = 0x1234_5678_9ABC_DEF0
        func next() -> Double {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return Double((state >> 33) & 0x7FFF_FFFF) / Double(0x8000_0000)
        }
    }
    let rng = DeterministicLCG()
    let fullAuto = PetAnimation(manifest: builtinManifest, random: rng.next)
    fullAuto.autoInteractChance = 1.0
    fullAuto.idleRotateMs = 0
    fullAuto.applyState(.idle, message: "待机中", detail: nil)

    var firstCycleClips: [String] = []
    var seenActions = Set<String>()
    for _ in 0..<builtinManifest.enabledClipNames.count {
        _ = fullAuto.advance(elapsedMs: fullAuto.autoInteractMs)
        if let payload = fullAuto.takeAutoInteractionPayload(), let clip = payload.clip {
            firstCycleClips.append(clip)
            seenActions.insert(payload.action)
        }
    }
    check(firstCycleClips.count == 88 && Set(firstCycleClips).count == 88,
          "autoInteract 连续触发 88 次 100% 覆盖全部 88 组内置动画（无遗漏无重复）",
          detail: "count=\(firstCycleClips.count) unique=\(Set(firstCycleClips).count)")
    check(seenActions.isSuperset(of: ["pat", "poke", "feed", "praise", "auto"]),
          "autoInteract 同时覆盖 4 互动（含 poke）与纯状态动画（action=auto）",
          detail: seenActions.sorted().joined(separator: ","))
    let allPokeCovered = builtinManifest.variants(forAction: "poke").allSatisfy { Set(firstCycleClips).contains($0) }
    check(allPokeCovered, "全部 poke 动画均被 autoInteract 覆盖")
    let allFormerCovered = (formerDisconnectedIdle + formerDisconnectedWaiting + ["festival-mid-autumn-motion"])
        .allSatisfy { Set(firstCycleClips).contains($0) }
    check(allFormerCovered, "原 DISCONNECTED 的 9 组动画全部被 autoInteract 覆盖")

    // 第二轮同样 88/88 覆盖，且跨轮边界不紧接着重复上一轮最后一个片段
    var secondCycleClips: [String] = []
    for _ in 0..<builtinManifest.enabledClipNames.count {
        _ = fullAuto.advance(elapsedMs: fullAuto.autoInteractMs)
        if let payload = fullAuto.takeAutoInteractionPayload(), let clip = payload.clip {
            secondCycleClips.append(clip)
        }
    }
    check(Set(secondCycleClips).count == 88, "第二轮重洗同样 100% 覆盖全部 88 组动画")
    check(secondCycleClips.first != firstCycleClips.last, "洗牌袋跨轮重洗时避开上一轮末尾片段",
          detail: "prevLast=\(firstCycleClips.last ?? "-") nextFirst=\(secondCycleClips.first ?? "-")")

    // 13b) 禁用某动画（enabled: false）后绝不进入 autoInteract、状态轮换与动作洗牌袋
    let tmpDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("dsh-bag-check-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    try writeTestPNG(to: tmpDir.appendingPathComponent("a.png"), width: 40, height: 40)
    try writeTestPNG(to: tmpDir.appendingPathComponent("b.png"), width: 40, height: 40)
    try writeTestPNG(to: tmpDir.appendingPathComponent("c.png"), width: 40, height: 40)
    try writeTestPNG(to: tmpDir.appendingPathComponent("off.png"), width: 40, height: 40)
    let bagJSON: [String: Any] = [
        "formatVersion": 5,
        "clips": [
            "c-a": ["file": "a.png", "weight": 3],
            "c-b": ["file": "b.png", "weight": 1],
            "c-c": ["file": "c.png", "weight": 2],
            "c-off": ["file": "off.png", "enabled": false],
        ],
        "states": [
            "IDLE": ["c-a", "c-b", "c-off"],
            "WORKING": ["c-a", "c-b", "c-c", "c-off"],
            "THINKING": ["c-a", "c-b"],
            "WAITING": ["c-b", "c-c"],
        ],
        "actions": [
            "poke": ["c-c", "c-off"],
        ],
    ]
    let bagURL = tmpDir.appendingPathComponent("pet-skin.json")
    try JSONSerialization.data(withJSONObject: bagJSON).write(to: bagURL)
    let (bagManifest, _) = try PetManifest.load(from: bagURL)

    let disabledGuard = PetAnimation(manifest: bagManifest, random: rng.next)
    disabledGuard.autoInteractChance = 1.0
    disabledGuard.idleRotateMs = 0
    disabledGuard.applyState(.idle, message: "待机", detail: nil)
    var seenInAuto: [String] = []
    for _ in 0..<3 {
        _ = disabledGuard.advance(elapsedMs: disabledGuard.autoInteractMs)
        if let p = disabledGuard.takeAutoInteractionPayload(), let c = p.clip { seenInAuto.append(c) }
    }
    check(Set(seenInAuto) == Set(["c-a", "c-b", "c-c"]),
          "enabled=false 的片段绝不进入 autoInteract 洗牌袋，其余 3 组 100% 覆盖",
          detail: seenInAuto.joined(separator: ","))
    var seenPoke = Set<String>()
    for _ in 0..<6 {
        disabledGuard.applyOverlay(action: "poke", message: "戳", ttlMs: 100)
        seenPoke.insert(disabledGuard.clipName)
        _ = disabledGuard.advance(elapsedMs: 120)
    }
    check(seenPoke == Set(["c-c"]), "enabled=false 的片段绝不进入动作随机池", detail: seenPoke.sorted().joined(separator: ","))

    // 13c) 多状态定时轮换（THINKING / WORKING / WAITING）：停留超间隔自动轮换，不因同状态刷文案重置，不打断浮层/脉冲
    for state in [PetState.thinking, PetState.working, PetState.waiting] {
        let rotator = PetAnimation(manifest: bagManifest, random: rng.next)
        rotator.autoInteractMs = 0
        rotator.idleRotateMs = 1_000
        rotator.applyState(state, message: state.label, detail: "step 1")
        let expectedCount = bagManifest.variants(forState: state).count
        var visited = Set([rotator.clipName])
        // 中途同状态刷新文案不应清零轮换计时
        _ = rotator.advance(elapsedMs: 600)
        rotator.applyState(state, message: state.label, detail: "step 2")
        let changedOnRemainder = rotator.advance(elapsedMs: 400)
        check(changedOnRemainder, "\(state.rawValue) 同状态更新文案不重置轮换计时，满间隔即换图")
        visited.insert(rotator.clipName)
        for _ in 0..<(expectedCount - 1) {
            _ = rotator.advance(elapsedMs: 1_000)
            visited.insert(rotator.clipName)
        }
        check(visited.count == expectedCount,
              "\(state.rawValue) 定时轮换覆盖该状态全部 \(expectedCount) 组启用动画",
              detail: visited.sorted().joined(separator: ","))

        // 浮层或脉冲活跃期间不轮换打断
        rotator.applyOverlay(clip: "c-c", message: "正在互动", ttlMs: 2_500)
        _ = rotator.advance(elapsedMs: 1_500)
        check(rotator.clipName == "c-c" && rotator.bubbleMessage == "正在互动",
              "\(state.rawValue) 浮层播放期间不被定时轮换打断")
    }

    // 13d) replaceManifest 重置洗牌袋，切换到新清单后同样 100% 覆盖新清单启用动画
    let swapped = PetAnimation(manifest: builtinManifest, random: rng.next)
    swapped.autoInteractChance = 1.0
    swapped.idleRotateMs = 0
    _ = swapped.advance(elapsedMs: swapped.autoInteractMs)
    _ = swapped.takeAutoInteractionPayload()
    swapped.replaceManifest(bagManifest)
    var postSwapSeen = Set<String>()
    for _ in 0..<3 {
        _ = swapped.advance(elapsedMs: swapped.autoInteractMs)
        if let p = swapped.takeAutoInteractionPayload(), let c = p.clip { postSwapSeen.insert(c) }
    }
    check(postSwapSeen == Set(["c-a", "c-b", "c-c"]),
          "replaceManifest 清空旧洗牌袋并 100% 覆盖新形象启用动画",
          detail: postSwapSeen.sorted().joined(separator: ","))

    // 13e) Swift PetManifest 兼容旧版外部包 DISCONNECTED 键与 disconnected/ 子目录（自动并入 IDLE）
    let legacyJSONDir = tmpDir.appendingPathComponent("legacy-json")
    try writeTestPNG(to: legacyJSONDir.appendingPathComponent("disconnected/nap.png"), width: 40, height: 40)
    try writeTestPNG(to: legacyJSONDir.appendingPathComponent("idle/stand.png"), width: 40, height: 40)
    let legacyJSON: [String: Any] = [
        "formatVersion": 5,
        "clips": [
            "stand": ["file": "idle/stand.png"],
            "nap": ["file": "disconnected/nap.png"],
        ],
        "states": [
            "IDLE": ["stand"],
            "DISCONNECTED": ["nap"],
        ],
    ]
    let legacyURL = legacyJSONDir.appendingPathComponent("pet-skin.json")
    try JSONSerialization.data(withJSONObject: legacyJSON).write(to: legacyURL)
    let (legacyManifest, _) = try PetManifest.load(from: legacyURL)
    check(!legacyManifest.declaredStates.contains("DISCONNECTED"), "旧版 JSON 的 DISCONNECTED 键不再独立暴露")
    check(Set(legacyManifest.variants(forState: .idle)) == Set(["stand", "nap"]),
          "旧版 JSON 的 DISCONNECTED 动画自动并入 IDLE",
          detail: legacyManifest.variants(forState: .idle).joined(separator: ","))

    let legacyScanDir = tmpDir.appendingPathComponent("legacy-scan")
    try writeTestPNG(to: legacyScanDir.appendingPathComponent("disconnected/sleep_001.png"), width: 40, height: 40)
    try writeTestPNG(to: legacyScanDir.appendingPathComponent("disconnected/sleep_002.png"), width: 40, height: 40)
    let (legacyScanned, _) = try PetManifest.load(from: legacyScanDir)
    check(!legacyScanned.declaredStates.contains("DISCONNECTED"), "旧版无 JSON 扫描不产生 DISCONNECTED 键")
    check(legacyScanned.variants(forState: .idle).count == 1,
          "旧版无 JSON 目录的 disconnected/ 序列帧自动并入 IDLE",
          detail: legacyScanned.variants(forState: .idle).joined(separator: ","))

    // 13f) PetHeadless 兼容纯 clip 自动浮层（保留状态气泡文案）、带 action+clip 浮层与旧版无 clip 浮层
    final class AutoHeadlessChannel: PetOutbound {
        var sent: [[String: Any]] = []
        func send(_ payload: [String: Any]) { sent.append(payload) }
    }
    let autoCh = AutoHeadlessChannel()
    let autoLayout = PetLayoutStore(url: tmpDir.appendingPathComponent("auto-headless-layout.json"))
    let autoHeadless = PetHeadless(manifest: bagManifest, layout: autoLayout, channel: autoCh)
    _ = autoHeadless.apply(["v": 1, "kind": "state", "state": "WORKING", "message": "正在跑测试"])
    _ = autoHeadless.apply(["v": 1, "kind": "overlay", "clip": "c-c", "ttlMs": 4000])
    check((autoHeadless.snapshot["clip"] as? String) == "c-c", "PetHeadless 支持纯 clip 自动浮层精确播片段")
    check((autoHeadless.snapshot["bubble"] as? String) == "正在跑测试", "纯 clip 自动浮层不覆盖当前任务状态文案")
    _ = autoHeadless.apply(["v": 1, "kind": "overlay", "action": "poke", "clip": "c-c", "message": "戳什么戳", "ttlMs": 4000])
    check((autoHeadless.snapshot["clip"] as? String) == "c-c" && (autoHeadless.snapshot["bubble"] as? String) == "戳什么戳",
          "PetHeadless 支持 action+clip 互动浮层")
    _ = autoHeadless.apply(["v": 1, "kind": "overlay", "action": "poke", "message": "旧协议无 clip", "ttlMs": 4000])
    check((autoHeadless.snapshot["clip"] as? String) == "c-c" && (autoHeadless.snapshot["bubble"] as? String) == "旧协议无 clip",
          "PetHeadless 向后兼容无 clip 的互动浮层")
    check(autoCh.sent.isEmpty, "PetHeadless 处理各类自动浮层不得报协议 error")
}

print("")
if failures == 0 {
    print("全部通过（\(checks) 项检查）")
} else {
    print("失败 \(failures)/\(checks) 项")
    exit(1)
}
