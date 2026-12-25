<div align="center">

# DSH小助手 🐋

**统一整理多源工作会话与录音、构建交互式记忆图谱、并配备常驻右侧协作对话与原生桌面宠物的 DSH 个人助理。**

入口属于 DSH，生命周期属于 DSH，显示层属于桌面。

[信息工作台](#信息工作台) · [初始化配置手册](docs/setup-guide.md) · [使用](#使用) · [外观与互动](#外观与互动) · [参考与致谢](#参考与致谢) · [已知边界](#已知边界)

[![npm](https://img.shields.io/npm/v/dsh-assistant?label=npm)](https://www.npmjs.com/package/dsh-assistant) · [![license](https://img.shields.io/badge/license-MIT-success)](LICENSE) · ![platform](https://img.shields.io/badge/platform-macOS%2013%2B-lightgrey) · ![DSH](https://img.shields.io/badge/DSH-plugin-4B6BFB)

</div>

DSH小助手不是需要单独启动的桌宠应用：它由 DSH 插件拉起，跟着 DSH 一起启动和退出，
以透明、无边框、始终置顶的原生窗口待在桌面上。切到 VS Code、浏览器或全屏应用之后，
照样能看到 DSH 当前在思考、在执行、在等你确认，还是已经完成。

它只显示**真实发生的事**：桌面宠物是纯状态透传与提醒端 —— 不读屏幕、不在后台悄悄跑总结、
不编造完成度。几个项目一起跑时，气泡只给两行关键信息：谁在跑、谁在等你。

> macOS（Apple Silicon / Intel 通用二进制）· 包里自带编译好的 helper 与素材包，
> 装完就能跑，不需要 Xcode

## 信息工作台

DSH 左侧导航 → **小助理**，采用「左侧结构化工作台 + 右侧常驻小助理对话」分栏协作布局（详见 [v3 架构方案与实施路线](docs/workbench-v3-architecture-plan.md)）：

- 在 **「今日」** 添加待办，用「需处理」集中查看等待审批、回复或处理异常的工作。「开始推进」用于跟踪进度。「更多操作 → 派单」可选工作区和读写模式，确认后创建工单。「计划与代办」可以管理固定例行、动态计划和小助理定时执行的任务。
- **统一三层领域模型（L0/L1 → L2 → L3）**：
  - **L0/L1 输入与不可变情景账本**：通过 `SourceAdapter` 统一接入 DSH 工作区会话（白名单制）、钉钉 A1 录音（本地 MLX ASR / 云端逐字稿）以及用户在工作台的显式设定与校准（`WorkbenchUserInputAdapter`，0 LLM 确定性路由）。
  - **L2 统一记忆建模**：所有事实、断言、人物、项目与关系唯一经 `applyPlan()` 提交并携带逐字 L1 原文出处；四态核实闭环（已确认 / 待核实 / 存在分歧 / 历史归档），每条待核实或冲突条目均支持原地「确认 / 否定 / 裁决」或引用给小助理协作排查。
  - **L3 场景投影** 在「简报」中展示 1 条主关注、最多 2 条次关注和「已下沉」列表，可以拉回或忽略。简报的置顶、暂缓与筛选保存在 L3 `view_preferences`，不修改 L2 事实模型。
- **全画布交互记忆图谱（Cytoscape.js）**：「记忆」页提供项目复合框包裹事情的多对多关系图谱，支持层级（dagre）/ 聚簇（fcose）布局切换、1-hop Focus & Fade 高亮、时间轴过滤、滑动 Inspector 抽屉及疑似重复实体对照合并；「事情详情」页专注线性时间发展脉络与逐字原始依据。
- **常驻右侧小助理协作栏 + 三通道区域引用 + 提案卡确认（方案 A）**：
  - 自动在跨 OS 固定隐藏目录创建并持久复用唯一专属「小助理」会话（无需手动绑定，永久隔离出业务采集，允许使用 DSH 通用工具查证工作区代码与文档）。
  - 支持 **卡片 Hover 引用 / Inspector 式点选页面区域（`Alt+R`）/ 全文划词引用**，在对话中渲染原生引用芯片并支持点击**反向跳转并脉冲高亮**左侧目标区域。
  - 对话探索过程不自动污染 L2；小助理查证后通过 `dsh_assistant_propose_changes` 在对话内渲染交互式「记忆变更提案卡」（含改前/改后对比、支撑原文、乐观锁校验与逐项勾选），仅当用户点击「确认应用」后才正式写入 L2，并支持一键撤销。
- 右上角 **「设置」** 分为「工作区」「语音与设备」「分析模型」，切换分类会保留草稿。点击「今日待办」下方的整理时间，可直接调整整理间隔和静默时段。Token 预算、账本、熔断器与全量重算在「用量与运维」中管理。
- **「来源与同步」** 和 **「记忆设置」** 都可从「设置」菜单进入。前者可同步会话和录音、确认声纹、查看转写与整理记录，后者可选择记忆模式、管理收录与检索范围，并查看 novaMemory 的运行状态。两个页面均可直接切换到「记忆图谱」。

工作台要求 DSH **0.2.2-rc.1 及以上（兼容 0.2 与 0.3 版本）**与支持 `node:sqlite` 的 Node（≥22.13）。界面使用 DSH 主题和容器尺寸，支持窄面板与明暗主题。

## 状态展示

六个耐久状态各自有动作与文案，同一状态还会按加权洗牌袋随机换姿势，不会一直重复同一张图。

| 待机 | 思考 |
| --- | --- |
| ![待机中](assets/readme/status-idle.png) | ![正在思考](assets/readme/status-thinking.png) |

| 执行 | 等你确认 |
| --- | --- |
| ![正在执行](assets/readme/status-working.png) | ![等你确认](assets/readme/status-waiting.png) |

| 完成 | 出错 |
| --- | --- |
| ![任务完成](assets/readme/status-success.png) | ![任务出错](assets/readme/status-error.png) |

多项目并行：

![多项目并行](assets/readme/parallel.png)

**子任务也算在进行中**：会话派出子 Agent（或后台跑着别的活）时，就算它自己的回合已经
结束，桌面上那个项目仍然是 ● —— 气泡说「子任务在跑，我盯着」，直到最后一个子任务收工。
设置里的「含子 Agent」打开后，子会话会自己占一格，父项目就不再重复显示这份工作。

完成、出错、**等你确认**各会另起一条通知，独立于状态气泡钉在宠物上方，
点一下就把 DSH 窗口带到最前、并切到那个会话（macOS 上靠激活 DeepSeek Harness 本体）——
状态气泡可能正被别的项目占着，通知不会。
用户正在 DSH 前台查看的会话完成时，不再额外弹出完成通知；切到其他会话或离开 DSH 后，
完成提醒照常显示。

| 完成通知 | 等你确认（这条也能点） |
| --- | --- |
| ![完成通知](assets/readme/notice.png) | ![等你确认通知](assets/readme/waiting-notice.png) |

## 使用

> 首次接入推荐先看完整 [新用户初始化配置手册](docs/setup-guide.md)（包含最小 5 分钟接入、本地 MLX ASR、Mac/A1 听觉采集、钉钉 DWS、远端 GPU 语音中枢与 rclone 加密双区云备配置）。

### 装到 DSH 里

```bash
dsh plugin --profile desktop add dsh-assistant
```

`--profile` 填你实际在用的那个（桌面端是 `desktop`，Web 端是 `web`）。
这条命令背后是 pnpm：装完包之后，它会**自动**把声明了 `dsh.bundle` 的依赖加进
profile 的 `dsh.profile.bundles` —— 不用手改 `package.json`。

包里带着编译好的 macOS helper 与素材包（44MB），装完就能跑，不需要 Xcode。

重启 DSH 后，桌面右下角会出现宠物，设置里多出一页「DSH小助手」（左侧导航里）。

以后升级：

```bash
dsh plugin --profile desktop update dsh-assistant
```

### 想跟着最新提交跑

npm 上是发版快照；想用 GitHub 上最新的 `main`：

```bash
dsh plugin --profile desktop add github:vianvio/dsh-assistant
```

### 改这个插件本身

改用 link，改完不用重装：

```bash
git clone https://github.com/vianvio/dsh-assistant.git ~/dsh-assistant
dsh plugin --profile desktop add link:$HOME/dsh-assistant
```

### 自己构建（可选）

包里带了编译好的 macOS helper 与素材包，上面三种装法**都用不到这些命令**；
只有改了原生端或想换素材时才需要：

```bash
npm run build:helper    # 编译原生 helper（需要 Xcode 命令行工具）
npm run build:pack      # 重新生成素材包
npm run verify          # 自检：素材 / helper / 模块 / 握手 / 状态归约
npm test                # Node 单测（含真实 DSH 设置服务的集成用例）
npm run probe           # 不经 DSH，直接驱动宠物跑一遍状态与动作（肉眼验收）
```

`npm test` 里那几条集成用例要拿**真的** `schemastery` / `dsh-settings` 跑（假实现测不出设置页
认不认我们的 schema）。桌面端把 DSH 装在 `app.asar` 里、`$DSH_HOME` 下没有这些包，所以先解一份：

```bash
DSH_ASSISTANT_DSH_PACKAGES=$(npm run -s dsh:packages) npm test
```

解出来的那份放在 `$DSH_HOME/cache/dsh-packages/<DSH 版本>/`，同一个版本只会解一次。

## 外观与互动

宠物的开关仍在设置里的「DSH小助手」一页；工作台的数据源与分析模型配置在工作台右上角「设置」内：

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | 开 | 关闭后立即收起桌面窗口 |
| `skin` | `builtin` | 当前宠物形象包 ID（自定义形象存于 `$DSH_HOME/dsh-assistant/skins/`，右键菜单「切换形象 ▸」支持热切） |
| `skinPath` | 空 | 可选外部形象目录路径（优先级高于 `skin`，低于 `DSH_ASSISTANT_ASSET_ROOT`） |
| `scale` | 0.4 | 0.15 – 2.0，1 = 原始尺寸；右键菜单有 40% / 55% / 70% / 100% 四挡 |
| `bubbleEnabled` | 开 | 是否显示气泡 |
| `bubbleTheme` | `light` | 浅色气泡配黑字，深色配白字 |
| `reducedMotion` | 关 | 减少动效 |
| `soundEnabled` | 关 | 完成 / 出错时响一声 |
| `includeSubagents` | 关 | 允许子 Agent 抢占宠物状态 |
| `autoInteract` | 开 | 自己找点事做：状态停留够久就随机来一次互动 |
| `autoInteractSeconds` | 10 | 上面那件事的判定间隔（5 – 300 秒），每隔这么久掷一次 30% 的骰子 |

宠物可以直接拖着走：位置记在本机（`$DSH_HOME/dsh-assistant/layout.json`），上面这些偏好
交给 DSH 存 —— 0.2 起写在 profile 补丁里（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`
的 `dsh-assistant` 段），重启也在；0.1 那代写 `settings.yaml`。

**自己找点事做**：任意状态**连续维持**一个间隔（默认 10 秒），就有 30% 概率随机来一次
投喂点心 / 夸夸它 / 摸摸头；浮层还在播的时候不打扰你。嫌闹就把间隔调大，或者直接关掉。

右键菜单：**切换形象 ▸ / 投喂点心 / 戳一下 / 夸夸它 / 摸摸头 / 回到原位**。
左键点身体也会摸头，四个互动动作在菜单、点击、设置面板三处是同一套。

> 想要换成自己的序列帧角色或像素风宠物？直接在设置页「DSH小助手 → 宠物形象与动画」上传序列帧即可热切换，无需重编译，详见 **[自定义形象与序列帧配置指南](docs/pet-skin-guide.md)**。

## 参考与致谢

这个项目的两半（**画面**与**状态**）都站在别人的成果上。没有下面这两个仓库，
就不会有现在的 dsh-assistant —— 特此致谢。

### 🐋 角色素材 · [Sutera-Diffusus/dsh-whale-musume](https://github.com/Sutera-Diffusus/dsh-whale-musume)

> MIT License · Copyright © 2026 **Sutera-Diffusus**
> DeepSeek Harness 桌宠插件：元气鲸鱼娘陪你写代码

本项目默认的 **88 段角色素材全部来自这个仓库**。上游是静态姿态图，我们做了三件加工：
统一高度（切状态时角色大小不跳）、按显示尺寸烘焙成 WebP、其中一部分用百炼图生视频
生成微动作再抠像对齐成序列帧。

**加工不改变上游的许可与署名要求：角色形象版权仍归原作者**，本项目只以 MIT 分发代码与
加工后的素材。想换成自己的角色：把图丢进一个目录，改 `scripts/build_pack.py` 顶部的
`STATE_ASSETS` / `ACTION_ASSETS`，重跑 `npm run build:pack` —— 宿主与原生端都不用改。

### 🐟 原生悬浮窗骨架 · [QCYTSN/dsh-dafeiyu](https://github.com/QCYTSN/dsh-dafeiyu)

> MIT License · Copyright © 2026 **QCYTSN**

「原生透明面板 + stdio JSON 协议 + 会话事件归约」这条路线，是这个仓库用**生产代码**先跑通的。
我们照着它做，省掉了"原生方案在 DSH 里到底行不行"那一段最贵的试错；之后在帧内存、
VoiceOver 可访问性、僵尸进程与布局持久化上各自做了加固。

### 其它

- 素材生成依赖 **阿里云百炼**（图生视频模型），管线脚本在 `scripts/`；
- 配色与排版参考了 DSH 自身的界面规范（深/浅两套气泡配色）。

完整署名与许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 已知边界

- **平台**：原生 helper 目前只有 macOS（AppKit）。Windows/Linux 要么重写面板层，
  要么退回 Electron 子窗口方案（会失去「全屏应用之上」这一条）。
- **分发**：.app 是 ad-hoc 签名。别人从浏览器下载会被 Gatekeeper 拦，正式分发需要
  Developer ID + 公证。
- **素材体积**：`assets/pack` 约 46MB（88 段 × 30 帧）；`assets/motion` 另有几百 MB
  的源 MP4，已加进 `.gitignore`。
- **素材来源**：默认取自 [dsh-whale-musume](https://github.com/Sutera-Diffusus/dsh-whale-musume)
  （MIT, © 2026 Sutera-Diffusus，见[参考与致谢](#参考与致谢)）。想换角色：
  把图丢进一个目录、改 `scripts/build_pack.py` 顶部的 `STATE_ASSETS` / `ACTION_ASSETS`，
  重跑 `npm run build:pack` 即可，宿主与原生端都不用改。
