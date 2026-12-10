# DSH 小助理工作台 v3 完整重构架构方案与实施路线

> **版本**：v3.0（2026-11-23 完成落地与全量验收）  
> **状态**：Phase 1–5 全部 12 项核心决策已实现，并通过 JS/DSH 0.2.2 集成测试、真实无头 Chrome 端到端测试、Swift 原生 124 项检查与 `npm run verify`。

---

## 0. 已拍板的核心决策总览

| # | 主题 | 已确认决策 |
|---|---|---|
| 1 | 专属目录与跨 OS 适配 | 统一固定隐藏目录，按 OS 选无权限障碍的用户态路径（Windows 走 `%LOCALAPPDATA%` + best-effort `attrib +H +I`；macOS/Linux 走 `.` 隐藏目录并避开 TCC 敏感目录）；抽离跨平台路径归一化；彻底从 UI 移除「小助理目录」「隔离开关」「额外排除目录」。 |
| 2 | 模型选择与配置收口 | 初次引导与设置页统一嵌入宿主 `ModelSelect`（删除重复的 `extractionEffort` / `reasoningEffort` 独立选择）；删除冗余字段；数据源通道策略下沉至各 `SourceAdapter`；成本与重算迁入独立「用量与运维」。 |
| 3 + 4 | 统一三层领域模型 | 按 **输入源（L0/L1）→ 记忆建模（L2）→ 判断输出（L3）** 统一抽象：取消「规则 / 背景 / 看法」三分裂，用户的看法、规则、实体修正、冲突裁决统一建模为最高权威的工作台输入源，0 LLM 编译为标准 `MemoryPatch` 走唯一写入口 `applyPlan()`；**`pin / snooze / 筛选` 仅影响 L3 展示与排序，绝不改写 L2 事实模型**。 |
| 4b | 主会话讨论回流策略 | 右侧小助理对话的探索性聊天过程不沉淀为普通输入源；**仅经用户确认提交的修改结果回流 L2**。 |
| 5 | 记忆页图谱与事情页分工 | **记忆页**重构为由成熟开源图谱库（优先 `Cytoscape.js`）驱动的全画布多对多关系图谱；**事情详情页**保持以时间脉络主线为主，不改成关系图。 |
| 6 | 成本/运维与主功能分离 | 主导航「动态」改为业务视角的「来源与同步」；Token 预算、账本、熔断器、全量重建、ASR 诊断剥离至独立「用量与运维」入口。 |
| 7 | 删除定时简报 | 全量移除简报 UI、设置项、路由、生成与调度逻辑（旧库 `briefs` 表保持结构兼容不强删）。 |
| 8 | 宠物端纯透传瘦身 | 彻底删除 6 个 `pet-summary-*.js` 模块、设置页 `backgroundSummary` 及「今天干了什么」、Swift 总结窗口与右键菜单项；宠物收口为纯消息透传与展示端。 |
| 9 | 常驻 Agent 协作侧栏 | 取消底部命令栏 Dock，改为右侧可拖拽常驻协作侧栏；嵌入 DSH 原生会话组件；**自动创建并持久复用唯一专属“小助理对话”**（不每次新开、免去手动绑定）。 |
| 10 | 界面模块区域引用 | 三通道直观易用组合：① 语义模块 Hover 一键引用；②「选取页面区域」Inspector 指选模式；③ 全文划词精确引用；支持在右侧对话中点引用芯片**反向跳转并高亮左侧对应模块**。 |
| 11 | 合作修改不确定项 | 采用 **方案 A（提案卡片确认）**：Agent 调研后调用提案工具在对话流内原地渲染结构化「变更提案卡」（含改前/改后对比与支撑原文），支持批量勾选，用户点击「确认应用」才以 `user_calibration` 正式写 L2。 |
| 12 | Agent 工具能力边界 | 专属小助理会话**允许使用 DSH 通用工具**（如读工作区代码/文档、检索查证），同时享有解除 `requestId` 限制的完整工作台记忆读写与提案工具面。 |

---

## 1. 总体分层架构

