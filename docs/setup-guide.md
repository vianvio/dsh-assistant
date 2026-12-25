# DSH 小助手（`dsh-assistant`）新用户初始化配置手册

这份手册面向首次接入的新用户：**第 1 节（5 分钟）即可完成核心工作台与桌面宠物接入**；其余听觉采集、本地/远端 ASR、钉钉同步、加密云备等模块均为按需启用的可选能力，未配置时自动优雅降级，不阻塞启动。

---

## 1. 环境要求与最小快速接入

### 1.1 运行前提

| 依赖项 | 最低要求 | 说明 |
| --- | --- | --- |
| **操作系统** | macOS 13+（Apple Silicon / Intel） | 包内自带通用二进制 helper 与素材包，**无需 Xcode**；本地 MLX ASR 需 Apple Silicon |
| **DSH（DeepSeek Harness）** | `>= 0.2.2-rc.1 < 0.4.0` | 兼容 DSH 0.2.2+ 与 0.3.x 槽位、工具与设置服务 |
| **Node.js** | `>= 22.13.0` | 需内置 `node:sqlite` |

### 1.2 安装插件（三选一）

将 `--profile` 替换为你在用的 profile（桌面端通常为 `desktop`，Web 端为 `web`）：

```bash
# 方式 A：从 npm 安装稳定版（推荐）
dsh plugin --profile desktop add dsh-assistant

# 方式 B：跟踪 GitHub 最新 main 分支
dsh plugin --profile desktop add github:vianvio/dsh-assistant

# 方式 C：本地源码开发接入（改完无需重装）
git clone https://github.com/vianvio/dsh-assistant.git ~/dsh-assistant
dsh plugin --profile desktop add link:$HOME/dsh-assistant
```

> 后续升级只需执行：`dsh plugin --profile desktop update dsh-assistant`

### 1.3 重启并完成首次引导

1. **重启 DSH**。启动后：
   - 桌面右下角会出现透明置顶的桌面宠物（纯状态透传，不后台偷跑总结）；
   - DSH 左侧导航新增 **「小助理」** 主工作台入口，设置中新增 **「DSH小助手」** 宠物配置页。
2. 点击左侧导航 **「小助理」**，按初次引导完成两步即可使用：
   - **分析模型**：在「分析模型」页通过 DSH 原生选择器选定用于后台记忆消化与今日待办重排的模型（provider / model / 思考强度）；
   - **工作区白名单**：在「工作区」页开启「采集工作区会话」，并勾选需要纳入记忆整理的项目目录（白名单制，未勾选目录不会被采集）。
3. 点击「完成并启用」后，插件会自动在隐藏目录创建并持久复用唯一的专属「小助理」右侧协作会话（永久隔离出业务采集，不污染记忆库）。

---

## 2. 本机数据与密钥路径总览

所有状态与密钥均保存在本机用户目录；**敏感凭据严格隔离在 `0600` 独立文件中，绝不写入 SQLite 或日志**。

| 路径 | 用途 | 权限 / 备注 |
| --- | --- | --- |
| `~/.dsh/profiles/<profile>/dsh-assistant/workbench.sqlite` | 工作台三层记忆库（L1/L2/L3）、今日待办、声纹、沙箱与运维台账 | 自动创建 |
| `~/.dsh/profiles/<profile>/dsh-assistant/.assistant-workspace` | 专属小助理会话固定隐藏目录（含自动维护的 `AGENTS.md`） | 自动创建并永久排除采集 |
| `$DSH_HOME/dsh-assistant/layout.json` | 桌面宠物窗口位置与配色布局 | 自动保存 |
| `$DSH_HOME/dsh-assistant/skins/` | 自定义宠物形象包与序列帧素材目录 | 见 [自定义形象指南](pet-skin-guide.md) |
| `$DSH_HOME/profiles/<profile>/cordis.patch.yml` | 宠物偏好设置（`dsh-assistant` 段） | 由 DSH 设置服务托管 |
| `~/.cache/dsh-assistant/asr-venv/bin/python` | 本地 Apple Silicon MLX ASR 虚拟环境（可选） | 见 3.1 节 |
| `~/.cache/dsh-assistant/models/` | 自动缓存的 Silero VAD v5 / 3D-Speaker ONNX 声纹模型 | 首次转写自动下载 |
| `~/.config/a1sync/device.json` | 钉钉 A1 蓝牙设备凭据（可选） | **建议 `chmod 600`** |
| `~/.config/dsh-assistant/ear-remote.json` | 远端语音中枢 Token / HMAC / DSTN 令牌（可选） | 自动按 **`0600`** 写入 |