```mermaid
flowchart TB
  subgraph UI["工作台客户端（src/client.js 壳层）"]
    direction LR
    subgraph Left["左侧主工作台（ShadowDOM 隔离）"]
      T1["此刻关注（L3 投影）"]
      T2["全部事情 & 事情详情（脉络主线）"]
      T3["记忆图谱（Cytoscape.js 全画布）"]
      T4["来源与同步（业务进度）"]
      OP["独立二级入口：设置 / 用量与运维"]
    end
    subgraph Right["右侧常驻 Agent 协作侧栏（DSH 原生嵌入式会话）"]
      R1["原生对话流（SessionProvider + conversation.content embedded）"]
      R2["对话内提案卡片（tool.call.toolview: dsh_assistant_propose_changes）"]
      R3["输入框引用篮（conversation.input.dock + @wb ReferenceChip）"]
    end
    Left -- "Hover引用 / 区域指选 / 划词" --> R3
    R1 -- "点击 ReferenceChip 反向高亮定位" --> Left
    R2 -- "确认应用（user_calibration）" --> L0C
  end

  subgraph L0["L0 异构输入源层（SourceAdapter + Strategy）"]
    L0A["DshSessionAdapter\n静默/压缩切块 + 杂音预压"]
    L0B["RecordingAdapter\n单场/静音切段 + 本地ASR"]
    L0C["WorkbenchUserInputAdapter\n看法/设定/裁决/实体校准/提案应用\n（0 LLM 确定性编译为 MemoryPatch）"]
  end

  subgraph L1["L1 不可变情景账本（Event Sourcing, append-only）"]
    S1["sources + episodic_events + episodes + FTS5\n正交标记：Actor × Context × SignalKind"]
  end

  subgraph L2["L2 统一领域模型（唯一写入口 applyPlan()）"]
    S2["mem_domains / mem_matters / mem_people / mem_claims / mem_relations / mem_evidence"]
    S2P["mem_proposals（Agent 变更提案与审批审计）"]
    SM["核验状态机：Confirmed / PendingVerify / Conflicted / Historical"]
  end

  subgraph L3["L3 场景投影与展示策略（CQRS Read Model）"]
    S3["关注排序 & 态势摘要 & 结构化「已下沉」"]
    S3V["view_preferences（pin / snooze / 忽略下沉 — 不污染 L2）"]
  end

  L0A & L0B --> S1
  S1 -- "Stage 1 Digest (LLM)" --> S2
  L0C -- "审计记录写入 L1" --> S1
  L0C -- "确定性 MemoryPatch (0 LLM)" --> S2
  S2 --> S3
  S3V --> S3
  S3 --> Left
  S2 & S1 --> Right
```

---

## 2. 模块级详细设计

### 2.1 跨 OS 固定隐藏目录与路径工具（新增 `src/workbench-path-utils.js`）

1. **统一目录解析 `resolveAssistantWorkspaceDir(env, platform)`**：
   - 优先使用宿主提供的 `DSH_PROFILE_DIR`：`<DSH_PROFILE_DIR>/dsh-assistant/.assistant-workspace`；
   - 若缺失按 OS 回退：
     - **Windows (`win32`)**：`%LOCALAPPDATA%\dsh\profiles\<profile>\.assistant-workspace`（回退 `%USERPROFILE%\AppData\Local\...`），严格避开 `AppData\Roaming`、`Documents`、OneDrive 同步目录及 Windows Defender 受控文件夹；
     - **macOS (`darwin`)**：`~/.dsh/profiles/<profile>/.assistant-workspace`（`.` 前缀隐藏且避开 `~/Documents` / `~/Desktop` 的 TCC 权限弹窗）；
     - **Linux**：`${XDG_DATA_HOME:-~/.local/share}/dsh/profiles/<profile>/.assistant-workspace`（`0o700`）。
2. **Windows 隐藏属性与启动写探针**：
   - 创建目录后，在 `win32` 上异步 best-effort 执行 `attrib +H +I <dir>`（隐藏 + 禁 Windows Search 索引以防文件句柄抢占）；若受企业组策略拒绝则静默降级，不阻塞启动；
   - 启动时执行一次性写删探针（`.probe-<pid>`），遇到 `EACCES`/`EPERM`/杀软锁定时在「来源与同步」与「用量与运维」暴露可操作诊断提示。
3. **跨平台路径比较 `normalizePathForCompare` / `isPathInside`**：
   - 统一 `path.resolve` → `realpathSync.native`（降级不抛）→ Windows 统一分隔符并折叠盘符及路径大小写 → 使用 `path.relative` 判定包含关系；
   - 彻底替换 `workbench-capture.js` 与 `workbench-workspace-picker.js` 中的 `/` 切割逻辑。
4. **隔离硬不变量**：
   - 专属小助理会话 ID 与固定隐藏目录在底层采集器中**永久硬排除**，不可配置关闭；
   - 业务采集坚持白名单制（仅采集用户勾选的 `workspacePaths`），删除 `assistantWorkspacePath`、`excludeAssistantWorkspace`、`excludedWorkspacePaths`。

---

### 2.2 配置模型收口与宿主组件复用

1. **清理设置字段（`DEFAULT_SETTINGS`）**：
   - **删除**：`extractionEffort`、`assistantWorkspacePath`、`excludeAssistantWorkspace`、`excludedWorkspacePaths`、`briefTimes`、`briefNarrativeEnabled`、`timezone`（改由运行时 `Intl.DateTimeFormat().resolvedOptions().timeZone` 自动获取）。
   - **保留核心用户设置（初次引导 & 设置弹窗共享）**：
     - **分析模型**：直接复用宿主 `ModelSelect`（一体化选择 `provider + model + reasoningEffort`，初次引导与设置弹窗共用同一挂载器，彻底删除下方手工选思考强度的两排按钮）；
     - **数据源**：工作区白名单勾选（`sessionEnabled` + `workspacePaths`）、钉钉 A1 录音开关与转写配置（`recordingEnabled` / `dwsProfile` / `recordingTranscriptMode` / `localAsrModel` / `archiveAudio`）。
   - **界面偏好轻量化**：`uiDensity` 移至顶栏轻切换按钮（舒适 / 紧凑）。
   - **通道与引擎策略下沉**：`sessionIdleMinutes`、`sessionMaxDeltaChars`、`syncPolicies`、`historyDays`、`extractPeopleFromSessions`、`localAsrGapSplitMinutes`、`localAsrHfEndpoint`、`localAsrPython`、`extractionMaxTokens` 收归各自 Adapter 与引擎的策略配置对象，常规设置页隐藏（仅在「用量与运维」→「高级参数」折叠区可查改）。

---

### 2.3 统一三层记忆建模与 L3 展示策略分离（Schema v6）

#### 1. L0 异构接入层（拆离 `src/workbench-capture.js` 为适配器架构）
新建 `src/adapters/` 目录，定义统一 `SourceAdapter` 契约：
- `src/adapters/dsh-session-adapter.js`：DSH 业务工作区会话监听、静默/压缩切块、杂音预压缩、强制硬隔离校验；
- `src/adapters/recording-adapter.js`：钉钉 A1 DWS 同步、音频归档、静音切段、本地 MLX ASR 队列；
- `src/adapters/workbench-user-input-adapter.js`：**核心统一工作台输入源适配器**，将所有用户主动纠偏操作（表达看法、添加长期设定/背景规则、核实/否定断言、裁决冲突、修改/合并实体、增删关系边、应用 Agent 提案卡）统一转化为：
  1. 一条标准 L1 审计输入事件（`sourceKind = 'workbench_input'`，`actor = 'user_calibration'`，`context = 'workbench_input'`，保留结构化意图与可选理由，**不再硬编码隐藏 `calibration:user`**）；
  2. 一份标准 `MemoryPatch (BatchPlan)`，0 LLM 调用直接通过 `store.applyPlan()` 原子提交进 L2。
  - **消除所有旁路写库**：原 `updateMatterDirect`、`updatePersonDirect`、`mergeDomains`、`mergeMatters`、`calibrateIdentityDirect` 全部重构成通过 `WorkbenchUserInputAdapter` 编译并走 `applyPlan()`（扩展 `BatchPlan` 支持 `entityUpdates` / `entityMerges` / `claimVerdicts` / `relationRemovals`）。

#### 2. 正交证据维度与核验状态机
- **L1 正交元数据**（兼容旧 `authority` 字段，同时新增结构化 `actor` / `context` / `signal_kind`）：
  - `actor`: `user_calibration` | `user_direct` | `participant` | `system_record` | `ai_generated`
  - `context`: `work_session` | `meeting` | `workbench_input` | `external_doc`
  - `signal_kind`: `fact_assertion` | `progress_signal` | `directive`
  - **规则消歧**：`ai_generated` 仅能产生 `progress_signal`（触发待确认完成提示或参考摘要），永远不能生成 `verified` 事实或他人承诺。