---

## 3. 按需开启可选扩展能力

工作台右上角的 **「设置」** 包含 **「工作区」「语音与设备」「分析模型」** 三类常规设置。切换分类会保留草稿，点击底部「保存」可一次提交这三类改动。运维统计、Token 预算、熔断器与全量重建位于顶栏 **「用量与运维」**。

「设置」菜单还可打开两个独立页面。打开后，可通过工作台顶栏在这两页和「记忆图谱」之间切换。

- 在 **「来源与同步 → 来源概览」** 点击「同步会话和录音」，即可分别查看两类来源的结果。只需更新一类时，点击「工作区会话」里的「同步会话」或进入「录音与转写」点击「同步录音」。在「听觉与转录」查看设备与实时转录，在「声纹确认」试听并标记说话人。「整理记录」显示近期处理的内容，云端备份在「算力与沙箱」中单独操作。
- 在 **「记忆设置 → 模式与范围」** 选择记忆模式，按需开启精修录音同步和代码工作区联合检索。在「模型服务」配置 novaMemory 使用的模型，最后点击「保存记忆设置」。兑换配对码会立即绑定服务，放弃草稿不会取消绑定。未安装或暂停 novaMemory 时，小助理仍使用内置记忆。可在「运行状态」核对生效模式和同步情况。

在 **「设置 → 工作区 → 待办整理规则」** 可设置整理间隔（5–360 分钟）、静默时段、未完成的手动任务是否顺延，以及是否跟踪活跃会话。也可以点击「今日待办」下方的时间提示直接进入。静默时段支持跨午夜，此时自动整理、动态计划和助理代办都会暂停。单独关闭「定时整理今日待办」仍会保留计划和代办的定时执行。

### 3.1 本地 Apple Silicon 语音转写与声纹（MLX ASR，零云端额度）

适用于本地离线转写 Mac 音频、A1 录音、DWS 音频，以及本地声纹识别（零 PyTorch）。

1. 安装 `ffmpeg`（用于解码 `.ogg/.mp3/.m4a/.wav` 与音频归一化）：
   ```bash
   brew install ffmpeg
   ```
2. 创建默认路径的 Python 虚拟环境并安装最小依赖（推荐 Python 3.11 / 3.12）：
   ```bash
   mkdir -p ~/.cache/dsh-assistant
   python3 -m venv ~/.cache/dsh-assistant/asr-venv
   ~/.cache/dsh-assistant/asr-venv/bin/pip install --upgrade pip
   ~/.cache/dsh-assistant/asr-venv/bin/pip install mlx-audio onnxruntime numpy soundfile scipy
   ```
3. 在工作台 **「设置 → 语音与设备」** 中：
   - 保持转写方式为 **「本地 ASR」**；
   - 选择本地模型（默认 `mlx-community/Fun-ASR-Nano-2512`，亦可选 `Qwen3-ASR-0.6B-bf16` / `Qwen3-ASR-1.7B-8bit`）；
   - 默认镜像源为 `https://hf-mirror.com`（如需切换可通过环境变量 `HF_ENDPOINT` 覆写）；
   - 首次运行时会自动下载 Silero VAD v5 与 3D-Speaker ONNX 模型至 `~/.cache/dsh-assistant/models/`，并支持空闲自动卸载（默认 `180` 秒）释放统一内存。

### 3.2 Mac 本机音频采集（内置麦 + 系统音频回环）

默认开启，可在未连外部硬件时自动采集本机麦克风与系统音频（戴耳机开会也能录到对方声音）。

首次启用时，请在 macOS **系统设置 → 隐私与安全性** 中为 DSH / `dsh-assistant-mac-audio` 放行：
- **麦克风**（`NSMicrophoneUsageDescription`）
- **录屏与系统音频录音**（用于 CoreAudio Process Tap 捕获系统音频回环）