- **L2 统一 4 态核验状态机（前端面向用户收口，所有非确认态必带闭环操作）**：
  - **`Confirmed（已确认）`**：`user_calibration` 或 ≥2 独立非 AI 源互证；
  - **`PendingVerify（待核实）`**：单源记录或仅 AI 提炼 → 必配操作：「确认」「否定」「引用给小助理核查」；
  - **`Conflicted（存在分歧）`**：多源异值并存 → 必配操作：并列各方原话，支持一键选边 / 直接输入裁决 / 「引用给小助理核查」；
  - **`Historical（历史归档）`**：`superseded` / `negated` / `expired`，默认折叠可溯源。
- **消除「规则 / 背景 / 看法」三分裂**：
  - 底层统一为带作用域（`global` / `domain` / `matter` / `person`）与可选有效期（`validFrom` ~ `validTo`）的 `directive` 断言（兼容读取历史 `rule` / `background` / `stance`）；
  - 统一经 `WorkbenchUserInputAdapter` 写入，且 **L3 综合 Prompt 修复消费断层**：按作用域同时注入全局、所属项目及当前事情的全部有效 `directive`。

#### 3. L3 展示策略表与结构化「已下沉」（不污染 L2）
- 新增独立 L3 表 **`view_preferences`**（主键 `(target_kind, target_id)`）：
  - 存储 `pinned`、`snooze_until`、`dismissed_sunk`、`custom_order_bias` 等纯展示/排序/提醒偏好；
  - 彻底将 `pin / snooze` 从 L2 `mem_matters` 字段与 `user_overrides` 剥离（迁移脚本保留已有置顶与暂缓状态至 `view_preferences`）。
- **结构化「已下沉」投影**：
  - Stage 2 综合输出的 `excludedSummary` 改为结构化数组：`{ matterId?, claimId?, title, reasonCode: 'resolved' | 'low_priority' | 'snoozed' | 'superseded' | 'negated', reasonText, occurredAt }`；
  - 前端每条「已下沉」均可点击直达原事情详情，支持一键「拉回关注（写入 L3 `pinned`）」或「忽略不再提示」。

---

### 2.4 记忆页全画布多对多关系图谱（Cytoscape.js）与事情详情页分工

#### 1. 开源图谱库选型与打包方式
- **选定方案**：**`Cytoscape.js` + `cytoscape-dagre`（有向层次布局）+ `cytoscape-fcose`（快速力导向/聚类布局）**（均为 MIT 协议）。
- **为什么选 `Cytoscape.js`**：
  1. **原生 Compound Nodes（复合父子节点）**：天然把 `Domain（项目）` 画成半透明圆角分组框，直接包裹其下的 `Matter（事情）`，彻底解决“毛线团”问题；
  2. **零框架依赖 + Canvas 渲染**：无需 React，直接挂载进 ShadowDOM 容器，缩放、平移、碰撞检测、高 DPI 文字清晰度与 CSS 变量主题适配零冲突；
  3. **体量适中、适合个人记忆规模（20–500 节点）**，且交互事件完备（单选/框选/悬停邻域/双击下钻）。
- **打包策略**：在 `devDependencies` 引入 `cytoscape`、`cytoscape-dagre`、`cytoscape-fcose` 与 `esbuild`，通过 `npm run build:vendor` 预构建一份自包含的 `src/vendor/workbench-graph-libs.mjs` 随包分发（插件运行时依然零外部 runtime 依赖），并在 `workbench-endpoint.js` 静态白名单暴露。

#### 2. 记忆图谱交互设计（参考 OpenCTI / Semantica / LightRAG 最佳实践）
- **100% 全画布优先**：取消固定左右两栏与四孤岛平铺列表，整个「记忆」页默认就是全幅交互图谱画布。
- **视觉编码与布局**：
  - **节点类型**：项目（Compound 分组框）、事情（圆角卡片节点，带状态色点 + 冲突红标/待核实黄标）、人物（圆形头像/首字节点）、用户设定（菱形/徽章锚点，可按开关显隐）；
  - **边类型**：`depends_on` / `blocks` / `responsible_for` / `participates` / `causal_outcome` / `shared_meeting`，冲突或弱推断边用虚线/警示色标注；
  - **布局一键切换**：默认「项目分组 + 分层脉络（`dagre`）」，可切「全网关系聚类（`fcose`）」。