### 3.3 钉钉 A1 蓝牙听记卡（实时收音 + 离线补同步）

由插件自动托管 `dsh-assistant-a1.app`（严格只读安全指令集，不含删除/重置/格式化指令）。

1. 在本机准备设备凭据文件 `~/.config/a1sync/device.json`：
   ```bash
   mkdir -p ~/.config/a1sync
   cat > ~/.config/a1sync/device.json <<'EOF'
   {
     "did": "<your_did>",
     "corp_id": "<your_corp_id>",
     "device_secret": "<at_least_16_ascii_chars_secret>",
     "serial_number": "<optional_device_serial>",
     "device_id": "<optional_device_id>",
     "model": "DingTalk A1"
   }
   EOF
   chmod 600 ~/.config/a1sync/device.json
   ```
2. 在 macOS **系统设置 → 隐私与安全性 → 蓝牙** 中授予蓝牙权限。
3. 在工作台 **「设置 → 语音与设备」** 确认开启 **「钉钉 A1 蓝牙听觉源」** 与自动发现 `~/.config/a1sync/device.json`（如有多台卡片，可在下方「附加 A1 设备配置路径」逐行填入路径，配置里仅保存路径、绝不复制密钥）。

### 3.4 钉钉云端听记同步（DWS CLI，严格只读）

用于拉取钉钉「AI 听记」目录、云端逐字稿或音频归档（白名单只读命令，绝不修改/上传/分享云端内容）。

1. 安装并登录钉钉 Workspace CLI（`dws`），验证认证态：
   ```bash
   dws auth status
   ```
2. 在工作台 **「设置 → 语音与设备」** 中：
   - 开启 **「钉钉云端听记同步（DWS）」**；
   - 填写对应的 **DWS Profile**（默认 `default`）；
   - 选择转写模式：**「本地 ASR」**（仅拉音频走本地转写，不消耗云端额度）或 **「云端」**（直接复用钉钉云端逐字稿）。

### 3.5 远端 GPU 语音中枢（可选：快慢双轨 + 1.5s 断网自动回落本地 MLX）

如果你部署了兼容 `ear-orchestrator` / MCP 工具协议的远端 GPU 语音服务，可在 **「设置 → 语音与设备」** 开启远端语音，按部署形态任选一种传输方式：

| 传输方式 (`transport`) | 适用场景 | 配置方法 |
| --- | --- | --- |
| **`dsh_host_mcp`（推荐）** | 宿主已登录 DSH DeepShare 插件 | 免重登、免填密钥；点击「一键接入」或粘贴 `mcp_pair_...` 配对码，后台专用通道直调，不污染聊天全局 MCP |
| **`mcp_http`** | 标准 MCP Streamable HTTP 网关（`POST /mcp`） | 填写 MCP 端点（如 `http://127.0.0.1:18110/mcp`）及可选 Bearer Token |
| **`direct_http`** | 加密隧道直连 `ear-orchestrator`（HTTP + WS） | 填写网关地址（默认 `http://127.0.0.1:18100`）、Bearer Token 及可选 HMAC Secret |
| **`dstn_mcp`** | 无宿主独立 DSTN v2 消费端 | 填写 `DSTN 平台地址`（`wss://<your-dstn-host>/deepshare/v2/ws` 或设置 `EAR_DSTN_PLATFORM_URL`），邮箱验证码登录并兑换配对码 |

支持通过 `0600` 文件 `~/.config/dsh-assistant/ear-remote.json` 或环境变量注入凭据（不入 SQLite）：

```bash
# 常用环境变量（均可选，优先读 0600 文件，未设时回退环境变量）
export EAR_BASE_URL="http://127.0.0.1:18100"
export EAR_MCP_URL="http://127.0.0.1:18110/mcp"
export EAR_API_TOKEN="<your_bearer_token>"
export EAR_HMAC_SECRET="<optional_hmac_secret>"
export EAR_DSTN_PLATFORM_URL="wss://<your-dstn-host>/deepshare/v2/ws"
export DSTN_CONSUMER_TOKEN="<optional_dstn_token>"
export DSH_EAR_SECRET_PATH="$HOME/.config/dsh-assistant/ear-remote.json"
```

### 3.6 加密云存储双区同步（rclone + Google Drive，可选）