- **防杂乱四大机制**：
  1. **Focus & Fade（焦点淡出）**：Hover 或点击任意节点/边时，仅高亮该节点及其 1-hop 直接邻居和连接边，其余节点平滑淡出至 15% 不透明度；
  2. **按需展开（1–2 跳子图 / 项目聚焦）**：顶部悬浮控制岛支持按项目过滤、按实体类型过滤、只看「含不确定项/冲突」、模糊搜索定位（`FocusOnNode` 平滑居中放大），以及顶部提示气泡浮出「疑似重复实体」；
  3. **底部轻量时间滑块（Timeline Filter）**：拖动即可按最近 7 天 / 30 天 / 全部或任意时间截点过滤活跃关系，不占左右主空间；
  4. **按需浮层检查器（默认收起）**：只有点击节点、边或「疑似重复实体」时，才在图谱画布右侧滑出轻量检查抽屉，展示属性、关联断言、原文片段，并提供**原地操作**（确认/否定/裁决、对照预览合并实体、以及「引用给右侧小助理」）。
- **事情详情页**：明确保持**时间脉络主线**（按时间轴串联会议/会话关键节点、原话展开、断言核验操作与我的设定），提供「在图谱中查看定位」轻链接，本身不做多对多图谱。

---

### 2.5 常驻原生 Agent 协作侧栏 + 区域引用 + 提案卡片闭环

#### 1. 专属持久化单会话（后端协调）
- 首次启动或用户打开工作台时，后端自动检查 `state.binding_json`：
  - 若已有 `sessionId` 且经 `sessionQuery.listSessions()` 确认存在 → **直接复用**；
  - 若不存在或已被外部删除 → 自动以固定隐藏目录 `cwd` 调 `sessionController.create({ cwd })` 创建唯一会话并命名为「小助理」，持久化写入 `state.binding_json`（同时设置硬隔离标志）；
  - 彻底移除 UI 中的「绑定已有会话」弹窗与「新建会话」按钮，保证持久复用这一个专属对话；
  - **允许使用 DSH 通用工具**：不拦截宿主自带工具（读工作区文件、检索等），同时通过 `tools.register(..., { when: ({ agent }) => agent.id === dedicatedSessionId })` 为该会话独家挂载完整工作台工具面。
- **专属会话系统提示词/上下文引导**：首次创建或每次注入工作台引用时，向 Agent 清晰声明：
  1. 遇到不确定项或用户要求修改记忆时，**必须先用工作台读工具核对 L2 最新版本与 L1 原文**（必要时可用 DSH 通用工具查工作区代码/文档交叉核实）；
  2. 修改记忆一律调用 **`dsh_assistant_propose_changes`** 提交结构化变更提案卡，绝不口头宣称“已修改”而未提交提案，也不绕过用户确认直接落库。

#### 2. 右侧常驻原生协作侧栏（`src/client.js` 壳层重构）
- 在 `WorkbenchPanel`（`main` 槽位 `key: 'dsh-assistant'`）中实现响应式左右双面板布局：
  - **左侧**：ShadowDOM 工作台（占弹性剩余空间，`minWidth: 520px`）；
  - **拖拽分割条**：支持平滑调整右侧栏宽（默认 `380px`，范围 `320px–560px`，记住用户偏好）+ 顶栏一键折叠/展开（窄屏自动抽屉式覆盖）；
  - **右侧**：直接使用 DSH 0.2.2 官方范式挂载专属小助理会话：
    - 通过 `ctx.sessions.retain(dedicatedSessionId, { source: 'dsh-assistant-rail' })` 持有会话引用；
    - 使用宿主 `SessionProvider` + `conversation.content`（`variant: 'embedded'`）+ `conversation.session`（`view: 'chat'`）渲染完整原生对话体验（流式思考、工具调用卡片、模型选择、审批、中断）；
    - 若宿主版本不支持嵌入槽位，自动降级为内置流式对话面板（通过后端 SSE/长轮询读 `sessionQuery`）。
- 取消原工作台底部的单行命令栏 `wb-dock`。

#### 3. 界面模块「区域引用」与双向联动
建立前端客户端事件总线 `WorkbenchBridge`（连接左侧 ShadowDOM 工作台 ↔ 右侧原生 React 侧栏）：
1. **三通道直观引用**：
   - **① 语义模块 Hover 引用**：给所有核心语义卡片（关注卡、态势判断区、单条待核实/冲突断言、事情脉络节点、图谱节点/边、已下沉条目）统一挂轻量 Hover「引用」图标，点一下即入引用篮；
   - **② 「选取页面区域」指选模式**：在右侧输入框上方工具条提供准星按钮（快捷键 `Alt+R`），开启后鼠标在左侧移动自动高亮当前最近的 `[data-wb-region]` / `[data-wb-surface]` 容器边框并浮标显示区域名（如「此刻关注 · 全部」「事情态势摘要」「冲突断言 · 截止时间」），左键点击即抓取该区域结构化数据+上下文并自动退出指选；
   - **③ 全文划词精确引用**：补全左侧全部正文、断言、会议转写与会话摘要元素的 `data-wb-surface` / `data-wb-field` / `data-wb-label`，划词即弹出「+ 引用」。
2. **原生输入区挂载 & 反向定位芯片**：
   - 注册 `conversation.input.dock` 槽位（仅对专属会话 ID 渲染）：在原生输入框正上方展示当前已选区域引用 Chips（带类型图标、标题预览、单条移除、清空、开启区域指选按钮）；
   - 添加引用时，先 `PUT /references` 落盘完整结构化快照（带短 ID 如 `ref_a1b2c3`），同时向原生输入框插入或关联紧凑引用语法 `@wb[ref_a1b2c3|matter|标题]`；
   - 注册 `ctx.uiConversation.userText.register(wbRefRule)` + `conversation.user.text.node`（`key: 'wbref'`）：在对话气泡中将其渲染为与 DSH 原生文件引用风格完全一致的 **`ReferenceChip`**；
   - **反向定位**：点击右侧消息里的任意 `ReferenceChip` → 经 `WorkbenchBridge` 通知左侧工作台自动切换至对应页面（关注 / 事情详情 / 记忆图谱 / 来源）并滚动、脉冲高亮目标模块或聚焦图谱节点。

#### 4. 合作修改不确定项：方案 A 提案卡片全链路
1. **解耦工具面（`src/workbench-tools.js`）**：
   - 移除 `dsh_assistant_reply` 以及所有工具对 `requestId` 的强制绑定；
   - **只读与核查工具**：
     - `dsh_assistant_read`：读 L2 事情档案、待核实/冲突列表、实体、图谱邻域、L1 FTS5 与精确原文；
     - `dsh_assistant_resolve_ref`：按 `refId` 列表一次性展开用户引用的界面区域/模块/选区的完整最新数据与 L1 原文；
     - `dsh_assistant_recordings`：保留确定性录音列表/同步/转写/检索工具。
   - **唯一提案写入工具**：
     - `dsh_assistant_propose_changes`：接受 `title`（本次修正总述）、`rationale`（核查依据说明）、`changes[]`（每项包含 `op`、`target`、`beforeSummary`、`afterPatch`、`evidenceIds`、`expectedVersion`）。支持的操作枚举：
       - `verify_claim`（核实单条待核实断言）
       - `negate_claim`（否定错误断言）
       - `resolve_conflict`（裁决多源冲突，选定胜出值或给出新结论）
       - `update_matter`（更新事情标题/摘要/状态/归属项目）
       - `update_entity`（修订人物/项目名称、别名、角色、简介）
       - `merge_entities` / `mark_not_same`（合并或明确区分疑似重复实体）
       - `upsert_relation` / `remove_relation`（增改删多对多关系边）
       - `upsert_directive`（写入或更新用户长期设定/看法/背景，带作用域与有效期）