用于 SQLite 一致性加密热备、历史录音冷归档与云端沙箱单任务投递区硬隔离（主备密区 Master Crypt Key #1 仅存本机，绝不以明文推送或下发至云算力）。

1. 安装 `rclone`：
   ```bash
   brew install rclone
   ```
2. 完成一次性 OAuth 授权并创建本机独占 `crypt` 密区（默认 remote 名为 `gdrive` 与 `gdrive-vault`）：
   ```bash
   # 1) 授权基础云盘 remote
   rclone config create gdrive drive scope=drive

   # 2) 创建端到端加密主备密区（按提示设置强密码，仅本机留存）
   rclone config create gdrive-vault crypt \
     remote=gdrive:dsh-assistant/vault \
     filename_encryption=standard \
     directory_name_encryption=true

   # 3) 验证就绪
   rclone listremotes && rclone lsd gdrive-vault:
   ```
3. 如需使用自定义 remote 名，可通过环境变量覆写：
   ```bash
   export DSH_ASSISTANT_CLOUD_DRIVE_REMOTE="my-gdrive"
   export DSH_ASSISTANT_CLOUD_VAULT_REMOTE="my-gdrive-vault"
   ```
4. macOS 下若未显式设置 `HTTPS_PROXY` / `ALL_PROXY`，插件会自动读取 `scutil --proxy` 注入 `rclone` 子进程。完成后在工作台 **「来源与同步 → 算力与沙箱」** 点击「立即同步」即可生效。

### 3.7 桌面宠物外观与互动配置

在 DSH 设置 → **「DSH小助手」** 中调整，或写在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `dsh-assistant.config` 段：
- `enabled`（默认 `true`）：开关桌面悬浮窗
- `skin`（默认 `builtin`）/ `skinPath`（默认空）：自定义宠物形象包 ID 或外部序列帧目录路径；支持在设置页「宠物形象与动画」中克隆/新建/上传序列帧并实时热切换与试播，详见 **[桌面宠物自定义形象指南](pet-skin-guide.md)**
- `scale`（默认 `0.4`，范围 `0.15–2.0`）：缩放比例（右键菜单支持 `40% / 55% / 70% / 100%` 快切）
- `bubbleEnabled`（默认 `true`）/ `bubbleTheme`（`light` | `dark`）：状态气泡与明暗配色
- `reducedMotion` / `soundEnabled` / `includeSubagents`（默认均 `false`）
- `autoInteract`（默认 `true`）/ `autoInteractSeconds`（默认 `10`）：自动互动开关与间隔

---

## 4. 验证与常见排错

### 4.1 安装后自检（源码/开发接入时）

```bash
# 校验素材包、3 个 macOS 原生 helper 协议握手与状态归约
npm run verify

# 运行全量单测与真实 DSH（0.2 / 0.3）集成测试
DSH_ASSISTANT_DSH_PACKAGES=$(npm run -s dsh:packages) npm test

# 运行 Swift 原生端内核检查（桌面宠物 + A1 + Mac Audio）
npm run test:swift
```

### 4.2 常见问题速查

| 现象 | 原因与处理 |
| --- | --- |
| 工作台启动后不分析会话 | 确认「设置 → 分析模型」已选定可用模型，且「工作区」已开启采集并添加对应目录白名单 |
| 本地 ASR 提示环境未就绪 | 检查 `~/.cache/dsh-assistant/asr-venv/bin/python` 与 `ffmpeg` 是否安装完成；可在「用量与运维」查看本地 ASR 自检状态 |
| Mac 音频或 A1 蓝牙无采集 | 前往 macOS **系统设置 → 隐私与安全性** 检查「麦克风」「录屏与系统音频录音」「蓝牙」授权，并重启 DSH |
| 首次下载运行 `.app` 被 Gatekeeper 拦截 | 预编译 `.app` 为 ad-hoc 签名；若经浏览器下载带隔离属性，可在插件目录执行 `xattr -dr com.apple.quarantine runtime/bin/darwin/` |
| 云存储面板显示「待 OAuth」或「待建加密密区」 | 按 3.6 节完成 `rclone config create`，未建 `crypt` 密区前主库备份会自动保护挂起以防明文上传 |