2. **持久化提案表（`mem_proposals`）与端点**：
   - 字段：`proposal_id`, `session_id`, `call_id`, `title`, `rationale`, `changes_json`, `status (pending|applied|partially_applied|rejected|reverted)`, `applied_change_ids_json`, `batch_id`, `created_at`, `decided_at`。
   - 端点：`GET /proposals/:id`、`POST /proposals/:id/apply`（接收勾选的 `changeIds[]`，检查 `expectedVersion` 乐观锁，经 `WorkbenchUserInputAdapter` 以 `user_calibration` 统一落 L1 + `applyPlan()` 落 L2）、`POST /proposals/:id/reject`、`POST /proposals/:id/revert`（支持已应用提案的一键撤销回滚）。
3. **原生对话内渲染提案卡**：
   - 在 `src/client.js` 注册 `tool.call.toolview`（`key: 'dsh_assistant_propose_changes'`）和兜底 `conversation.chat.turnTail`；
   - 卡片在右侧对话流内原地呈现：
     - 标题 + 核查依据 + 变更项数量徽标；
     - 每条变更带复选框、操作类型标签、目标跳转链接（点一下左侧高亮）、**改前 → 改后对比**、可折叠原文依据；
     - 底部操作栏：「确认应用（已选 N 项）」「驳回」；应用后卡片切换为绿色「已生效」状态并附带「撤销本次修改」按钮；若底层版本已变则给出明确过期提示并允许让 Agent 基于最新版重新生成提案。

---

### 2.6 剥离成本运维、删除定时简报与宠物瘦身清单

1. **主导航与管理视图重构**：
   - 主导航固定 4 项：**`此刻关注`** | **`全部事情`** | **`记忆图谱`** | **`来源与同步`**；
   - 移除顶栏开发者遥测数字 pill；顶栏右侧提供紧凑操作组：`搜索`、`密度切换`、`用量与运维`、`设置`、`展开/收起小助理侧栏`。
   - **「来源与同步」页**：仅展示业务状态（各已接入工作区同步覆盖、钉钉 A1 录音归档/转写进度与播放/重试、近期整理产出）；
   - **「用量与运维」独立面板**：集中收纳 `dailyTokenBudget` 预算配置、今日/近期 Token 与缓存统计、按调用明细账本、熔断器状态与重置、全量/局部重新梳理、本地 ASR 环境自检、以及折叠的高级通道参数。
2. **删除定时简报**：
   - 删除 `workbench-view.js` 首页简报区、设置项及 `workbench.css` 对应样式；
   - 删除 `workbench-endpoint.js` `/briefs`、`workbench-core.js` `brief()`/`snapshot.briefs`、`workbench-synthesis.js` `composeBrief` 与简报调度、`workbench-telemetry.js` `brief_narrative`；
   - SQLite 保留旧 `briefs` 表结构以兼容旧库升级，不再读写。
3. **宠物侧彻底清理（收口为纯消息透传 + 展示端）**：
   - **删除文件**：`src/pet-summary.js`、`src/pet-summary-activity.js`、`src/pet-summary-agent.js`、`src/pet-summary-corpus.js`、`src/pet-summary-digest.js`、`src/pet-summary-store.js`、`test/summary.test.mjs`、`scripts/inspect-report.mjs`、`native/Sources/PetSummaryWindow.swift`、`native/Sources/PetSummaryText.swift`；
   - **修改文件**：`src/pet.js`、`src/pet-settings.js`、`src/pet-endpoint.js`、`src/protocol.js`、`src/client.js`（清理 `backgroundSummary` 与「今天干了什么」按钮）、`native/Sources/PetController.swift`、`native/Sources/PetProtocol.swift`、`native/Tests/main.swift`、`package.json`（移除 `report:check` 脚本）；
   - **重编验证**：执行 `npm run build:helper && npm run test:swift && npm run verify`，保证原生二进制最新且协议握手测试全绿。

---

## 3. 分阶段实施路线（5 个独立可验收里程碑）

| 阶段 | 范围与核心交付 | 主要改动模块 | 验收标准 |
|---|---|---|---|
| **Phase 1：地基清理与跨 OS 硬化** | ① 删除宠物 6 个总结模块与 Swift 总结窗口，收口纯透传并重编 helper；② 删除定时简报前后端；③ 新增 `workbench-path-utils.js` 实现跨 OS 固定隐藏目录、Windows `LocalAppData` + `attrib +H +I` 与硬隔离；④ 收口 `DEFAULT_SETTINGS`、复用 `ModelSelect` 清理重复配置；⑤ 剥离「用量与运维」与「来源与同步」。 | `src/pet*.js`, `native/Sources/*`, `src/workbench-path-utils.js`, `src/workbench-host.js`, `src/workbench-memory-store.js`, `src/workbench-synthesis.js`, `src/workbench-endpoint.js`, `src/workbench-view.js` | `npm run test:all` 全绿；Windows/macOS/Linux 路径隔离单测通过；设置页无冗余配置与简报痕迹；原生 helper 自检全绿。 |
| **Phase 2：统一三层记忆建模与 L3 分离** | ① 拆分 `src/adapters/`（Session / Recording / `WorkbenchUserInputAdapter`）；② 消除所有旁路直写 `UPDATE`，全部经 `WorkbenchUserInputAdapter` 写 L1 审计并走 `applyPlan()`；③ 合并「规则/背景/看法」为统一 `directive` 并修复 L3 综合消费断层；④ 新建 L3 `view_preferences` 表承载 `pin/snooze/dismissed_sunk` 并完成结构化「已下沉」；⑤ 落地 4 态核验闭环（每个待核实/冲突自带操作）。 | `src/adapters/*`, `src/workbench-memory-store.js`, `src/workbench-memory-rules.js`, `src/workbench-episode-digest.js`, `src/workbench-synthesis.js`, `src/workbench-core.js`, `src/workbench-view.js` | Schema v5 → v6 无损迁移单测通过；L2 写表不变量与 `pin/snooze` 不污染 L2 单测通过；所有非确认态均有可执行闭环动作。 |
| **Phase 3：记忆图谱全画布视图（Cytoscape.js）** | ① 构建 `src/vendor/workbench-graph-libs.mjs`（`cytoscape` + `dagre` + `fcose`）；② 新增 `GET /graph` 全量/局部子图与疑似重复实体接口；③ 新增 `src/workbench-graph-view.js` 实现项目复合分组、布局切换、Focus & Fade、底部时间滑块、按需滑出检查器与实体对照合并预览；④ 保留事情详情页时间脉络主线并补双向跳转。 | `package.json`, `scripts/build-vendor.mjs`, `src/vendor/*`, `src/workbench-graph-view.js`, `src/workbench-endpoint.js`, `src/workbench-view.js`, `src/workbench.css` | 真实数据下 200+ 节点流畅交互无卡顿；ShadowDOM 亮/暗双主题渲染正常；支持节点/边点击、合并预览与引用导出。 |
| **Phase 4：常驻原生 Agent 侧栏 + 区域引用 + 提案卡片** | ① 后端实现唯一专属持久会话自动创建/自愈复用与隔离；② 重构 `src/workbench-tools.js` 解除 `requestId` 绑定，新增 `dsh_assistant_resolve_ref` 与 `dsh_assistant_propose_changes`；③ 新增 `mem_proposals` 表与 `apply / reject / revert` 端点（应用走 `WorkbenchUserInputAdapter` → `applyPlan()`）；④ `src/client.js` 实现左右分栏嵌入 DSH 原生 `conversation.content` + `conversation.input.dock` + `ReferenceChip` 双向联动 + `tool.call.toolview` 提案卡；⑤ 左侧工作台补齐三通道区域引用（Hover / Inspector 指选 / 全文划词）与反向高亮定位。 | `src/client.js`, `src/workbench-rail.js`, `src/workbench-tools.js`, `src/workbench-core.js`, `src/workbench-memory-store.js`, `src/workbench-endpoint.js`, `src/workbench-references.js`, `src/workbench-view.js`, `src/workbench.css` | 打开工作台自动进入同一持久小助理会话；可调用 DSH 通用工具与工作台工具；三种引用方式可生成原生芯片并反向高亮；提案卡可勾选应用、实时刷新左侧并支持一键撤销；未确认聊天不污染 L2。 |
| **Phase 5：端到端验收与体验打磨** | ① 端到端集成测试（真实 DSH 0.2.2 槽位契约 + UI 无头浏览器截图验收：亮/暗/窄屏）；② 清理废弃过渡代码与旧测试夹具；③ 更新 `README.md` 与文档。 | `test/*`, `README.md`, `docs/*` | `npm run test:all` + 无头浏览器端到端验证全部通过，零回归。 |
