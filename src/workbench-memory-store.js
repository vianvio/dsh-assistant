/**
 * workbench-memory-store —— Schema 5 三层记忆持久化存储（L1 / L2 / L3 + 台账 + FTS5）。
 *
 * 硬边界（三层统一记忆不变量）：
 *  1. L1 episodic_events 由 SQLite BEFORE UPDATE / BEFORE DELETE 触发器强制 append-only。
 *  2. L2 唯一写入口为 applyPlan()：使用 BEGIN IMMEDIATE 事务，先完整自检再整批落库，
 *     任何硬违规整批回滚并记入 mem_batches(rolled_back)；assertL2Table() 禁止 L2 写 L1。
 *  3. 用户校准 / 改名 / 身份合并 / 看法 / 状态变更以 authority='user_calibration' 记入 L1 审计
 *     并直接走 applyPlan()，保存当下 0 次 LLM 调用，天然与模型提取共走同一套五分支版本链。
 *  4. evidenceOwnerSubject(ownerKind, ownerId) 全仓唯一实现；未知 ownerKind 显式报错。
 *  5. 启动自动 recoverCrashedTasks()：退回僵尸 claimed 任务并回滚未完成 running 批次。
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_NOVAMEMORY_SETTINGS, normalizeNovaMemorySettings } from './workbench-memory-novamem.js'
import {
  AUTHORITIES,
  CLAIM_KINDS,
  CLAIM_STATUSES,
  DIRECTIVE_CLAIM_KINDS,
  EXCLUDED_STATUSES,
  MATTER_STATUSES,
  OWNER_KINDS,
  RELATION_KINDS,
  STRUCTURAL_RELATION_KINDS,
  SUBJECT_KINDS,
  USER_ONLY_RELATION_KINDS,
  MemoryRuleError,
  assertAuthority,
  assertOwnerKind,
  checkAdmissionBudget,
  checkCondition,
  checkIdentityAttrs,
  condenseSessionEvents,
  decideClaimUpdate,
  evaluateCondition,
  identityKeyOf,
  isDirectiveClaimKind,
  isExcluded,
  isFactEligibleAuthority,
  sha256Hex,
  stableStringify,
  stripHarnessNoise,
  verificationStateOf,
  verifyQuote,
} from './workbench-memory-rules.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  basenameForDisplay,
  expandUserPath,
  isPathInside,
  normalizeAssistantAliasPaths,
  normalizePathForCompare,
  systemTimeZone,
} from './workbench-path-utils.js'
import { normalizeOrthogonalMeta } from './adapters/source-adapter.js'

export const WORKBENCH_SCHEMA_VERSION = 14

export const L2_WRITTEN_TABLES = Object.freeze([
  'mem_domains',
  'mem_matters',
  'mem_people',
  'mem_claims',
  'mem_relations',
  'mem_evidence',
  'mem_batches',
])

const L2_TABLE_SET = new Set(L2_WRITTEN_TABLES)

function assertL2Table(table) {
  if (!L2_TABLE_SET.has(table)) {
    throw new MemoryRuleError('l2_write_violation', `L2 仅允许写入 mem_* 语义表，拒绝写 "${table}"`)
  }
  return table
}

export const DEPRECATED_SETTINGS_KEYS = Object.freeze([
  'extractionEffort',
  'excludeAssistantWorkspace',
  'excludedWorkspacePaths',
  'briefTimes',
  'briefNarrativeEnabled',
  'timezone',
])

export const DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS = Object.freeze([
  'com.apple.Music',
  'com.spotify.client',
  'com.netease.163music',
  'com.tencent.QQMusicMac',
  'com.kugou.mac',
  'com.kugou.KugouMusic',
  'com.kuwo.mac',
  'com.kuwo.KuwoMusic',
  'com.bytedance.luna.music',
  'com.soda.music',
  'com.tidal.desktop',
  'com.amazon.music',
])

export const DEFAULT_FAST_TRACK_SETTINGS = Object.freeze({
  maxBacklogMs: 20_000, // 快轨积压水位上限（ms，默认 20s；超过即跳帧对齐最新此刻，0 表示禁用）
  maxUtteranceSec: 5.5, // 无停顿强制出字窗口（秒，4–6s 区间，打破 15s 等待）
  minSilenceMs: 500, // VAD 句末停顿切段阈值（ms）
  partialIntervalMs: 1200, // 句中 livePartial 实时草稿刷新间隔（ms）
})

export const DEFAULT_SETTINGS = Object.freeze({
  provider: '',
  model: '',
  reasoningEffort: 'max',
  extractionMaxTokens: 16384,
  dailyTokenBudget: 0,
  uiDensity: 'comfortable',
  assistantWorkspacePath: '', // 留空使用默认隐藏专属目录（.assistant-workspace）；填绝对路径可自定义小助理默认会话目录
  assistantSessionAliasPaths: [], // 高级配置：跨端统一会话等价路径列表（支持混填 macOS/Windows 路径，抽象为统一小助理会话）
  assistantUnifyDefaultPaths: true, // 高级配置：自动将各端默认 .assistant-workspace 路径下的跨端同步会话合并为统一小助理会话
  workspacePaths: [],
  onboardingCompleted: false, // 初次使用引导（选择分析模型与数据源）是否已完成
  sessionEnabled: false,
  recordingEnabled: false,
  dwsProfile: 'default',
  archiveAudio: true,
  recordingTranscriptMode: 'local_asr', // 'local_asr'（仅同步音频 + 本地 MLX ASR）| 'cloud'（复用钉钉云端逐字稿）
  localAsrModel: 'mlx-community/Fun-ASR-Nano-2512',
  localAsrHfEndpoint: 'https://hf-mirror.com',
  localAsrGapSplitMinutes: 10,
  localAsrPython: '',
  historyDays: 30,
  sessionIdleMinutes: 15,
  sessionMaxDeltaChars: 15_000,
  extractPeopleFromSessions: false,
  syncPolicies: {
    sessions: { mode: 'hybrid', intervalMinutes: 30 },
    recordings: { mode: 'poll', intervalMinutes: 20 },
  },
  orchestration: {
    worktreePolicy: 'auto', // 'auto' | 'prompt' | 'shared'
    stallProbeMinutes: 8,
    stallEscalateMinutes: 15,
    longRunningMinutes: 45,
    intakeMode: 'off', // Phase 2 接缝：'off' | 'observe' | 'auto'
  },
  dailyTodo: {
    enabled: true,
    intervalMinutes: 60, // 默认每 60 分钟（整点）自动重算下一步建议
    quietHoursStart: null, // 可选静默时段起始小时（0-23，null 表示关闭）
    quietHoursEnd: null, // 可选静默时段结束小时（0-23）
    carryOverManual: true, // 未完成手动任务自动滚存至次日
    trackActiveSessions: true, // 通道 2：实时追踪活跃项目会话状态
    lifeContext: '', // 主人个人与生活节奏说明（如作息、接娃、家庭安排、个人重点）
    includeAppleCalendar: true, // macOS 只读接入本机日历（未授权绝不自动弹窗）
    includeAppleReminders: true, // macOS 只读接入本机提醒事项
    includeFeishuCalendar: true, // 飞书日历只读接入（基于本机飞书登录态协议，免开放平台权限审批）
    includeFeishuIm: true, // 飞书近期重要对话只读接入（单聊与活跃未免打扰群聊）
    feishuCliPath: '', // 可选自定义扫码登录浏览器路径（向后兼容旧字段名，留空自动发现 Chrome/Edge）
    alertUrgentViaPet: true, // 高紧迫下一步联动桌面宠物气泡轻提醒
    autoRefreshOnEvents: true, // 会话阻塞/录音消化/完成主建议后防抖重算
  },
  audioSources: {
    a1Ble: {
      enabled: true, // 原生托管钉钉 A1 蓝牙听觉源（无设备凭据或未授权时优雅待机，不阻塞启动）
      autoDiscoverDefaultConfig: true, // 自动兼容发现 ~/.config/a1sync/device.json
      syncOfflineOnConnect: true, // 连上蓝牙后自动补齐离线录音
      syncLookbackDays: 7, // 无感自动同步默认回溯天数（手动全量同步仍可拉更早历史）
      liveGapSplitMinutes: 10, // 实时收音静音切段（分钟）
      devices: [], // 可扩展多台设备配置：[{ id, label, configPath, enabled }]（绝不存 deviceSecret）
    },
    macAudio: {
      enabled: true, // 默认自动作为 Mac 本机兜底/顶班耳（强制内置麦 + 系统音频回环）
      excludeMusicApps: true, // 在系统音频采集层排除常见纯音乐播放器，防歌声占通道与污染上下文
      excludedSystemAudioApps: [...DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS],
    },
    fastTrack: {
      ...DEFAULT_FAST_TRACK_SETTINGS,
    },
    dingtalkDws: {
      enabled: false, // 单一事实源（自动与历史 recordingEnabled 双向兼容迁移）
    },
    pushIngest: {
      enabled: true, // 标准本机回环推流/音频导入接入
    },
    voiceprints: {
      enabled: true, // 本地零 PyTorch 声纹提取与主人试听标注闭环
      autoDownloadModel: true,
      fastTrackAllowPending: null, // null=智能默认（开启 H20 慢轨时快轨禁建 pending；纯本机模式兼容建簇）；false=强制快轨禁建
    },
    segmentation: {
      rollingMaxMinutes: 15, // 连续收音滚动时长上限（分钟）
      silenceSplitMinutes: 10, // 长静音切段阈值（分钟）
      speakerShiftSplitSeconds: 90, // 停顿后说话人组合切换切段阈值（秒）
    },
    remoteAsr: {
      enabled: false, // 启用常驻远端语音服务（快慢双轨 + 1.5s 断网回落本地 MLX）
      displayName: '', // 用户自定义的远端语音服务显示名（留空默认展示「远端语音服务」）
      mode: 'auto', // 'auto'（远端优先 + 1.5s 熔断回落本地 MLX）| 'remote_h20' | 'remote_service' | 'local_mlx' | 'local_edge'
      transport: 'auto', // 'auto' | 'dsh_host_mcp' | 'dstn_mcp' | 'mcp_http' | 'direct_http'
      directEnabled: null, // null=按旧配置自动推导 | true/false=独立开关直连 H20（HTTP+WS / MCP HTTP）路线
      directTransport: 'auto', // 'auto' | 'direct_http' | 'mcp_http'
      dstnEnabled: null, // null=按旧配置自动推导 | true/false=独立开关 DSTN 共享网络（dsh_host_mcp / dstn_mcp）路线
      dstnTransport: 'auto', // 'auto' | 'dsh_host_mcp' | 'dstn_mcp'
      baseUrl: 'http://127.0.0.1:18100', // 直连或 MCP Streamable HTTP 网关地址
      mcpUrl: '', // 标准 MCP Streamable HTTP 端点地址（留空时沿用 baseUrl）
      dstnPlatformUrl: '', // DSTN 共享网络平台地址（wss://<host>/deepshare/v2/ws，由用户配置或 EAR_DSTN_PLATFORM_URL 注入）
      dstnIntegrationId: '', // DSH 宿主 DeepShare 中已建立的远端语音 MCP 接入 ID（后台专用通道直调，不依赖聊天全局开关）
      dstnSupplyId: '', // 远端服务注册到 DSTN 后获得的 supplyId（私有服务可经配对码自动填充）
      dstnServiceId: 'h20-ear-asr', // DSTN 上注册的远端语音 MCP 服务 ID（兼容旧默认，可按需修改）
      fastTimeoutMs: 1500, // 快轨建连/探活超时熔断阈值（ms）
      healthProbeIntervalMs: 30_000, // 熔断后后台健康探活恢复间隔（ms）
      slowRefineEnabled: true, // 流结束/离线归档后自动入慢轨精修队列
      slowRefineTimeoutMs: 600_000, // 慢轨精修轮询超时上限（ms）
      slowRefinePollIntervalMs: 1500, // 慢轨精修轮询步长（ms）
      slowRefineAsrMode: 'firered', // 'firered' | 'vibevoice' | 'ensemble'
      enableEnhance: true, // 降噪去混响
      enableSeparate: true, // 重叠插话分离
      enableAlign: true, // 字级对齐
      enableRefineLlm: true, // 受约束 L2 专词纠错
      requireHmacVerification: false, // 若本地 0600 密钥含 HMAC Secret 则自动强制验签
    },
    speech: {
      remoteServiceLabel: '', // 常驻远端语音服务的显示名称（留空默认「远端语音服务」）
      routes: {
        stream_asr: ['direct_h20', 'local_edge', 'dstn_mcp'],
        batch_transcribe: ['local_edge', 'direct_h20', 'dstn_mcp', 'compute_mesh'],
        deep_refine: ['direct_h20', 'dstn_mcp', 'compute_mesh'],
        voiceprint_embed: ['direct_h20', 'dstn_mcp', 'compute_mesh'],
      },
      computeMesh: {
        enabled: false, // 启用星河启智个人算力网听觉批处理路线（复用宿主 sciverseDispatch）
        preferForBatchRefine: true, // 历史批量精修优先走个人算力网并行分片
        preferForVoiceprintMigration: false, // 声纹库批量迁移是否优先走个人算力网
        workerMode: 'auto', // 'auto' | 'loopback_service' | 'custom_command' | 'openai_asr_api' | 'local_python_asr'
        workerEndpointUrl: '', // 节点本地语音接口（可选，默认 http://127.0.0.1:8100）
        workerEnvFile: '', // 节点本地凭据文件路径（仅节点本机读取，绝不跨网传输）
        workerCommand: '', // 自定义节点执行命令模板（可选）
        asrMode: 'firered', // 传给节点执行器的模型模式提示
        enableEnhance: true,
        enableSeparate: true,
        enableAlign: true,
        enableRefineLlm: true,
        timeoutMs: 600_000,
        maxTasksPerJob: 8,
        windowSec: 1080,
        requirements: {
          requireGpu: true,
          minGpuMemoryMb: 12_000,
          os: '',
          tags: [],
          preferredMachineId: '',
          excludeMachineIds: [],
        },
      },
    },
    asrIdleUnloadSeconds: 180, // 常驻本地 MLX ASR 空闲自动卸载秒数
  },
  novaMemory: {
    ...DEFAULT_NOVAMEMORY_SETTINGS,
  },
  cloudSync: {
    autoDeviceSync: true, // 通过加密 Google Drive 密区准实时双向同步「记忆 + 当日总结待办」
    pollIntervalSeconds: 45, // 轮询其他设备变更间隔（秒，单次仅 1 次 lsjson 元数据查询）
    pushDebounceSeconds: 10, // 本地写入防抖推送间隔（秒）
    driveRemote: '', // 留空自动发现本机 gdrive* remote（如 gdrive-30tb）
    vaultRemote: '', // 留空自动发现本机 *-vault 加密 remote（如 gdrive-30tb-vault）
  },
})

const parseJson = (text, fallback = null) => {
  if (text === null || text === undefined || text === '') return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 1,
  settings_json TEXT NOT NULL,
  binding_json TEXT,
  binding_generation INTEGER NOT NULL DEFAULT 0,
  references_json TEXT NOT NULL DEFAULT '[]',
  draft_json TEXT NOT NULL DEFAULT '""'
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  key TEXT PRIMARY KEY,
  owner TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT
);

-- ── L1 情景账本（Append-Only 原样事实） ───────────────────────────
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  discovered_at TEXT NOT NULL,
  occurred_at TEXT,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  error_json TEXT,
  captured_seq INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS episodic_events (
  event_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  source_version INTEGER NOT NULL DEFAULT 1,
  source_seq INTEGER,
  event_type TEXT NOT NULL,
  role TEXT,
  authority TEXT NOT NULL,
  actor TEXT,
  context TEXT,
  signal_kind TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  locator_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT,
  recorded_at TEXT NOT NULL,
  exclude_from_model INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ix_ep_events_source_seq
  ON episodic_events(source_id, source_version, source_seq, event_id);
CREATE INDEX IF NOT EXISTS ix_ep_events_time
  ON episodic_events(occurred_at, recorded_at);

CREATE TRIGGER IF NOT EXISTS trg_ep_event_immutable
BEFORE UPDATE ON episodic_events
BEGIN
  SELECT RAISE(ABORT, 'episodic_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_ep_event_no_delete
BEFORE DELETE ON episodic_events
BEGIN
  SELECT RAISE(ABORT, 'episodic_events is append-only');
END;

-- ── 声纹档案、不确定声纹待确认队列与 L1 发言人署名叠层（严守 L1 append-only） ──
CREATE TABLE IF NOT EXISTS voiceprint_profiles (
  profile_id TEXT PRIMARY KEY,
  is_owner INTEGER NOT NULL DEFAULT 0,
  person_id TEXT,
  display_name TEXT NOT NULL,
  relation_to_owner TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ignored')),
  embedding_engine TEXT NOT NULL DEFAULT 'unknown',
  centroid_json TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 1,
  sample_audio_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_vp_profiles_status ON voiceprint_profiles(status, is_owner, updated_at);

CREATE TABLE IF NOT EXISTS voiceprint_pending (
  pending_id TEXT PRIMARY KEY,
  cluster_key TEXT NOT NULL,
  sample_audio_path TEXT,
  sample_text TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  event_ids_json TEXT NOT NULL DEFAULT '[]',
  embedding_engine TEXT NOT NULL DEFAULT 'unknown',
  embedding_json TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 1,
  sample_quality REAL NOT NULL DEFAULT 0,
  candidate_profile_id TEXT,
  candidate_score REAL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'ignored')),
  resolved_profile_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_vp_pending_status ON voiceprint_pending(status, updated_at);

CREATE TABLE IF NOT EXISTS event_speaker_attributions (
  event_id TEXT PRIMARY KEY REFERENCES episodic_events(event_id),
  role TEXT NOT NULL,
  authority TEXT NOT NULL,
  profile_id TEXT,
  person_id TEXT,
  relation_to_owner TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  attributed_by TEXT NOT NULL DEFAULT 'voiceprint_auto',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ev_spk_profile ON event_speaker_attributions(profile_id);

CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
  event_id UNINDEXED,
  source_id UNINDEXED,
  role UNINDEXED,
  authority UNINDEXED,
  content,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  source_version INTEGER NOT NULL DEFAULT 1,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  episode_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'settled',
  title TEXT,
  summary TEXT,
  content_hash TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, source_version, from_seq, to_seq)
);
CREATE INDEX IF NOT EXISTS ix_episodes_source ON episodes(source_id, source_version, from_seq);
CREATE INDEX IF NOT EXISTS ix_episodes_status ON episodes(status, created_at);

CREATE TABLE IF NOT EXISTS episode_events (
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id),
  event_id TEXT NOT NULL REFERENCES episodic_events(event_id),
  position INTEGER NOT NULL,
  PRIMARY KEY (episode_id, event_id)
);
CREATE INDEX IF NOT EXISTS ix_episode_events_pos ON episode_events(episode_id, position);

CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  before_version INTEGER NOT NULL DEFAULT 0,
  after_version INTEGER NOT NULL DEFAULT 0,
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  patch_json TEXT NOT NULL DEFAULT '{}',
  receipt_json TEXT NOT NULL DEFAULT '{}',
  payload_hash TEXT NOT NULL DEFAULT '',
  request_id TEXT,
  call_id TEXT,
  undo_of TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_operations_target ON operations(target_type, target_id, created_at);

CREATE TABLE IF NOT EXISTS workbench_interactions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

-- ── L2 语义领域模型（只读 L1，唯一写入口 applyPlan） ──────────────
CREATE TABLE IF NOT EXISTS mem_domains (
  domain_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  definition TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  user_overrides_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mem_matters (
  matter_id TEXT PRIMARY KEY,
  domain_id TEXT REFERENCES mem_domains(domain_id),
  identity_attrs_json TEXT NOT NULL,
  identity_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  lifecycle_status TEXT NOT NULL DEFAULT 'active',
  snooze_until TEXT,
  user_overrides_json TEXT NOT NULL DEFAULT '{}',
  synthesis_dirty INTEGER NOT NULL DEFAULT 1,
  presentation_dirty INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mem_matters_status ON mem_matters(lifecycle_status, updated_at);
CREATE INDEX IF NOT EXISTS ix_mem_matters_domain ON mem_matters(domain_id);

CREATE TABLE IF NOT EXISTS mem_people (
  person_id TEXT PRIMARY KEY,
  source_scope TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'candidate',
  user_overrides_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mem_people_scope ON mem_people(source_scope, label);

CREATE TABLE IF NOT EXISTS mem_claims (
  claim_id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  domain_id TEXT REFERENCES mem_domains(domain_id),
  attribute TEXT NOT NULL,
  claim_kind TEXT NOT NULL,
  value_json TEXT NOT NULL,
  condition_json TEXT,
  condition_text TEXT,
  scope_level TEXT NOT NULL DEFAULT 'subject',
  status TEXT NOT NULL DEFAULT 'unverified',
  supersedes TEXT,
  derived_from_json TEXT NOT NULL DEFAULT '[]',
  observed_at TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mem_claims_slot
  ON mem_claims(subject_kind, subject_id, domain_id, attribute, status);
CREATE INDEX IF NOT EXISTS ix_mem_claims_status ON mem_claims(status, claim_kind);

CREATE TABLE IF NOT EXISTS mem_relations (
  relation_id TEXT PRIMARY KEY,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation_kind TEXT NOT NULL,
  condition_json TEXT,
  condition_text TEXT,
  outcome TEXT,
  support_ids_json TEXT NOT NULL DEFAULT '[]',
  counter_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mem_rel_from ON mem_relations(from_kind, from_id, relation_kind);
CREATE INDEX IF NOT EXISTS ix_mem_rel_to ON mem_relations(to_kind, to_id, relation_kind);

CREATE TABLE IF NOT EXISTS mem_evidence (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES episodic_events(event_id),
  quote TEXT NOT NULL,
  span_start INTEGER NOT NULL,
  span_end INTEGER NOT NULL,
  polarity TEXT NOT NULL DEFAULT 'support',
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, event_id, polarity, span_start)
);
CREATE INDEX IF NOT EXISTS ix_mem_ev_owner ON mem_evidence(owner_kind, owner_id);
CREATE INDEX IF NOT EXISTS ix_mem_ev_event ON mem_evidence(event_id);

CREATE TABLE IF NOT EXISTS mem_tasks (
  task_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  source_id TEXT,
  episode_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  seq INTEGER NOT NULL,
  claimed_by TEXT,
  claimed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  permanent INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_mem_tasks_pick ON mem_tasks(status, permanent, seq);

CREATE TABLE IF NOT EXISTS mem_batches (
  batch_id TEXT PRIMARY KEY,
  task_id TEXT,
  input_hash TEXT,
  plan_json TEXT NOT NULL,
  rejected_json TEXT NOT NULL DEFAULT '[]',
  decisions_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

-- ── L3 派生层、展示偏好、提案审批与逐调用遥测账本 ──────────────────
CREATE TABLE IF NOT EXISTS view_preferences (
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  snooze_until TEXT,
  dismissed_sunk INTEGER NOT NULL DEFAULT 0,
  order_bias REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);

CREATE TABLE IF NOT EXISTS mem_proposals (
  proposal_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  call_id TEXT,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  changes_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  applied_change_ids_json TEXT NOT NULL DEFAULT '[]',
  batch_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_mem_proposals_session ON mem_proposals(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS attention_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  input_fingerprint TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  excluded_summary_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matter_presentations (
  matter_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefs (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL,
  day TEXT NOT NULL,
  mode TEXT NOT NULL,
  input_hash TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_usage_ledger (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  day TEXT NOT NULL,
  pool TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  role TEXT NOT NULL,
  source_id TEXT,
  episode_id TEXT,
  matter_ids_json TEXT NOT NULL DEFAULT '[]',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cache_observed INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error_code TEXT,
  retry_of TEXT,
  useful_delta_count INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_usage_day ON llm_usage_ledger(day, pool, role);
CREATE INDEX IF NOT EXISTS ix_usage_ts ON llm_usage_ledger(ts DESC);

-- ── RSI 受控自我强化元数据表（Schema v7，严格独立于业务 mem_* 表） ────
CREATE TABLE IF NOT EXISTS rsi_work_units (
  unit_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  source_id TEXT,
  episode_id TEXT,
  matter_id TEXT,
  unit_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  intent_type TEXT NOT NULL,
  origin TEXT NOT NULL,
  delegability TEXT NOT NULL,
  handoff_id TEXT,
  proposal_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'in_progress',
  effective INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_rsi_units_day ON rsi_work_units(day, delegability, origin);
CREATE INDEX IF NOT EXISTS ix_rsi_units_occurred ON rsi_work_units(occurred_at DESC);

CREATE TABLE IF NOT EXISTS rsi_handoffs (
  handoff_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  matter_id TEXT,
  workspace_path TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'business',
  opened_at TEXT,
  status TEXT NOT NULL DEFAULT 'dispatched',
  evaluation_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  evaluated_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_rsi_handoffs_session ON rsi_handoffs(session_id);
CREATE INDEX IF NOT EXISTS ix_rsi_handoffs_created ON rsi_handoffs(created_at DESC);

CREATE TABLE IF NOT EXISTS rsi_reviews (
  review_id TEXT PRIMARY KEY,
  review_day TEXT NOT NULL UNIQUE,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  status TEXT NOT NULL,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  missed_delegations_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  snapshot_id TEXT,
  presented_at TEXT,
  dismissed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rsi_proposals (
  proposal_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  target_metrics_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  root_cause TEXT NOT NULL,
  design_plan_json TEXT NOT NULL DEFAULT '{}',
  verification_criteria TEXT NOT NULL DEFAULT '',
  rollback_plan TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  artifact_path TEXT,
  discussion_session_id TEXT,
  applied_snapshot_id TEXT,
  reject_reason TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_rsi_proposals_review ON rsi_proposals(review_id, status);

CREATE TABLE IF NOT EXISTS rsi_rejected_memory (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  pattern_summary TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_proposal_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS rsi_system_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  git_sha TEXT,
  rules_hash TEXT NOT NULL,
  agents_md_hash TEXT NOT NULL,
  autonomy_policy_json TEXT NOT NULL DEFAULT '{}',
  linked_proposal_id TEXT,
  rollback_payload_json TEXT NOT NULL DEFAULT '{}',
  metrics_before_json TEXT NOT NULL DEFAULT '{}',
  metrics_after_json TEXT,
  evaluation_status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  evaluated_at TEXT
);

-- ── 执行编排层表（Schema v8，严格独立于 L2 mem_* 语义表） ──────────────
CREATE TABLE IF NOT EXISTS orch_mandates (
  mandate_id TEXT PRIMARY KEY,
  origin TEXT NOT NULL CHECK (origin IN ('explicit', 'inferred')),
  source_session_id TEXT,
  parent_mandate_id TEXT,
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]',
  write_intent TEXT NOT NULL DEFAULT 'write' CHECK (write_intent IN ('readonly', 'write')),
  allow_external_side_effects INTEGER NOT NULL DEFAULT 0,
  constraints_json TEXT NOT NULL DEFAULT '[]',
  policy_key TEXT,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_orch_mandates_no_update
BEFORE UPDATE ON orch_mandates BEGIN
  SELECT RAISE(ABORT, 'orch_mandates is immutable/append-only');
END;
CREATE TRIGGER IF NOT EXISTS trg_orch_mandates_no_delete
BEFORE DELETE ON orch_mandates BEGIN
  SELECT RAISE(ABORT, 'orch_mandates is immutable/append-only');
END;

CREATE TABLE IF NOT EXISTS orch_tickets (
  ticket_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  handoff_id TEXT UNIQUE,
  mandate_id TEXT NOT NULL REFERENCES orch_mandates(mandate_id),
  matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  context_summary TEXT NOT NULL DEFAULT '',
  constraints_json TEXT NOT NULL DEFAULT '[]',
  workspace_root TEXT NOT NULL,
  effective_cwd TEXT NOT NULL,
  isolation_mode TEXT NOT NULL DEFAULT 'shared' CHECK (isolation_mode IN ('shared', 'worktree')),
  worktree_branch TEXT,
  worktree_base_sha TEXT,
  worktree_status TEXT NOT NULL DEFAULT 'none',
  write_intent TEXT NOT NULL DEFAULT 'write' CHECK (write_intent IN ('readonly', 'write')),
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','working','waiting_human','reviewable','done','failed','cancelled')),
  wait_reason TEXT,
  working_phase TEXT,
  active_session_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  followup_count INTEGER NOT NULL DEFAULT 0,
  rework_count INTEGER NOT NULL DEFAULT 0,
  last_report_json TEXT,
  last_report_source TEXT,
  last_report_seq INTEGER NOT NULL DEFAULT 0,
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL,
  stall_warning_at TEXT,
  error_code TEXT,
  error_message TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_orch_tickets_status ON orch_tickets(status, priority DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_orch_tickets_session ON orch_tickets(active_session_id);
CREATE INDEX IF NOT EXISTS ix_orch_tickets_repo_active ON orch_tickets(workspace_root, status, write_intent);
CREATE INDEX IF NOT EXISTS ix_orch_tickets_matter ON orch_tickets(matter_id);

CREATE TABLE IF NOT EXISTS orch_ticket_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL REFERENCES orch_tickets(ticket_id) ON DELETE CASCADE,
  session_id TEXT,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_orch_events_ticket ON orch_ticket_events(ticket_id, id DESC);

CREATE TABLE IF NOT EXISTS orch_effects (
  effect_id TEXT PRIMARY KEY,
  effect_key TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL REFERENCES orch_tickets(ticket_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  seq INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_orch_effects_drain ON orch_effects(status, next_retry_at, seq);
CREATE INDEX IF NOT EXISTS ix_orch_effects_ticket ON orch_effects(ticket_id, status);

CREATE TABLE IF NOT EXISTS orch_subscriptions (
  sub_key TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES orch_tickets(ticket_id) ON DELETE CASCADE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (sub_key, ticket_id)
);
CREATE INDEX IF NOT EXISTS ix_orch_subs_active ON orch_subscriptions(sub_key, active);

CREATE TABLE IF NOT EXISTS orch_intake_candidates (
  candidate_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref_id TEXT,
  autonomy_mode TEXT NOT NULL DEFAULT 'observe' CHECK (autonomy_mode IN ('off', 'observe', 'auto')),
  gate_status TEXT NOT NULL DEFAULT 'pending',
  gate_rule TEXT,
  eval_score REAL,
  proposed_spec_json TEXT NOT NULL DEFAULT '{}',
  decision_status TEXT NOT NULL DEFAULT 'observed',
  linked_ticket_id TEXT REFERENCES orch_tickets(ticket_id),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_orch_intake_fp ON orch_intake_candidates(fingerprint, created_at DESC);

-- ── Schema v9/v10: 今日 Todo 双主体工作台域表（严格独立于业务 L2 mem_*，幂等无损升级） ──
CREATE TABLE IF NOT EXISTS daily_todo_templates (
  template_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT 'user'
    CHECK (owner IN ('user', 'assistant')),
  generation_mode TEXT NOT NULL DEFAULT 'static'
    CHECK (generation_mode IN ('static', 'plan_generated', 'assistant_routine')),
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  plan_spec_json TEXT NOT NULL DEFAULT '{}',
  execution_prompt TEXT NOT NULL DEFAULT '',
  schedule_time TEXT NOT NULL DEFAULT '09:00',
  schedule_days_json TEXT NOT NULL DEFAULT '["mon","tue","wed","thu","fri","sat","sun"]',
  notify_policy TEXT NOT NULL DEFAULT 'always'
    CHECK (notify_policy IN ('always', 'only_on_new_findings')),
  priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  domain_id TEXT REFERENCES mem_domains(domain_id) ON DELETE SET NULL,
  matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
  workspace_path TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  last_run_day TEXT,
  last_run_at TEXT,
  last_run_status TEXT,
  last_summary TEXT NOT NULL DEFAULT '',
  seen_keys_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_daily_todo_templates_enabled
  ON daily_todo_templates(enabled, sort_order ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS ix_daily_todo_templates_owner
  ON daily_todo_templates(owner, enabled, sort_order ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS daily_todos (
  todo_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  bucket TEXT NOT NULL DEFAULT 'daily'
    CHECK (bucket IN ('daily', 'in_progress', 'done')),
  origin TEXT NOT NULL DEFAULT 'manual'
    CHECK (origin IN ('manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'ticket', 'session', 'external')),
  template_id TEXT REFERENCES daily_todo_templates(template_id) ON DELETE SET NULL,
  run_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'waiting', 'reviewable', 'blocked', 'failed', 'done', 'snoozed', 'cancelled')),
  phase_text TEXT,
  progress_percent INTEGER,
  todo_progress_json TEXT,
  needs_attention INTEGER NOT NULL DEFAULT 0,
  wait_reason TEXT,
  matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
  domain_id TEXT REFERENCES mem_domains(domain_id) ON DELETE SET NULL,
  ticket_id TEXT REFERENCES orch_tickets(ticket_id) ON DELETE SET NULL,
  session_id TEXT,
  workspace_path TEXT,
  callback_key TEXT,
  external_ref TEXT,
  source_ref TEXT,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  pinned INTEGER NOT NULL DEFAULT 0,
  snooze_until TEXT,
  user_locked INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  last_callback_at TEXT,
  last_synthesized_at TEXT,
  completed_at TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_daily_todos_day_bucket
  ON daily_todos(day, deleted, bucket, pinned DESC, priority DESC, sort_order ASC, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_todos_bucket_active
  ON daily_todos(bucket, deleted, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_todos_ticket ON daily_todos(ticket_id);
CREATE INDEX IF NOT EXISTS ix_daily_todos_session ON daily_todos(session_id);
CREATE INDEX IF NOT EXISTS ix_daily_todos_matter ON daily_todos(matter_id);
CREATE INDEX IF NOT EXISTS ix_daily_todos_callback_key ON daily_todos(callback_key);
CREATE INDEX IF NOT EXISTS ix_daily_todos_external_ref ON daily_todos(external_ref);
CREATE INDEX IF NOT EXISTS ix_daily_todos_source_ref ON daily_todos(day, source_ref);
CREATE INDEX IF NOT EXISTS ix_daily_todos_template_day ON daily_todos(template_id, day, deleted);
CREATE INDEX IF NOT EXISTS ix_daily_todos_run ON daily_todos(run_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_daily_todos_day_template
  ON daily_todos(day, template_id) WHERE template_id IS NOT NULL AND origin = 'recurring';

CREATE TABLE IF NOT EXISTS daily_routine_runs (
  run_id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES daily_todo_templates(template_id) ON DELETE CASCADE,
  owner TEXT NOT NULL CHECK (owner IN ('user', 'assistant')),
  day TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed', 'skipped', 'cancelled')),
  session_id TEXT,
  todo_id TEXT,
  has_new_findings INTEGER NOT NULL DEFAULT 0,
  headline TEXT NOT NULL DEFAULT '',
  report_markdown TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_daily_routine_runs_template_day
  ON daily_routine_runs(template_id, day DESC, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_routine_runs_day
  ON daily_routine_runs(day DESC, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_routine_runs_session
  ON daily_routine_runs(session_id);

CREATE TABLE IF NOT EXISTS daily_todo_callbacks (
  callback_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT UNIQUE,
  todo_id TEXT NOT NULL REFERENCES daily_todos(todo_id),
  channel TEXT NOT NULL CHECK (channel IN ('ticket', 'session', 'webhook', 'tool', 'system')),
  actor TEXT NOT NULL DEFAULT 'external',
  status TEXT,
  phase_text TEXT,
  progress_percent INTEGER,
  todo_progress_json TEXT,
  summary TEXT,
  needs_attention INTEGER,
  wait_reason TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_daily_todo_callbacks_todo
  ON daily_todo_callbacks(todo_id, callback_id DESC);
CREATE TRIGGER IF NOT EXISTS trg_daily_todo_callbacks_no_update
BEFORE UPDATE ON daily_todo_callbacks BEGIN
  SELECT RAISE(ABORT, 'daily_todo_callbacks is append-only');
END;
CREATE TRIGGER IF NOT EXISTS trg_daily_todo_callbacks_no_delete
BEFORE DELETE ON daily_todo_callbacks BEGIN
  SELECT RAISE(ABORT, 'daily_todo_callbacks is append-only');
END;

CREATE TABLE IF NOT EXISTS daily_todo_runs (
  run_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  hour_slot TEXT NOT NULL,
  trigger_kind TEXT NOT NULL DEFAULT 'hourly',
  input_fingerprint TEXT,
  status TEXT NOT NULL DEFAULT 'completed'
    CHECK (status IN ('running', 'completed', 'reused', 'skipped', 'failed')),
  model_called INTEGER NOT NULL DEFAULT 0,
  model_info_json TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  preserved_locked_count INTEGER NOT NULL DEFAULT 0,
  preserved_fresh_callback_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_daily_todo_runs_day
  ON daily_todo_runs(day, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_todo_runs_slot
  ON daily_todo_runs(hour_slot, status);

-- ── Schema v14: 今日下一步按需下钻版本水印缓存（同版本命中直接复用，绝不重复触发） ──
CREATE TABLE IF NOT EXISTS daily_todo_drilldown_cache (
  target_kind TEXT NOT NULL
    CHECK (target_kind IN ('feishu_chat', 'session', 'ticket', 'matter', 'episode')),
  target_id TEXT NOT NULL,
  source_watermark TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok'
    CHECK (status IN ('ok', 'exhausted', 'unavailable')),
  summary_text TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  PRIMARY KEY (target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS ix_daily_todo_drilldown_expires
  ON daily_todo_drilldown_cache(expires_at);

-- ── Schema v12: 四层资源拓扑与云算力自保护沙箱注册表（独立于业务 L2 mem_*） ──
CREATE TABLE IF NOT EXISTS infra_compute_units (
  unit_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cloud_ci_cron',
  trust_tier TEXT NOT NULL DEFAULT 'untrusted_ephemeral_cloud',
  sandbox_profile TEXT NOT NULL DEFAULT 'v1',
  status TEXT NOT NULL DEFAULT 'unknown',
  availability TEXT NOT NULL DEFAULT 'unknown',
  role TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  specs_json TEXT NOT NULL DEFAULT '{}',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  last_probe_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_infra_compute_tier_status
  ON infra_compute_units(trust_tier, status);

CREATE TABLE IF NOT EXISTS infra_storage_units (
  unit_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cloud_drive',
  trust_tier TEXT NOT NULL DEFAULT 'partitioned_encrypted_cloud',
  status TEXT NOT NULL DEFAULT 'unknown',
  capacity_gb REAL,
  used_gb REAL,
  avail_gb REAL,
  connector TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  zones_json TEXT NOT NULL DEFAULT '[]',
  footprint_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_infra_storage_kind_status
  ON infra_storage_units(kind, status);

CREATE TABLE IF NOT EXISTS infra_task_mappings (
  task_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  schedule TEXT NOT NULL DEFAULT '',
  execution_mode TEXT NOT NULL DEFAULT 'deterministic_0llm',
  preferred_compute TEXT NOT NULL DEFAULT 'cu:local-mac',
  current_compute TEXT NOT NULL DEFAULT 'cu:local-mac',
  fallback_compute TEXT NOT NULL DEFAULT 'cu:local-mac',
  sandbox_profile TEXT NOT NULL DEFAULT 'v1',
  sandbox_zone TEXT NOT NULL DEFAULT '',
  trust_boundary TEXT NOT NULL DEFAULT '',
  compute_reason TEXT NOT NULL DEFAULT '',
  data_policy_json TEXT NOT NULL DEFAULT '{}',
  template_id TEXT,
  matter_id TEXT,
  local_schedule_id TEXT,
  last_incident_json TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_infra_tasks_compute_status
  ON infra_task_mappings(current_compute, status);

CREATE TABLE IF NOT EXISTS sandbox_profiles (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  is_active INTEGER NOT NULL DEFAULT 0,
  defense_rings_json TEXT NOT NULL DEFAULT '{}',
  additions_json TEXT NOT NULL DEFAULT '[]',
  rules_json TEXT NOT NULL DEFAULT '{}',
  changelog TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandbox_quarantine (
  quarantine_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  compute_unit_id TEXT,
  sandbox_version TEXT NOT NULL DEFAULT 'v1',
  source_path TEXT,
  envelope_sha256 TEXT NOT NULL DEFAULT '',
  risk_level TEXT NOT NULL DEFAULT 'high'
    CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  violations_json TEXT NOT NULL DEFAULT '[]',
  raw_preview TEXT NOT NULL DEFAULT '',
  raw_envelope_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'quarantined'
    CHECK (status IN ('quarantined', 'reviewed_dismissed', 'reviewed_confirmed_attack', 'reprocessed')),
  resolution_note TEXT,
  detected_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_sandbox_quarantine_status
  ON sandbox_quarantine(status, detected_at DESC);
CREATE INDEX IF NOT EXISTS ix_sandbox_quarantine_task
  ON sandbox_quarantine(task_id, detected_at DESC);

CREATE TABLE IF NOT EXISTS sandbox_audit_runs (
  audit_id TEXT PRIMARY KEY,
  audit_kind TEXT NOT NULL DEFAULT 'self_check'
    CHECK (audit_kind IN ('self_check', 'red_team', 'envelope_ingest', 'sync_check', 'profile_upgrade')),
  sandbox_version TEXT NOT NULL DEFAULT 'v1',
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'passed'
    CHECK (status IN ('passed', 'warning', 'failed', 'blocked')),
  total_checks INTEGER NOT NULL DEFAULT 0,
  passed_checks INTEGER NOT NULL DEFAULT 0,
  failed_checks INTEGER NOT NULL DEFAULT 0,
  red_team_leaks INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  checks_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_sandbox_audit_started
  ON sandbox_audit_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS ix_sandbox_audit_kind
  ON sandbox_audit_runs(audit_kind, started_at DESC);
`

/** DSU 用于规范人物 same_as / not_same_as 决议。 */
function buildPersonCanonicalMap(people, relations) {
  const parent = new Map(people.map((p) => [p.personId, p.personId]))
  const find = (x) => {
    let root = x
    while (parent.get(root) && parent.get(root) !== root) root = parent.get(root)
    let cur = x
    while (parent.get(cur) && parent.get(cur) !== root) {
      const next = parent.get(cur)
      parent.set(cur, root)
      cur = next
    }
    return root
  }
  const blocked = new Set()
  const ordered = [...relations]
    .filter((r) => ['same_as', 'not_same_as'].includes(r.relationKind) && r.status === 'active')
    .sort((a, b) => String(a.updatedAt ?? '').localeCompare(String(b.updatedAt ?? '')))
  const latestPair = new Map()
  for (const r of ordered) {
    const key = [r.fromId, r.toId].sort().join('\u0000')
    latestPair.set(key, r.relationKind)
  }
  for (const [key, kind] of latestPair) {
    if (kind === 'not_same_as') blocked.add(key)
  }
  for (const [key, kind] of latestPair) {
    if (kind !== 'same_as') continue
    const [a, b] = key.split('\u0000')
    if (!parent.has(a) || !parent.has(b)) continue
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) continue
    // 检查两个分量间是否有 not_same_as 阻断
    let conflict = false
    const membersA = people.filter((p) => find(p.personId) === ra).map((p) => p.personId)
    const membersB = people.filter((p) => find(p.personId) === rb).map((p) => p.personId)
    for (const ma of membersA) {
      for (const mb of membersB) {
        if (blocked.has([ma, mb].sort().join('\u0000'))) { conflict = true; break }
      }
      if (conflict) break
    }
    if (!conflict) parent.set(rb, ra)
  }

  const byRoot = new Map()
  for (const p of people) {
    const r = find(p.personId)
    if (!byRoot.has(r)) byRoot.set(r, [])
    byRoot.get(r).push(p)
  }
  const canonicalById = new Map()
  const canonicalList = []
  for (const members of byRoot.values()) {
    members.sort((a, b) => Number(b.status === 'confirmed') - Number(a.status === 'confirmed')
      || b.version - a.version
      || String(b.updatedAt).localeCompare(String(a.updatedAt))
      || a.personId.localeCompare(b.personId))
    const primary = members[0]
    const merged = {
      ...primary,
      memberPersonIds: members.map((m) => m.personId),
      aliases: [...new Set(members.flatMap((m) => [m.label, ...(m.aliases ?? [])]).filter((a) => a && a !== primary.label))],
    }
    canonicalList.push(merged)
    for (const m of members) canonicalById.set(m.personId, merged)
  }
  return { list: canonicalList, byId: canonicalById }
}

export function createMemoryStore({ filePath = ':memory:', logger = console, now = () => Date.now() } = {}) {
  const isMemory = !filePath || filePath === ':memory:'
  if (!isMemory) {
    mkdirSync(dirname(filePath), { recursive: true })
  }

  // 若打开旧版 schema (<5) 的文件，先无损备份再建干净 Schema 5（用户指示不背历史包袱）
  if (!isMemory && existsSync(filePath)) {
    const probe = new DatabaseSync(filePath, { readOnly: true })
    const oldVer = Number(probe.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    probe.close()
    if (oldVer > 0 && oldVer < WORKBENCH_SCHEMA_VERSION) {
      const bakPath = `${filePath}.v${oldVer}.bak`
      if (!existsSync(bakPath)) {
        copyFileSync(filePath, bakPath)
        logger?.info?.(`dsh-assistant: 已自动备份旧版数据库至 ${bakPath}`)
      }
    }
  }

  const db = new DatabaseSync(isMemory ? ':memory:' : filePath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')

  const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  if (currentVersion >= 5 && currentVersion < WORKBENCH_SCHEMA_VERSION) {
    // Schema v5..v9 -> v10 无损原地增量迁移：保留全部 L1/L2/L3、RSI、Orch 与今日 Todo 历史数据
    if (currentVersion === 5) {
      const epCols = new Set(db.prepare('PRAGMA table_info(episodic_events)').all().map((c) => c.name))
      if (!epCols.has('actor')) db.exec('ALTER TABLE episodic_events ADD COLUMN actor TEXT')
      if (!epCols.has('context')) db.exec('ALTER TABLE episodic_events ADD COLUMN context TEXT')
      if (!epCols.has('signal_kind')) db.exec('ALTER TABLE episodic_events ADD COLUMN signal_kind TEXT')
    }

    // Schema v9 -> v10：若 daily_todo_templates / daily_todos 已存在，先原地扩展字段并无损升级 CHECK/索引
    const hasDailyTemplates = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_todo_templates'`).get())
    if (hasDailyTemplates) {
      const tplCols = new Set(db.prepare('PRAGMA table_info(daily_todo_templates)').all().map((c) => c.name))
      const tplAddCols = [
        ['owner', `TEXT NOT NULL DEFAULT 'user' CHECK (owner IN ('user', 'assistant'))`],
        ['generation_mode', `TEXT NOT NULL DEFAULT 'static' CHECK (generation_mode IN ('static', 'plan_generated', 'assistant_routine'))`],
        ['plan_spec_json', `TEXT NOT NULL DEFAULT '{}'`],
        ['execution_prompt', `TEXT NOT NULL DEFAULT ''`],
        ['schedule_time', `TEXT NOT NULL DEFAULT '09:00'`],
        ['schedule_days_json', `TEXT NOT NULL DEFAULT '["mon","tue","wed","thu","fri","sat","sun"]'`],
        ['notify_policy', `TEXT NOT NULL DEFAULT 'always' CHECK (notify_policy IN ('always', 'only_on_new_findings'))`],
        ['last_run_day', 'TEXT'],
        ['last_run_at', 'TEXT'],
        ['last_run_status', 'TEXT'],
        ['last_summary', `TEXT NOT NULL DEFAULT ''`],
        ['seen_keys_json', `TEXT NOT NULL DEFAULT '[]'`],
      ]
      for (const [colName, colDef] of tplAddCols) {
        if (!tplCols.has(colName)) {
          db.exec(`ALTER TABLE daily_todo_templates ADD COLUMN ${colName} ${colDef}`)
        }
      }
    }

    const dailyTodosMeta = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='daily_todos'`).get()
    if (dailyTodosMeta) {
      const todoCols = new Set(db.prepare('PRAGMA table_info(daily_todos)').all().map((c) => c.name))
      const needsRebuild = !todoCols.has('run_id') || !String(dailyTodosMeta.sql ?? '').includes('plan_generated')
      if (needsRebuild) {
        db.exec('PRAGMA foreign_keys = OFF')
        db.exec('BEGIN IMMEDIATE')
        try {
          db.exec(`
            CREATE TABLE daily_todos_v10 (
              todo_id TEXT PRIMARY KEY,
              day TEXT NOT NULL,
              bucket TEXT NOT NULL DEFAULT 'daily'
                CHECK (bucket IN ('daily', 'in_progress', 'done')),
              origin TEXT NOT NULL DEFAULT 'manual'
                CHECK (origin IN ('manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'ticket', 'session', 'external')),
              template_id TEXT REFERENCES daily_todo_templates(template_id) ON DELETE SET NULL,
              run_id TEXT,
              title TEXT NOT NULL,
              summary TEXT NOT NULL DEFAULT '',
              priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
              status TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'in_progress', 'waiting', 'reviewable', 'blocked', 'failed', 'done', 'snoozed', 'cancelled')),
              phase_text TEXT,
              progress_percent INTEGER,
              todo_progress_json TEXT,
              needs_attention INTEGER NOT NULL DEFAULT 0,
              wait_reason TEXT,
              matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
              domain_id TEXT REFERENCES mem_domains(domain_id) ON DELETE SET NULL,
              ticket_id TEXT REFERENCES orch_tickets(ticket_id) ON DELETE SET NULL,
              session_id TEXT,
              workspace_path TEXT,
              callback_key TEXT,
              external_ref TEXT,
              source_ref TEXT,
              evidence_ids_json TEXT NOT NULL DEFAULT '[]',
              metadata_json TEXT NOT NULL DEFAULT '{}',
              pinned INTEGER NOT NULL DEFAULT 0,
              snooze_until TEXT,
              user_locked INTEGER NOT NULL DEFAULT 0,
              deleted INTEGER NOT NULL DEFAULT 0,
              last_callback_at TEXT,
              last_synthesized_at TEXT,
              completed_at TEXT,
              sort_order INTEGER NOT NULL DEFAULT 0,
              version INTEGER NOT NULL DEFAULT 1,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            INSERT INTO daily_todos_v10(
              todo_id, day, bucket, origin, template_id, run_id, title, summary, priority, status,
              phase_text, progress_percent, todo_progress_json, needs_attention, wait_reason,
              matter_id, domain_id, ticket_id, session_id, workspace_path,
              callback_key, external_ref, source_ref, evidence_ids_json, metadata_json,
              pinned, snooze_until, user_locked, deleted,
              last_callback_at, last_synthesized_at, completed_at, sort_order, version, created_at, updated_at
            )
            SELECT
              todo_id, day, bucket, origin, template_id, ${todoCols.has('run_id') ? 'run_id' : 'NULL'}, title, summary, priority, status,
              phase_text, progress_percent, todo_progress_json, needs_attention, wait_reason,
              matter_id, domain_id, ticket_id, session_id, workspace_path,
              callback_key, external_ref, source_ref, evidence_ids_json, metadata_json,
              pinned, snooze_until, user_locked, deleted,
              last_callback_at, last_synthesized_at, completed_at, sort_order, version, created_at, updated_at
            FROM daily_todos;
            DROP TABLE daily_todos;
            ALTER TABLE daily_todos_v10 RENAME TO daily_todos;
          `)
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          db.exec('PRAGMA foreign_keys = ON')
          throw err
        }
        db.exec('PRAGMA foreign_keys = ON')
      }
    }

    // Schema v12 -> v13：为 llm_usage_ledger 增加 outcome 列，区分合法 nothingNew: true（noop_valid）与异常零产出
    const hasUsageLedger = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_usage_ledger'`).get())
    if (hasUsageLedger) {
      const ledgerCols = new Set(db.prepare('PRAGMA table_info(llm_usage_ledger)').all().map((c) => c.name))
      if (!ledgerCols.has('outcome')) {
        db.exec(`ALTER TABLE llm_usage_ledger ADD COLUMN outcome TEXT NOT NULL DEFAULT ''`)
      }
    }

    db.exec(SCHEMA_SQL)
    if (currentVersion === 5) {
      // 将旧 mem_matters 里的纯 L3 展示状态（pinned / snooze_until）无损迁移至 view_preferences
      const migratedAt = new Date(now()).toISOString()
      const legacyMatters = db.prepare('SELECT matter_id, snooze_until, user_overrides_json FROM mem_matters').all()
      const insPref = db.prepare(`
        INSERT OR IGNORE INTO view_preferences(target_kind, target_id, pinned, snooze_until, dismissed_sunk, order_bias, updated_at)
        VALUES ('matter', ?, ?, ?, 0, 0, ?)
      `)
      for (const row of legacyMatters) {
        const ov = parseJson(row.user_overrides_json, {})
        const pinned = ov?.pinned ? 1 : 0
        const snooze = row.snooze_until ?? null
        if (pinned || snooze) insPref.run(row.matter_id, pinned, snooze, migratedAt)
      }
    }
    db.exec(`PRAGMA user_version = ${WORKBENCH_SCHEMA_VERSION}`)
    logger?.info?.(`dsh-assistant: 工作台数据库已完成 Schema v${currentVersion} → v${WORKBENCH_SCHEMA_VERSION} 无损迁移`)
  } else if (currentVersion !== WORKBENCH_SCHEMA_VERSION) {
    // 保留旧设置/绑定（若旧 state 表存在），确保用户配置不丢
    let preservedSettings = null
    let preservedBinding = null
    const hasState = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='state'`).get())
    if (hasState && currentVersion > 0 && currentVersion < 5) {
      try {
        const row = db.prepare('SELECT settings, binding FROM state WHERE id = 1').get()
        if (row?.settings) preservedSettings = parseJson(row.settings, null)
        if (row?.binding) preservedBinding = parseJson(row.binding, null)
      } catch (err) { logger?.debug?.(`dsh-assistant: 读取旧 state 配置失败: ${err?.message ?? err}`) }
      // 丢弃 v4 及以前旧表（原文件已完整备份至 .v<old>.bak），干净进入 Schema 6
      db.exec('PRAGMA foreign_keys = OFF')
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all()
      for (const t of tables) db.exec(`DROP TABLE IF EXISTS "${t.name}"`)
      db.exec('PRAGMA foreign_keys = ON')
    }
    db.exec(SCHEMA_SQL)
    db.exec(`PRAGMA user_version = ${WORKBENCH_SCHEMA_VERSION}`)
    const initialSettings = { ...DEFAULT_SETTINGS, ...(preservedSettings ?? {}) }
    db.prepare(`
      INSERT OR IGNORE INTO state(id, revision, settings_json, binding_json, binding_generation, references_json, draft_json)
      VALUES (1, 1, ?, ?, ?, '[]', '""')
    `).run(JSON.stringify(initialSettings), preservedBinding ? JSON.stringify(preservedBinding) : null, preservedBinding ? 1 : 0)
  } else {
    db.exec(SCHEMA_SQL)
    const ledgerCols = new Set(db.prepare('PRAGMA table_info(llm_usage_ledger)').all().map((c) => c.name))
    if (!ledgerCols.has('outcome')) {
      db.exec(`ALTER TABLE llm_usage_ledger ADD COLUMN outcome TEXT NOT NULL DEFAULT ''`)
    }
    db.prepare(`
      INSERT OR IGNORE INTO state(id, revision, settings_json, binding_json, binding_generation, references_json, draft_json)
      VALUES (1, 1, ?, NULL, 0, '[]', '""')
    `).run(JSON.stringify(DEFAULT_SETTINGS))
  }

  const iso = () => new Date(now()).toISOString()

  let txDepth = 0
  /** 显式 BEGIN IMMEDIATE 事务（支持嵌套 SAVEPOINT，防止 WAL 并发升级死锁与嵌套事务冲突）。 */
  function withImmediateTx(fn) {
    if (txDepth > 0) {
      const sp = `wb_sp_${txDepth}`
      txDepth += 1
      db.exec(`SAVEPOINT ${sp}`)
      try {
        const result = fn()
        db.exec(`RELEASE SAVEPOINT ${sp}`)
        return result
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
          db.exec(`RELEASE SAVEPOINT ${sp}`)
        } catch (rbErr) {
          logger?.debug?.(`dsh-assistant: 保存点回滚异常: ${rbErr?.message ?? rbErr}`)
        }
        throw error
      } finally {
        txDepth -= 1
      }
    }
    txDepth += 1
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch (rbErr) { logger?.debug?.(`dsh-assistant: 事务回滚异常: ${rbErr?.message ?? rbErr}`) }
      throw error
    } finally {
      txDepth -= 1
    }
  }

  function bumpRevision() {
    db.prepare('UPDATE state SET revision = revision + 1 WHERE id = 1').run()
    return Number(db.prepare('SELECT revision FROM state WHERE id = 1').get().revision)
  }

  function revision() {
    return Number(db.prepare('SELECT revision FROM state WHERE id = 1').get()?.revision ?? 1)
  }

  // ------------------------------------------------------------ 设置 / 绑定 / 引用 / Meta / Lease

  function stripDeprecatedSettings(raw = {}) {
    const cleaned = { ...(raw ?? {}) }
    for (const k of DEPRECATED_SETTINGS_KEYS) delete cleaned[k]
    // 安全红线：绝不允许明文远端密钥落入 SQLite settings_json
    delete cleaned.remoteAsrToken
    delete cleaned.remoteAsrHmacSecret
    delete cleaned.remoteAsrDstnToken
    delete cleaned.earApiToken
    delete cleaned.earHmacSecret
    if (cleaned.audioSources && typeof cleaned.audioSources === 'object' && cleaned.audioSources.remoteAsr && typeof cleaned.audioSources.remoteAsr === 'object') {
      const ra = { ...cleaned.audioSources.remoteAsr }
      delete ra.apiToken
      delete ra.token
      delete ra.hmacSecret
      delete ra.dstnToken
      delete ra.dstnSessionToken
      cleaned.audioSources = { ...cleaned.audioSources, remoteAsr: ra }
    }
    return cleaned
  }

  function mergeAudioSourcesSettings(current = {}, patch = {}, legacyRecordingEnabled = undefined, flatRemoteAliases = {}) {
    const def = DEFAULT_SETTINGS.audioSources
    const cur = current ?? {}
    const pat = patch ?? {}
    const sanitizeDevices = (list) => (Array.isArray(list) ? list : [])
      .filter((d) => d && typeof d === 'object' && String(d.configPath ?? '').trim())
      .map((d) => ({
        id: String(d.id ?? '').trim() || undefined,
        label: String(d.label ?? '').trim() || undefined,
        configPath: String(d.configPath).trim(),
        enabled: d.enabled !== false,
      }))
    const rawDwsEnabled = pat.dingtalkDws && typeof pat.dingtalkDws.enabled === 'boolean'
      ? pat.dingtalkDws.enabled
      : (typeof legacyRecordingEnabled === 'boolean'
        ? legacyRecordingEnabled
        : (typeof cur.dingtalkDws?.enabled === 'boolean' ? cur.dingtalkDws.enabled : def.dingtalkDws.enabled))
    const mergedRemote = {
      ...def.remoteAsr,
      ...(cur.remoteAsr ?? {}),
      ...(flatRemoteAliases ?? {}),
      ...(pat.remoteAsr ?? {}),
    }
    delete mergedRemote.apiToken
    delete mergedRemote.token
    delete mergedRemote.hmacSecret
    delete mergedRemote.dstnToken
    delete mergedRemote.dstnSessionToken
    if (mergedRemote.mode === 'remote_service') mergedRemote.mode = 'remote_h20'
    if (mergedRemote.mode === 'local_edge') mergedRemote.mode = 'local_mlx'
    if (!['auto', 'remote_h20', 'local_mlx'].includes(mergedRemote.mode)) {
      mergedRemote.mode = def.remoteAsr.mode
    }
    if (!['auto', 'dsh_host_mcp', 'dstn_mcp', 'mcp_http', 'direct_http'].includes(mergedRemote.transport)) {
      mergedRemote.transport = def.remoteAsr.transport
    }
    mergedRemote.directEnabled = typeof mergedRemote.directEnabled === 'boolean' ? mergedRemote.directEnabled : null
    if (!['auto', 'direct_http', 'mcp_http'].includes(mergedRemote.directTransport)) {
      mergedRemote.directTransport = def.remoteAsr.directTransport
    }
    mergedRemote.dstnEnabled = typeof mergedRemote.dstnEnabled === 'boolean' ? mergedRemote.dstnEnabled : null
    if (!['auto', 'dsh_host_mcp', 'dstn_mcp'].includes(mergedRemote.dstnTransport)) {
      mergedRemote.dstnTransport = def.remoteAsr.dstnTransport
    }
    if (!['firered', 'vibevoice', 'ensemble'].includes(mergedRemote.slowRefineAsrMode)) {
      mergedRemote.slowRefineAsrMode = def.remoteAsr.slowRefineAsrMode
    }
    if (pat.remoteAsr && (pat.remoteAsr.directEnabled === true || pat.remoteAsr.dstnEnabled === true)) {
      mergedRemote.enabled = true
    } else if (mergedRemote.directEnabled === false && mergedRemote.dstnEnabled === false) {
      mergedRemote.enabled = false
    } else {
      mergedRemote.enabled = Boolean(mergedRemote.enabled)
    }
    mergedRemote.displayName = String(mergedRemote.displayName ?? '').trim().slice(0, 64)
    mergedRemote.baseUrl = String(mergedRemote.baseUrl ?? def.remoteAsr.baseUrl).trim().replace(/\/+$/, '') || def.remoteAsr.baseUrl
    mergedRemote.mcpUrl = String(mergedRemote.mcpUrl ?? '').trim().replace(/\/+$/, '')
    mergedRemote.dstnPlatformUrl = String(mergedRemote.dstnPlatformUrl ?? def.remoteAsr.dstnPlatformUrl ?? '').trim()
    mergedRemote.dstnIntegrationId = String(mergedRemote.dstnIntegrationId ?? '').trim()
    mergedRemote.dstnSupplyId = String(mergedRemote.dstnSupplyId ?? '').trim()
    mergedRemote.dstnServiceId = String(mergedRemote.dstnServiceId ?? def.remoteAsr.dstnServiceId).trim() || def.remoteAsr.dstnServiceId
    mergedRemote.fastTimeoutMs = Math.max(200, Math.min(15_000, Number(mergedRemote.fastTimeoutMs) || def.remoteAsr.fastTimeoutMs))
    mergedRemote.healthProbeIntervalMs = Math.max(1000, Math.min(300_000, Number(mergedRemote.healthProbeIntervalMs) || def.remoteAsr.healthProbeIntervalMs))
    mergedRemote.slowRefineEnabled = mergedRemote.slowRefineEnabled !== false
    mergedRemote.slowRefineTimeoutMs = Math.max(5000, Number(mergedRemote.slowRefineTimeoutMs) || def.remoteAsr.slowRefineTimeoutMs)
    mergedRemote.slowRefinePollIntervalMs = Math.max(100, Math.min(10_000, Number(mergedRemote.slowRefinePollIntervalMs) || def.remoteAsr.slowRefinePollIntervalMs))
    mergedRemote.enableEnhance = mergedRemote.enableEnhance !== false
    mergedRemote.enableSeparate = mergedRemote.enableSeparate !== false
    mergedRemote.enableAlign = mergedRemote.enableAlign !== false
    mergedRemote.enableRefineLlm = mergedRemote.enableRefineLlm !== false
    mergedRemote.requireHmacVerification = Boolean(mergedRemote.requireHmacVerification)

    const curSpeech = cur.speech && typeof cur.speech === 'object' ? cur.speech : {}
    const patSpeech = pat.speech && typeof pat.speech === 'object' ? pat.speech : {}
    const defSpeech = def.speech
    const curMesh = curSpeech.computeMesh && typeof curSpeech.computeMesh === 'object' ? curSpeech.computeMesh : {}
    const patMesh = patSpeech.computeMesh && typeof patSpeech.computeMesh === 'object' ? patSpeech.computeMesh : {}
    const defMesh = defSpeech.computeMesh
    const mergedMeshReq = {
      ...defMesh.requirements,
      ...(curMesh.requirements ?? {}),
      ...(patMesh.requirements ?? {}),
    }
    mergedMeshReq.requireGpu = mergedMeshReq.requireGpu !== false
    mergedMeshReq.minGpuMemoryMb = Number.isFinite(Number(mergedMeshReq.minGpuMemoryMb))
      ? Math.max(0, Math.min(262_144, Math.round(Number(mergedMeshReq.minGpuMemoryMb))))
      : defMesh.requirements.minGpuMemoryMb
    mergedMeshReq.os = String(mergedMeshReq.os ?? '').trim().slice(0, 32)
    mergedMeshReq.tags = Array.isArray(mergedMeshReq.tags)
      ? [...new Set(mergedMeshReq.tags.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 20)
      : []
    mergedMeshReq.preferredMachineId = String(mergedMeshReq.preferredMachineId ?? '').trim().slice(0, 64)
    mergedMeshReq.excludeMachineIds = Array.isArray(mergedMeshReq.excludeMachineIds)
      ? [...new Set(mergedMeshReq.excludeMachineIds.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 32)
      : []

    const mergedMesh = {
      ...defMesh,
      ...curMesh,
      ...patMesh,
      enabled: Boolean(patMesh.enabled !== undefined ? patMesh.enabled : (curMesh.enabled ?? defMesh.enabled)),
      preferForBatchRefine: (patMesh.preferForBatchRefine ?? curMesh.preferForBatchRefine ?? defMesh.preferForBatchRefine) !== false,
      preferForVoiceprintMigration: Boolean(patMesh.preferForVoiceprintMigration ?? curMesh.preferForVoiceprintMigration ?? defMesh.preferForVoiceprintMigration),
      workerMode: ['auto', 'loopback_service', 'custom_command', 'openai_asr_api', 'local_python_asr'].includes(
        String(patMesh.workerMode ?? curMesh.workerMode ?? defMesh.workerMode).trim().toLowerCase(),
      )
        ? String(patMesh.workerMode ?? curMesh.workerMode ?? defMesh.workerMode).trim().toLowerCase()
        : defMesh.workerMode,
      workerEndpointUrl: String(patMesh.workerEndpointUrl ?? curMesh.workerEndpointUrl ?? '').trim().replace(/\/+$/, '').slice(0, 256),
      workerEnvFile: String(patMesh.workerEnvFile ?? curMesh.workerEnvFile ?? '').trim().slice(0, 256),
      workerCommand: String(patMesh.workerCommand ?? curMesh.workerCommand ?? '').trim().slice(0, 512),
      asrMode: ['firered', 'vibevoice', 'ensemble', 'whisper'].includes(String(patMesh.asrMode ?? curMesh.asrMode ?? defMesh.asrMode).trim().toLowerCase())
        ? String(patMesh.asrMode ?? curMesh.asrMode ?? defMesh.asrMode).trim().toLowerCase()
        : defMesh.asrMode,
      enableEnhance: (patMesh.enableEnhance ?? curMesh.enableEnhance ?? defMesh.enableEnhance) !== false,
      enableSeparate: (patMesh.enableSeparate ?? curMesh.enableSeparate ?? defMesh.enableSeparate) !== false,
      enableAlign: (patMesh.enableAlign ?? curMesh.enableAlign ?? defMesh.enableAlign) !== false,
      enableRefineLlm: (patMesh.enableRefineLlm ?? curMesh.enableRefineLlm ?? defMesh.enableRefineLlm) !== false,
      timeoutMs: Math.max(10_000, Math.min(3_600_000, Number(patMesh.timeoutMs ?? curMesh.timeoutMs) || defMesh.timeoutMs)),
      maxTasksPerJob: Math.max(1, Math.min(32, Math.round(Number(patMesh.maxTasksPerJob ?? curMesh.maxTasksPerJob) || defMesh.maxTasksPerJob))),
      windowSec: Math.max(120, Math.min(3600, Math.round(Number(patMesh.windowSec ?? curMesh.windowSec) || defMesh.windowSec))),
      requirements: mergedMeshReq,
    }

    const sanitizeRouteList = (raw, fallback) => {
      const list = Array.isArray(raw) ? raw : fallback
      return [...new Set(list.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 8)
    }
    const mergedSpeechRoutes = {
      stream_asr: sanitizeRouteList(patSpeech.routes?.stream_asr ?? curSpeech.routes?.stream_asr, defSpeech.routes.stream_asr),
      batch_transcribe: sanitizeRouteList(patSpeech.routes?.batch_transcribe ?? curSpeech.routes?.batch_transcribe, defSpeech.routes.batch_transcribe),
      deep_refine: sanitizeRouteList(patSpeech.routes?.deep_refine ?? curSpeech.routes?.deep_refine, defSpeech.routes.deep_refine),
      voiceprint_embed: sanitizeRouteList(patSpeech.routes?.voiceprint_embed ?? curSpeech.routes?.voiceprint_embed, defSpeech.routes.voiceprint_embed),
    }
    const mergedSpeech = {
      ...defSpeech,
      ...curSpeech,
      ...patSpeech,
      remoteServiceLabel: String(patSpeech.remoteServiceLabel ?? curSpeech.remoteServiceLabel ?? mergedRemote.displayName ?? '').trim().slice(0, 64),
      routes: mergedSpeechRoutes,
      computeMesh: mergedMesh,
    }

    return {
      ...def,
      ...cur,
      ...pat,
      a1Ble: {
        ...def.a1Ble,
        ...(cur.a1Ble ?? {}),
        ...(pat.a1Ble ?? {}),
        devices: pat.a1Ble && 'devices' in pat.a1Ble
          ? sanitizeDevices(pat.a1Ble.devices)
          : sanitizeDevices(cur.a1Ble?.devices ?? def.a1Ble.devices),
      },
      macAudio: (() => {
        const curMac = cur.macAudio ?? {}
        const patMac = pat.macAudio ?? {}
        const rawExclude = patMac.excludedSystemAudioApps !== undefined
          ? patMac.excludedSystemAudioApps
          : (curMac.excludedSystemAudioApps !== undefined ? curMac.excludedSystemAudioApps : def.macAudio.excludedSystemAudioApps)
        const parsedApps = Array.isArray(rawExclude)
          ? rawExclude
          : (typeof rawExclude === 'string' ? rawExclude.split(/[\n,;，；]+/u) : def.macAudio.excludedSystemAudioApps)
        const excludedSystemAudioApps = [...new Set(
          parsedApps.map((s) => String(s ?? '').trim()).filter((s) => s.length >= 2 && s.length <= 128),
        )].slice(0, 64)
        return {
          ...def.macAudio,
          ...curMac,
          ...patMac,
          enabled: (patMac.enabled ?? curMac.enabled ?? def.macAudio.enabled) !== false,
          excludeMusicApps: (patMac.excludeMusicApps ?? curMac.excludeMusicApps ?? def.macAudio.excludeMusicApps) !== false,
          excludedSystemAudioApps,
        }
      })(),
      fastTrack: (() => {
        const curFt = cur.fastTrack ?? {}
        const patFt = pat.fastTrack ?? {}
        const defFt = def.fastTrack ?? DEFAULT_FAST_TRACK_SETTINGS
        const rawBacklog = patFt.maxBacklogMs !== undefined ? patFt.maxBacklogMs : curFt.maxBacklogMs
        const numBacklog = rawBacklog === 0 || rawBacklog === '0'
          ? 0
          : (Number.isFinite(Number(rawBacklog)) && Number(rawBacklog) > 0
            ? Math.max(2_000, Math.min(300_000, Math.round(Number(rawBacklog))))
            : defFt.maxBacklogMs)
        const rawMaxUtt = Number(patFt.maxUtteranceSec ?? curFt.maxUtteranceSec)
        const maxUtteranceSec = Number.isFinite(rawMaxUtt) && rawMaxUtt > 0
          ? Number(Math.max(2.5, Math.min(20, rawMaxUtt)).toFixed(1))
          : defFt.maxUtteranceSec
        const rawSilence = Number(patFt.minSilenceMs ?? curFt.minSilenceMs)
        const minSilenceMs = Number.isFinite(rawSilence) && rawSilence > 0
          ? Math.max(200, Math.min(3000, Math.round(rawSilence)))
          : defFt.minSilenceMs
        const rawPartial = Number(patFt.partialIntervalMs ?? curFt.partialIntervalMs)
        const partialIntervalMs = Number.isFinite(rawPartial) && rawPartial > 0
          ? Math.max(400, Math.min(5000, Math.round(rawPartial)))
          : defFt.partialIntervalMs
        return {
          ...defFt,
          ...curFt,
          ...patFt,
          maxBacklogMs: numBacklog,
          maxUtteranceSec,
          minSilenceMs,
          partialIntervalMs,
        }
      })(),
      dingtalkDws: {
        ...def.dingtalkDws,
        ...(cur.dingtalkDws ?? {}),
        ...(pat.dingtalkDws ?? {}),
        enabled: Boolean(rawDwsEnabled),
      },
      pushIngest: {
        ...def.pushIngest,
        ...(cur.pushIngest ?? {}),
        ...(pat.pushIngest ?? {}),
      },
      voiceprints: {
        ...def.voiceprints,
        ...(cur.voiceprints ?? {}),
        ...(pat.voiceprints ?? {}),
      },
      segmentation: {
        ...def.segmentation,
        ...(cur.segmentation ?? {}),
        ...(pat.segmentation ?? {}),
      },
      remoteAsr: mergedRemote,
      speech: mergedSpeech,
    }
  }

  function extractFlatRemoteAsrAliases(obj = {}) {
    const out = {}
    if (typeof obj.remoteAsrEnabled === 'boolean') out.enabled = obj.remoteAsrEnabled
    if (typeof obj.asrBackendMode === 'string' && obj.asrBackendMode.trim()) out.mode = obj.asrBackendMode.trim()
    if (typeof obj.remoteAsrTransport === 'string' && obj.remoteAsrTransport.trim()) out.transport = obj.remoteAsrTransport.trim()
    if (typeof obj.remoteAsrBaseUrl === 'string' && obj.remoteAsrBaseUrl.trim()) out.baseUrl = obj.remoteAsrBaseUrl.trim()
    if (typeof obj.remoteAsrMcpUrl === 'string') out.mcpUrl = obj.remoteAsrMcpUrl.trim()
    if (typeof obj.remoteAsrDstnPlatformUrl === 'string' && obj.remoteAsrDstnPlatformUrl.trim()) out.dstnPlatformUrl = obj.remoteAsrDstnPlatformUrl.trim()
    if (typeof obj.remoteAsrDstnIntegrationId === 'string') out.dstnIntegrationId = obj.remoteAsrDstnIntegrationId.trim()
    if (typeof obj.remoteAsrDstnSupplyId === 'string') out.dstnSupplyId = obj.remoteAsrDstnSupplyId.trim()
    if (typeof obj.remoteAsrDstnServiceId === 'string' && obj.remoteAsrDstnServiceId.trim()) out.dstnServiceId = obj.remoteAsrDstnServiceId.trim()
    if (obj.remoteAsrFastTimeoutMs !== undefined) out.fastTimeoutMs = Number(obj.remoteAsrFastTimeoutMs)
    if (typeof obj.remoteAsrSlowRefineEnabled === 'boolean') out.slowRefineEnabled = obj.remoteAsrSlowRefineEnabled
    return out
  }

  function settings() {
    const row = db.prepare('SELECT settings_json FROM state WHERE id = 1').get()
    const stored = stripDeprecatedSettings(parseJson(row?.settings_json, {}) ?? {})
    // 单一事实源自动迁移：若旧配置仅有 recordingEnabled 而无 audioSources.dingtalkDws.enabled，则自动对齐
    const legacyDws = typeof stored.audioSources?.dingtalkDws?.enabled === 'boolean'
      ? stored.audioSources.dingtalkDws.enabled
      : (typeof stored.recordingEnabled === 'boolean' ? stored.recordingEnabled : DEFAULT_SETTINGS.audioSources.dingtalkDws.enabled)
    const storedFlatAliases = extractFlatRemoteAsrAliases(stored)
    const missingFlatAliases = {}
    for (const [k, v] of Object.entries(storedFlatAliases)) {
      if (stored.audioSources?.remoteAsr?.[k] === undefined) missingFlatAliases[k] = v
    }
    const audioSources = mergeAudioSourcesSettings(stored.audioSources, {}, legacyDws, missingFlatAliases)
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      assistantWorkspacePath: expandUserPath(stored.assistantWorkspacePath ?? ''),
      assistantSessionAliasPaths: normalizeAssistantAliasPaths(stored.assistantSessionAliasPaths),
      assistantUnifyDefaultPaths: stored.assistantUnifyDefaultPaths !== false,
      recordingEnabled: Boolean(audioSources.dingtalkDws.enabled),
      asrBackendMode: audioSources.remoteAsr.mode,
      remoteAsrBaseUrl: audioSources.remoteAsr.baseUrl,
      remoteAsrFastTimeoutMs: audioSources.remoteAsr.fastTimeoutMs,
      remoteAsrSlowRefineEnabled: audioSources.remoteAsr.slowRefineEnabled,
      orchestration: { ...DEFAULT_SETTINGS.orchestration, ...(stored.orchestration ?? {}) },
      dailyTodo: { ...DEFAULT_SETTINGS.dailyTodo, ...(stored.dailyTodo ?? {}) },
      cloudSync: { ...DEFAULT_SETTINGS.cloudSync, ...(stored.cloudSync ?? {}) },
      audioSources,
      novaMemory: normalizeNovaMemorySettings(stored.novaMemory),
      timezone: systemTimeZone(),
    }
  }

  function updateSettings(patch = {}) {
    return withImmediateTx(() => {
      const current = stripDeprecatedSettings(parseJson(db.prepare('SELECT settings_json FROM state WHERE id = 1').get()?.settings_json, {}) ?? {})
      const sanitizedPatch = stripDeprecatedSettings(patch)
      delete sanitizedPatch.repairAssistantWorkspaceDetached
      const flatRemoteAliases = extractFlatRemoteAsrAliases(sanitizedPatch)
      const next = { ...DEFAULT_SETTINGS, ...current, ...sanitizedPatch }
      next.assistantWorkspacePath = expandUserPath(next.assistantWorkspacePath ?? '')
      next.assistantSessionAliasPaths = normalizeAssistantAliasPaths(next.assistantSessionAliasPaths)
      next.assistantUnifyDefaultPaths = next.assistantUnifyDefaultPaths !== false
      if (sanitizedPatch.syncPolicies) {
        next.syncPolicies = {
          sessions: { ...DEFAULT_SETTINGS.syncPolicies.sessions, ...(current.syncPolicies?.sessions ?? {}), ...(sanitizedPatch.syncPolicies.sessions ?? {}) },
          recordings: { ...DEFAULT_SETTINGS.syncPolicies.recordings, ...(current.syncPolicies?.recordings ?? {}), ...(sanitizedPatch.syncPolicies.recordings ?? {}) },
        }
      }
      if (sanitizedPatch.orchestration || current.orchestration) {
        next.orchestration = {
          ...DEFAULT_SETTINGS.orchestration,
          ...(current.orchestration ?? {}),
          ...(sanitizedPatch.orchestration ?? {}),
        }
      }
      if (sanitizedPatch.dailyTodo || current.dailyTodo) {
        const prevLifeCtx = String(current.dailyTodo?.lifeContext ?? '')
        next.dailyTodo = {
          ...DEFAULT_SETTINGS.dailyTodo,
          ...(current.dailyTodo ?? {}),
          ...(sanitizedPatch.dailyTodo ?? {}),
        }
        if (sanitizedPatch.dailyTodo?.lifeContext !== undefined && String(next.dailyTodo.lifeContext ?? '') !== prevLifeCtx) {
          db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
            .run('life_context_updated_at', JSON.stringify(iso()), iso())
        }
      }
      if (sanitizedPatch.cloudSync || current.cloudSync) {
        next.cloudSync = {
          ...DEFAULT_SETTINGS.cloudSync,
          ...(current.cloudSync ?? {}),
          ...(sanitizedPatch.cloudSync ?? {}),
        }
      }
      if (sanitizedPatch.novaMemory || current.novaMemory) {
        next.novaMemory = normalizeNovaMemorySettings({
          ...(current.novaMemory ?? {}),
          ...(sanitizedPatch.novaMemory ?? {}),
        })
      }
      const dwsExplicitInPatch = typeof sanitizedPatch.audioSources?.dingtalkDws?.enabled === 'boolean'
      const legacyRecInPatch = typeof sanitizedPatch.recordingEnabled === 'boolean'
      const resolvedDwsEnabled = dwsExplicitInPatch
        ? sanitizedPatch.audioSources.dingtalkDws.enabled
        : (legacyRecInPatch
          ? sanitizedPatch.recordingEnabled
          : (typeof current.audioSources?.dingtalkDws?.enabled === 'boolean'
            ? current.audioSources.dingtalkDws.enabled
            : Boolean(current.recordingEnabled)))
      next.audioSources = mergeAudioSourcesSettings(current.audioSources, sanitizedPatch.audioSources, resolvedDwsEnabled, flatRemoteAliases)
      delete next.remoteAsrEnabled
      delete next.remoteAsrTransport
      delete next.remoteAsrMcpUrl
      delete next.remoteAsrDstnPlatformUrl
      delete next.remoteAsrDstnIntegrationId
      delete next.remoteAsrDstnSupplyId
      delete next.remoteAsrDstnServiceId
      next.recordingEnabled = Boolean(next.audioSources.dingtalkDws.enabled)
      next.asrBackendMode = next.audioSources.remoteAsr.mode
      next.remoteAsrBaseUrl = next.audioSources.remoteAsr.baseUrl
      next.remoteAsrFastTimeoutMs = next.audioSources.remoteAsr.fastTimeoutMs
      next.remoteAsrSlowRefineEnabled = next.audioSources.remoteAsr.slowRefineEnabled
      db.prepare('UPDATE state SET settings_json = ? WHERE id = 1').run(JSON.stringify(next))
      bumpRevision()
      return { ...next, timezone: systemTimeZone() }
    })
  }

  function binding() {
    const row = db.prepare('SELECT binding_json, binding_generation FROM state WHERE id = 1').get()
    const value = parseJson(row?.binding_json, null)
    return value ? { ...value, revision: Number(row?.binding_generation ?? 1) } : null
  }

  function bindingRevision() {
    const row = db.prepare('SELECT binding_generation FROM state WHERE id = 1').get()
    return Number(row?.binding_generation ?? 0)
  }

  function normalizeAssistantSessionEntry(raw) {
    if (!raw || typeof raw !== 'object') return null
    const sessionId = String(raw.sessionId ?? '').trim()
    if (!sessionId) return null
    const stamp = iso()
    return {
      sessionId,
      title: String(raw.title ?? '小助理').trim().slice(0, 80) || '小助理',
      cwd: raw.cwd ? String(raw.cwd) : null,
      dedicated: raw.dedicated !== false,
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : stamp,
      updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : stamp,
      lastMessageAt: typeof raw.lastMessageAt === 'string' && raw.lastMessageAt ? raw.lastMessageAt : null,
      lastUserMessageAt: typeof raw.lastUserMessageAt === 'string' && raw.lastUserMessageAt ? raw.lastUserMessageAt : null,
      lastAssistantMessageAt: typeof raw.lastAssistantMessageAt === 'string' && raw.lastAssistantMessageAt ? raw.lastAssistantMessageAt : null,
    }
  }

  function listAssistantSessions() {
    const raw = getMeta('assistant_sessions', [])
    const items = []
    const seen = new Set()
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        const normalized = normalizeAssistantSessionEntry(entry)
        if (!normalized || seen.has(normalized.sessionId)) continue
        seen.add(normalized.sessionId)
        items.push(normalized)
      }
    }
    const current = binding()
    if (current?.sessionId && !seen.has(String(current.sessionId))) {
      const fallback = normalizeAssistantSessionEntry({
        sessionId: current.sessionId,
        title: current.title || '小助理',
        cwd: current.cwd ?? null,
        dedicated: current.dedicated !== false,
      })
      if (fallback) items.push(fallback)
    }
    return items
  }

  function saveAssistantSessions(entries) {
    return withImmediateTx(() => {
      const cleaned = []
      const seen = new Set()
      for (const entry of Array.isArray(entries) ? entries : []) {
        const normalized = normalizeAssistantSessionEntry(entry)
        if (!normalized || seen.has(normalized.sessionId)) continue
        seen.add(normalized.sessionId)
        cleaned.push(normalized)
      }
      setMeta('assistant_sessions', cleaned)
      bumpRevision()
      return cleaned
    })
  }

  function assistantSessionIds() {
    return new Set(listAssistantSessions().map((item) => item.sessionId))
  }

  function setBinding(value, expectedRevision) {
    return withImmediateTx(() => {
      const row = db.prepare('SELECT binding_generation FROM state WHERE id = 1').get()
      const current = Number(row?.binding_generation ?? 0)
      if (expectedRevision !== undefined && expectedRevision !== current) {
        throw Object.assign(new Error('绑定状态已变化，请刷新后重试'), { code: 'BINDING_CONFLICT', status: 409 })
      }
      const nextGen = current + 1
      db.prepare('UPDATE state SET binding_json = ?, binding_generation = ? WHERE id = 1')
        .run(value ? JSON.stringify(value) : null, nextGen)
      bumpRevision()
      return value ? { ...value, revision: nextGen } : null
    })
  }

  function references() {
    const row = db.prepare('SELECT references_json, draft_json FROM state WHERE id = 1').get()
    return { references: parseJson(row?.references_json, []), draft: parseJson(row?.draft_json, '') }
  }

  function saveReferences({ references: refs = [], draft = '' } = {}) {
    return withImmediateTx(() => {
      db.prepare('UPDATE state SET references_json = ?, draft_json = ? WHERE id = 1')
        .run(JSON.stringify(refs), JSON.stringify(draft))
      bumpRevision()
      return { references: refs, draft }
    })
  }

  function getMeta(key, fallback = undefined) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row ? parseJson(row.value, fallback) : fallback
  }

  function setMeta(key, value) {
    db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(key, JSON.stringify(value), iso())
  }

  function claimLease(key, owner, ttlMs = 120_000) {
    return withImmediateTx(() => {
      const at = now()
      const row = db.prepare('SELECT owner, generation, expires_at FROM leases WHERE key = ?').get(key)
      const expired = !row || !row.expires_at || Date.parse(row.expires_at) <= at
      if (row && !expired && row.owner !== owner) return null
      const gen = Number(row?.generation ?? 0) + 1
      const exp = new Date(at + ttlMs).toISOString()
      db.prepare(`
        INSERT INTO leases(key, owner, generation, expires_at) VALUES (?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET owner=excluded.owner, generation=excluded.generation, expires_at=excluded.expires_at
      `).run(key, owner, gen, exp)
      return { key, owner, generation: gen, expiresAt: exp }
    })
  }

  function releaseLease(key, owner, generation) {
    db.prepare('DELETE FROM leases WHERE key = ? AND owner = ? AND generation = ?').run(key, owner, generation)
  }

  // ------------------------------------------------------------ L1 情景账本（Append-Only）

  function putSource(source) {
    const at = iso()
    const existing = getSource(source.id)
    const version = Number(source.version ?? existing?.version ?? 1)
    const capturedSeq = Math.max(Number(source.capturedSeq ?? 0), Number(existing?.capturedSeq ?? 0))
    db.prepare(`
      INSERT INTO sources(id, kind, title, version, discovered_at, occurred_at, updated_at, status, error_json, captured_seq, metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,
        version=excluded.version,
        occurred_at=COALESCE(excluded.occurred_at, sources.occurred_at),
        updated_at=excluded.updated_at,
        status=excluded.status,
        error_json=excluded.error_json,
        captured_seq=MAX(sources.captured_seq, excluded.captured_seq),
        metadata_json=excluded.metadata_json
    `).run(
      source.id,
      source.kind ?? existing?.kind ?? 'session',
      source.title ?? existing?.title ?? source.id,
      version,
      source.discoveredAt ?? existing?.discoveredAt ?? at,
      source.occurredAt ?? existing?.occurredAt ?? null,
      at,
      source.status ?? existing?.status ?? 'ready',
      source.error ? JSON.stringify(source.error) : null,
      capturedSeq,
      JSON.stringify({ ...(existing?.metadata ?? {}), ...(source.metadata ?? {}) }),
    )
    return getSource(source.id)
  }

  function mapSource(row) {
    if (!row) return null
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      version: Number(row.version),
      discoveredAt: row.discovered_at,
      occurredAt: row.occurred_at,
      updatedAt: row.updated_at,
      status: row.status,
      error: parseJson(row.error_json, null),
      capturedSeq: Number(row.captured_seq),
      metadata: parseJson(row.metadata_json, {}),
    }
  }

  function getSource(id) {
    return mapSource(db.prepare('SELECT * FROM sources WHERE id = ?').get(id))
  }

  function listSources() {
    return db.prepare('SELECT * FROM sources ORDER BY updated_at DESC, id ASC').all().map(mapSource)
  }

  const EVENT_ATTR_SELECT = `e.*,
    esa.role AS attr_role,
    esa.authority AS attr_authority,
    esa.profile_id AS attr_profile_id,
    esa.person_id AS attr_person_id,
    esa.relation_to_owner AS attr_relation_to_owner,
    esa.is_owner AS attr_is_owner,
    esa.attributed_by AS attr_by`
  const EVENT_ATTR_JOIN = `LEFT JOIN event_speaker_attributions esa ON esa.event_id = e.event_id`

  function mapEvent(row) {
    if (!row) return null
    const resolvedRole = row.attr_role ?? row.role
    const resolvedAuthority = row.attr_authority ?? row.authority
    const isEchoSuperseded = row.attr_by === 'system_echo_superseded'
    const ortho = normalizeOrthogonalMeta({
      authority: resolvedAuthority,
      eventType: row.event_type,
      actor: row.attr_is_owner ? 'user' : row.actor,
      context: row.context,
      signalKind: row.signal_kind,
    })
    const baseLocator = parseJson(row.locator_json, {}) ?? {}
    const attrProfileId = row.attr_profile_id ?? baseLocator.voiceprintProfileId ?? null
    const attrPersonId = row.attr_person_id ?? baseLocator.personId ?? null
    const attrRelation = row.attr_relation_to_owner ?? baseLocator.relationToOwner ?? ''
    const attrIsOwner = row.attr_is_owner !== undefined && row.attr_is_owner !== null
      ? Boolean(row.attr_is_owner)
      : Boolean(baseLocator.isOwner || resolvedAuthority === 'user_direct')
    const locator = (attrProfileId || attrPersonId || attrRelation || isEchoSuperseded || (row.attr_is_owner !== undefined && row.attr_is_owner !== null))
      ? {
          ...baseLocator,
          ...(attrProfileId ? { voiceprintProfileId: attrProfileId } : {}),
          ...(attrPersonId ? { personId: attrPersonId } : {}),
          ...(attrRelation ? { relationToOwner: attrRelation } : {}),
          ...(row.attr_is_owner !== undefined && row.attr_is_owner !== null ? { isOwner: Boolean(row.attr_is_owner) } : {}),
          ...(isEchoSuperseded ? { echoSuperseded: true } : {}),
        }
      : baseLocator
    return {
      eventId: row.event_id,
      id: row.event_id,
      sourceId: row.source_id,
      sourceVersion: Number(row.source_version),
      sourceSeq: row.source_seq === null ? null : Number(row.source_seq),
      eventType: row.event_type,
      role: resolvedRole,
      authority: resolvedAuthority,
      actor: ortho.actor,
      context: ortho.context,
      signalKind: ortho.signalKind,
      content: row.content,
      text: row.content,
      contentHash: row.content_hash,
      locator,
      speakerProfileId: attrProfileId,
      speakerPersonId: attrPersonId,
      speakerRelationToOwner: attrRelation,
      speakerIsOwner: attrIsOwner,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      excludeFromModel: Boolean(row.exclude_from_model) || isEchoSuperseded,
    }
  }

  /** L1 只增不改追加事件 + 同步写 FTS5 索引（幂等去重）。 */
  function appendEpisodicEvents({ source, events = [] }) {
    return withImmediateTx(() => {
      if (source) putSource(source)
      const at = iso()
      let inserted = 0
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO episodic_events(
          event_id, source_id, source_version, source_seq, event_type, role, authority,
          actor, context, signal_kind,
          content, content_hash, locator_json, occurred_at, recorded_at, exclude_from_model
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `)
      const ftsStmt = db.prepare(`
        INSERT INTO evidence_fts(event_id, source_id, role, authority, content) VALUES (?,?,?,?,?)
      `)
      for (const ev of events) {
        const auth = assertAuthority(ev.authority)
        const content = String(ev.content ?? ev.text ?? '')
        const hash = sha256Hex(content)
        const srcId = ev.sourceId ?? source.id
        const srcKind = source?.kind ?? (String(srcId).startsWith('recording:') ? 'recording' : String(srcId).startsWith('session:') ? 'session' : 'workbench_input')
        const ortho = normalizeOrthogonalMeta({
          authority: auth,
          sourceKind: srcKind,
          eventType: ev.eventType ?? 'message',
          actor: ev.actor,
          context: ev.context,
          signalKind: ev.signalKind,
        })
        const info = insertStmt.run(
          ev.eventId ?? ev.id,
          srcId,
          Number(ev.sourceVersion ?? ev.version ?? source?.version ?? 1),
          ev.sourceSeq ?? ev.locator?.fromSeq ?? null,
          ev.eventType ?? 'message',
          ev.role ?? null,
          auth,
          ortho.actor,
          ortho.context,
          ortho.signalKind,
          content,
          hash,
          JSON.stringify(ev.locator ?? {}),
          ev.occurredAt ?? at,
          at,
          ev.excludeFromModel ? 1 : 0,
        )
        if (info.changes > 0) {
          inserted += 1
          if (content.trim()) {
            ftsStmt.run(ev.eventId ?? ev.id, ev.sourceId ?? source.id, ev.role ?? '', auth, content)
          }
        }
      }
      if (inserted > 0) bumpRevision()
      return { inserted }
    })
  }

  function getEvent(eventId) {
    return mapEvent(db.prepare(`
      SELECT ${EVENT_ATTR_SELECT}
      FROM episodic_events e
      ${EVENT_ATTR_JOIN}
      WHERE e.event_id = ?
    `).get(eventId))
  }

  function listSourceEvents(sourceId, { version = 1, fromSeq = null, toSeq = null } = {}) {
    const where = ['e.source_id = ?', 'e.source_version = ?']
    const args = [sourceId, Number(version)]
    if (fromSeq !== null && fromSeq !== undefined) { where.push('e.source_seq >= ?'); args.push(Number(fromSeq)) }
    if (toSeq !== null && toSeq !== undefined) { where.push('e.source_seq <= ?'); args.push(Number(toSeq)) }
    return db.prepare(`
      SELECT ${EVENT_ATTR_SELECT}
      FROM episodic_events e
      ${EVENT_ATTR_JOIN}
      WHERE ${where.join(' AND ')}
      ORDER BY e.source_seq ASC, e.occurred_at ASC, e.event_id ASC
    `).all(...args).map(mapEvent)
  }

  /** FTS5 (trigram) 毫秒级全文检索 L1 原文，短词（<3字）或特殊标点自动回落 LIKE。 */
  function searchL1(query, limit = 20) {
    const cleaned = String(query ?? '').trim().replace(/["'*^()[\]{}]/g, ' ').trim()
    if (!cleaned) return []
    const safeLimit = Math.min(50, Math.max(1, limit))
    const terms = cleaned.split(/\s+/).filter((t) => t.length >= 1).slice(0, 8)
    if (!terms.length) return []
    const trigramTerms = terms.filter((t) => [...t].length >= 3)
    if (trigramTerms.length > 0) {
      const ftsQuery = trigramTerms.map((t) => `"${t}"`).join(' OR ')
      try {
        const rows = db.prepare(`
          SELECT ${EVENT_ATTR_SELECT}, bm25(evidence_fts) AS rank
          FROM evidence_fts f
          JOIN episodic_events e ON e.event_id = f.event_id
          ${EVENT_ATTR_JOIN}
          WHERE evidence_fts MATCH ?
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsQuery, safeLimit)
        if (rows.length > 0) return rows.map(mapEvent)
      } catch (err) {
        logger?.debug?.('dsh-assistant: FTS5 检索回落 LIKE', { error: err?.message ?? String(err) })
      }
    }
    // 短词（1-2 字，如人名“张三”）或 trigram 未命中时回落 LIKE 检索
    const likeClauses = terms.map(() => "e.content LIKE ? ESCAPE '\\'").join(' OR ')
    const likeArgs = terms.map((t) => `%${t.replace(/[%_\\]/g, '\\$&')}%`)
    return db.prepare(`
      SELECT ${EVENT_ATTR_SELECT}
      FROM episodic_events e
      ${EVENT_ATTR_JOIN}
      WHERE ${likeClauses}
      ORDER BY e.occurred_at DESC LIMIT ?
    `).all(...likeArgs, safeLimit).map(mapEvent)
  }

  /**
   * 确定性录音逐字稿检索（0 LLM，毫秒级）：仅在 kind='recording' 的 L1 事件里按 FTS5/LIKE 检索，
   * 自动附带录音标题、时间偏移及前后 contextWindow 段上下文。
   */
  function searchRecordingTranscripts(query, { limit = 20, contextWindow = 2 } = {}) {
    const cleaned = String(query ?? '').trim().replace(/["'*^()[\]{}]/g, ' ').trim()
    if (!cleaned) return []
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20))
    const ctxWin = Math.min(5, Math.max(0, Number(contextWindow) || 2))
    const terms = cleaned.split(/\s+/).filter((t) => t.length >= 1).slice(0, 12)
    if (!terms.length) return []

    let matchedRows = []
    const trigramTerms = terms.filter((t) => [...t].length >= 3)
    if (trigramTerms.length > 0) {
      const ftsQuery = trigramTerms.map((t) => `"${t}"`).join(' OR ')
      try {
        matchedRows = db.prepare(`
          SELECT ${EVENT_ATTR_SELECT}, s.title AS source_title, s.occurred_at AS source_occurred_at, s.metadata_json AS source_metadata_json, bm25(evidence_fts) AS rank
          FROM evidence_fts f
          JOIN episodic_events e ON e.event_id = f.event_id
          ${EVENT_ATTR_JOIN}
          JOIN sources s ON s.id = e.source_id
          WHERE s.kind = 'recording' AND e.source_version = s.version AND evidence_fts MATCH ?
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsQuery, safeLimit)
      } catch (err) {
        logger?.debug?.('dsh-assistant: 录音 FTS5 检索回落 LIKE', { error: err?.message ?? String(err) })
      }
    }
    if (!matchedRows.length) {
      const likeClauses = terms.map(() => "(e.content LIKE ? ESCAPE '\\' OR COALESCE(esa.role, e.role) LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\')").join(' OR ')
      const likeArgs = terms.flatMap((t) => {
        const pat = `%${t.replace(/[%_\\]/g, '\\$&')}%`
        return [pat, pat, pat]
      })
      matchedRows = db.prepare(`
        SELECT ${EVENT_ATTR_SELECT}, s.title AS source_title, s.occurred_at AS source_occurred_at, s.metadata_json AS source_metadata_json
        FROM episodic_events e
        ${EVENT_ATTR_JOIN}
        JOIN sources s ON s.id = e.source_id
        WHERE s.kind = 'recording' AND e.source_version = s.version AND (${likeClauses})
        ORDER BY e.occurred_at DESC
        LIMIT ?
      `).all(...likeArgs, safeLimit)
    } else if (matchedRows.length < safeLimit) {
      const seenIds = new Set(matchedRows.map((r) => r.event_id))
      const roleClauses = terms.map(() => "COALESCE(esa.role, e.role) LIKE ? ESCAPE '\\'").join(' OR ')
      const roleArgs = terms.map((t) => `%${t.replace(/[%_\\]/g, '\\$&')}%`)
      const roleRows = db.prepare(`
        SELECT ${EVENT_ATTR_SELECT}, s.title AS source_title, s.occurred_at AS source_occurred_at, s.metadata_json AS source_metadata_json
        FROM episodic_events e
        ${EVENT_ATTR_JOIN}
        JOIN sources s ON s.id = e.source_id
        WHERE s.kind = 'recording' AND e.source_version = s.version AND (${roleClauses})
        ORDER BY e.occurred_at DESC
        LIMIT ?
      `).all(...roleArgs, safeLimit)
      for (const row of roleRows) {
        if (matchedRows.length >= safeLimit) break
        if (!seenIds.has(row.event_id)) {
          seenIds.add(row.event_id)
          matchedRows.push(row)
        }
      }
    }

    return matchedRows.map((row) => {
      const ev = mapEvent(row)
      const srcMeta = parseJson(row.source_metadata_json, {}) ?? {}
      let context = []
      if (ctxWin > 0 && Number.isFinite(ev.sourceSeq)) {
        const neighbors = db.prepare(`
          SELECT ${EVENT_ATTR_SELECT}
          FROM episodic_events e
          ${EVENT_ATTR_JOIN}
          WHERE e.source_id = ? AND e.source_version = ? AND e.source_seq BETWEEN ? AND ?
          ORDER BY e.source_seq ASC
        `).all(ev.sourceId, ev.sourceVersion, Math.max(1, ev.sourceSeq - ctxWin), ev.sourceSeq + ctxWin)
        context = neighbors.map((n) => {
          const m = mapEvent(n)
          return {
            seq: m.sourceSeq,
            startMs: m.locator?.startMs ?? null,
            endMs: m.locator?.endMs ?? null,
            speaker: m.role,
            authority: m.authority,
            isOwner: m.speakerIsOwner,
            relationToOwner: m.speakerRelationToOwner || '',
            text: m.content,
            isHit: m.eventId === ev.eventId,
          }
        })
      }
      return {
        eventId: ev.eventId,
        sourceId: ev.sourceId,
        taskUuid: ev.locator?.taskUuid ?? ev.sourceId.replace(/^recording:/, ''),
        providerId: ev.locator?.providerId ?? srcMeta.providerId ?? 'dingtalk-dws',
        ingestMode: ev.locator?.ingestMode ?? srcMeta.ingestMode ?? 'sync_pull',
        provenance: Array.isArray(srcMeta.provenance) ? srcMeta.provenance : [],
        title: row.source_title || ev.sourceId,
        occurredAt: ev.occurredAt,
        startMs: ev.locator?.startMs ?? null,
        endMs: ev.locator?.endMs ?? null,
        speaker: ev.role,
        authority: ev.authority,
        personId: ev.speakerPersonId,
        relationToOwner: ev.speakerRelationToOwner || '',
        isOwner: ev.speakerIsOwner,
        text: ev.content,
        context,
      }
    })
  }

  /** 按时间顺序读取近期录音/实时流逐字稿片段（供「刚听到了什么」与实时转录面板查询；仅返回每个录音源最新生效版本，遵守 L1 叠层不重复展示）。 */
  function listRecentRecordingEvents({ limit = 30, since = null, sourceId = null, providerId = null } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 30))
    const where = ["s.kind = 'recording'", 'e.source_version = s.version']
    const args = []
    if (since) {
      where.push(`(
        e.occurred_at >= ?
        OR (
          e.recorded_at >= ?
          AND (
            json_extract(e.locator_json, '$.ingestMode') = 'realtime_stream'
            OR json_extract(s.metadata_json, '$.ingestMode') = 'realtime_stream'
            OR json_extract(s.metadata_json, '$.liveActive') = 1
          )
        )
      )`)
      args.push(String(since), String(since))
    }
    if (sourceId) { where.push('e.source_id = ?'); args.push(String(sourceId)) }
    const rows = db.prepare(`
      SELECT ${EVENT_ATTR_SELECT}, s.title AS source_title, s.metadata_json AS source_metadata_json
      FROM episodic_events e
      ${EVENT_ATTR_JOIN}
      JOIN sources s ON s.id = e.source_id
      WHERE ${where.join(' AND ')}
      ORDER BY
        CASE
          WHEN json_extract(e.locator_json, '$.ingestMode') = 'realtime_stream'
            THEN MAX(COALESCE(e.occurred_at, ''), COALESCE(e.recorded_at, ''))
          ELSE COALESCE(e.occurred_at, e.recorded_at, '')
        END DESC,
        e.recorded_at DESC,
        e.source_seq DESC
      LIMIT ?
    `).all(...args, providerId ? safeLimit * 3 : safeLimit)

    const mapped = []
    for (const row of rows) {
      const ev = mapEvent(row)
      if (ev.locator?.echoSuperseded) continue
      const srcMeta = parseJson(row.source_metadata_json, {}) ?? {}
      const resolvedProvider = ev.locator?.providerId ?? srcMeta.providerId ?? 'dingtalk-dws'
      if (providerId && resolvedProvider !== providerId) continue
      mapped.push({
        eventId: ev.eventId,
        sourceId: ev.sourceId,
        sourceVersion: ev.sourceVersion,
        taskUuid: ev.locator?.taskUuid ?? ev.sourceId.replace(/^recording:/, ''),
        providerId: resolvedProvider,
        ingestMode: ev.locator?.ingestMode ?? srcMeta.ingestMode ?? 'sync_pull',
        ingestTier: ev.locator?.ingestTier ?? srcMeta.ingestTier ?? null,
        asrEngine: ev.locator?.asrEngine ?? srcMeta.asrEngine ?? null,
        speakerTrackId: ev.locator?.speakerTrackId ?? null,
        captureMode: ev.locator?.captureMode ?? srcMeta.captureMode ?? null,
        mediaSource: ev.locator?.mediaSource ?? srcMeta.mediaSource ?? null,
        ...(ev.locator?.mediaLyricsFiltered ? { mediaLyricsFiltered: true } : {}),
        title: row.source_title || ev.sourceId,
        seq: ev.sourceSeq,
        startMs: ev.locator?.startMs ?? null,
        endMs: ev.locator?.endMs ?? null,
        speaker: ev.role,
        authority: ev.authority,
        voiceprintProfileId: ev.speakerProfileId,
        personId: ev.speakerPersonId,
        relationToOwner: ev.speakerRelationToOwner || '',
        isOwner: ev.speakerIsOwner,
        text: ev.content,
        ...(ev.locator?.rawText ? { rawText: ev.locator.rawText } : {}),
        ...(ev.locator?.refinedText ? { refinedText: ev.locator.refinedText } : {}),
        occurredAt: ev.occurredAt,
        recordedAt: ev.recordedAt,
        liveActive: Boolean(srcMeta.liveActive),
      })
      if (mapped.length >= safeLimit) break
    }
    return mapped.reverse()
  }

  // ------------------------------------------------------------ Episodes & Pending Spans

  function mapEpisode(row) {
    if (!row) return null
    return {
      episodeId: row.episode_id,
      sourceId: row.source_id,
      sourceVersion: Number(row.source_version),
      fromSeq: Number(row.from_seq),
      toSeq: Number(row.to_seq),
      episodeKind: row.episode_kind,
      status: row.status,
      title: row.title,
      summary: row.summary,
      contentHash: row.content_hash,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      metadata: parseJson(row.metadata_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /**
   * 纯区间差集计算（调用模型前先扣已落库区间，物理杜绝 range_conflict）。
   * 返回尚未被任何 Episode 覆盖的连续 [fromSeq, toSeq] 列表。
   */
  function planPendingSpans(sourceId, version = 1) {
    const source = getSource(sourceId)
    if (!source) return []
    const evs = listSourceEvents(sourceId, { version }).filter((e) => Number.isFinite(e.sourceSeq))
    if (!evs.length) return []
    const covered = db.prepare(`
      SELECT from_seq, to_seq FROM episodes
      WHERE source_id = ? AND source_version = ?
      ORDER BY from_seq ASC, to_seq ASC
    `).all(sourceId, Number(version))

    const isCovered = (seq) => covered.some((r) => seq >= Number(r.from_seq) && seq <= Number(r.to_seq))
    const uncovered = evs.filter((e) => !isCovered(e.sourceSeq))
    if (!uncovered.length) return []

    // 合并成最小覆盖段（遇已覆盖区间断开）
    const spans = []
    let cur = null
    for (const ev of uncovered) {
      if (!cur) {
        cur = { fromSeq: ev.sourceSeq, toSeq: ev.sourceSeq, events: [ev] }
        continue
      }
      // 若 cur.toSeq 与 ev.sourceSeq 之间夹着已覆盖区间，则另起一段
      const blockedBetween = covered.some((r) => Number(r.from_seq) > cur.toSeq && Number(r.to_seq) < ev.sourceSeq)
      if (blockedBetween) {
        spans.push(cur)
        cur = { fromSeq: ev.sourceSeq, toSeq: ev.sourceSeq, events: [ev] }
      } else {
        cur.toSeq = ev.sourceSeq
        cur.events.push(ev)
      }
    }
    if (cur) spans.push(cur)
    return spans
  }

  function createEpisode({
    sourceId,
    sourceVersion = 1,
    fromSeq,
    toSeq,
    episodeKind,
    status = 'settled',
    title = null,
    summary = null,
    eventIds = [],
    startedAt = null,
    endedAt = null,
    metadata = {},
    enqueueDigest = false,
  }) {
    return withImmediateTx(() => {
      const existing = db.prepare(`
        SELECT * FROM episodes WHERE source_id = ? AND source_version = ? AND from_seq = ? AND to_seq = ?
      `).get(sourceId, Number(sourceVersion), Number(fromSeq), Number(toSeq))
      if (existing) return { episode: mapEpisode(existing), created: false }

      const at = iso()
      const episodeId = `ep:${sha256Hex(sourceId, sourceVersion, fromSeq, toSeq).slice(0, 16)}`
      const contentHash = sha256Hex(sourceId, sourceVersion, fromSeq, toSeq, ...eventIds).slice(0, 24)
      db.prepare(`
        INSERT INTO episodes(
          episode_id, source_id, source_version, from_seq, to_seq, episode_kind, status,
          title, summary, content_hash, started_at, ended_at, metadata_json, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        episodeId, sourceId, Number(sourceVersion), Number(fromSeq), Number(toSeq),
        episodeKind, status, title, summary, contentHash, startedAt, endedAt,
        JSON.stringify(metadata), at, at,
      )
      const linkStmt = db.prepare('INSERT OR IGNORE INTO episode_events(episode_id, event_id, position) VALUES (?,?,?)')
      eventIds.forEach((eid, idx) => linkStmt.run(episodeId, eid, idx))

      let task = null
      if (enqueueDigest) {
        task = enqueueTaskInner({
          type: 'episode_digest',
          sourceId,
          episodeId,
          payload: { sourceId, episodeId, episodeKind },
        })
      }
      bumpRevision()
      return { episode: getEpisode(episodeId), created: true, task }
    })
  }

  function getEpisode(episodeId) {
    return mapEpisode(db.prepare('SELECT * FROM episodes WHERE episode_id = ?').get(episodeId))
  }

  function listEpisodes({ sourceId = null, status = null, limit = 100 } = {}) {
    const where = []
    const args = []
    if (sourceId) { where.push('source_id = ?'); args.push(sourceId) }
    if (status) { where.push('status = ?'); args.push(status) }
    const sql = `SELECT * FROM episodes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(ended_at, created_at) DESC LIMIT ?`
    return db.prepare(sql).all(...args, limit).map(mapEpisode)
  }

  function getEpisodeEvents(episodeId) {
    return db.prepare(`
      SELECT ${EVENT_ATTR_SELECT}
      FROM episode_events ee
      JOIN episodic_events e ON e.event_id = ee.event_id
      ${EVENT_ATTR_JOIN}
      WHERE ee.episode_id = ?
      ORDER BY ee.position ASC
    `).all(episodeId).map(mapEvent)
  }

  // ------------------------------------------------------------ 声纹档案、待确认聚类与 L1 发言人署名叠层

  function mapVoiceprintProfile(row) {
    if (!row) return null
    return {
      profileId: row.profile_id,
      isOwner: Boolean(row.is_owner),
      personId: row.person_id ?? null,
      displayName: row.display_name,
      relationToOwner: row.relation_to_owner || '',
      status: row.status,
      embeddingEngine: row.embedding_engine || 'unknown',
      centroid: parseJson(row.centroid_json, []),
      sampleCount: Number(row.sample_count ?? 1),
      sampleAudioPath: row.sample_audio_path ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function mapVoiceprintPending(row) {
    if (!row) return null
    return {
      pendingId: row.pending_id,
      clusterKey: row.cluster_key,
      sampleAudioPath: row.sample_audio_path ?? null,
      sampleText: row.sample_text || '',
      sourceId: row.source_id ?? null,
      eventIds: parseJson(row.event_ids_json, []),
      embeddingEngine: row.embedding_engine || 'unknown',
      embedding: parseJson(row.embedding_json, []),
      sampleCount: Number(row.sample_count ?? 1),
      sampleQuality: Number(row.sample_quality ?? 0),
      candidateProfileId: row.candidate_profile_id ?? null,
      candidateScore: row.candidate_score === null || row.candidate_score === undefined ? null : Number(row.candidate_score),
      durationMs: Number(row.duration_ms ?? 0),
      status: row.status,
      resolvedProfileId: row.resolved_profile_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at ?? null,
    }
  }

  function listVoiceprintProfiles({ status = null } = {}) {
    if (status) {
      return db.prepare('SELECT * FROM voiceprint_profiles WHERE status = ? ORDER BY is_owner DESC, updated_at DESC').all(String(status)).map(mapVoiceprintProfile)
    }
    return db.prepare('SELECT * FROM voiceprint_profiles ORDER BY is_owner DESC, status ASC, updated_at DESC').all().map(mapVoiceprintProfile)
  }

  function getVoiceprintProfile(profileId) {
    return mapVoiceprintProfile(db.prepare('SELECT * FROM voiceprint_profiles WHERE profile_id = ?').get(String(profileId ?? '')))
  }

  function upsertVoiceprintProfile(input = {}) {
    const at = iso()
    const profileId = String(input.profileId || `vp_${randomUUID().replace(/-/g, '').slice(0, 12)}`)
    const existing = getVoiceprintProfile(profileId)
    const isOwner = input.isOwner !== undefined ? (input.isOwner ? 1 : 0) : (existing?.isOwner ? 1 : 0)
    const personId = input.personId !== undefined ? (input.personId || null) : (existing?.personId ?? null)
    const displayName = String(input.displayName ?? existing?.displayName ?? (isOwner ? '我' : '未命名说话人')).trim()
    const relationToOwner = String(input.relationToOwner ?? existing?.relationToOwner ?? '').trim()
    const status = input.status === 'ignored' ? 'ignored' : (existing?.status === 'ignored' && input.status === undefined ? 'ignored' : 'active')
    const embeddingEngine = String(input.embeddingEngine ?? existing?.embeddingEngine ?? 'unknown')
    const centroid = Array.isArray(input.centroid) ? input.centroid : (existing?.centroid ?? [])
    const sampleCount = Math.max(1, Number(input.sampleCount ?? existing?.sampleCount ?? 1))
    const sampleAudioPath = input.sampleAudioPath !== undefined ? (input.sampleAudioPath || null) : (existing?.sampleAudioPath ?? null)
    withImmediateTx(() => {
      db.prepare(`
        INSERT INTO voiceprint_profiles(
          profile_id, is_owner, person_id, display_name, relation_to_owner, status,
          embedding_engine, centroid_json, sample_count, sample_audio_path, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(profile_id) DO UPDATE SET
          is_owner=excluded.is_owner,
          person_id=excluded.person_id,
          display_name=excluded.display_name,
          relation_to_owner=excluded.relation_to_owner,
          status=excluded.status,
          embedding_engine=excluded.embedding_engine,
          centroid_json=excluded.centroid_json,
          sample_count=excluded.sample_count,
          sample_audio_path=COALESCE(excluded.sample_audio_path, voiceprint_profiles.sample_audio_path),
          updated_at=excluded.updated_at
      `).run(
        profileId, isOwner, personId, displayName, relationToOwner, status,
        embeddingEngine, JSON.stringify(centroid), sampleCount, sampleAudioPath,
        existing?.createdAt ?? at, at,
      )
      bumpRevision()
    })
    return getVoiceprintProfile(profileId)
  }

  function deleteVoiceprintProfile(profileId) {
    const id = String(profileId ?? '').trim()
    if (!id) return false
    let deleted = false
    withImmediateTx(() => {
      const res = db.prepare('DELETE FROM voiceprint_profiles WHERE profile_id = ?').run(id)
      deleted = res.changes > 0
      if (deleted) bumpRevision()
    })
    return deleted
  }

  function countPendingVoiceprints({ status = 'pending', embeddingEngine = null } = {}) {
    const where = []
    const args = []
    if (status && status !== 'all') {
      where.push('status = ?')
      args.push(String(status))
    }
    if (embeddingEngine) {
      where.push('embedding_engine = ?')
      args.push(String(embeddingEngine))
    }
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM voiceprint_pending ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...args)
    return Number(row?.cnt ?? 0)
  }

  /**
   * 批量归档/清理历史碎片化待确认声纹聚类（Phase 3 存量清洗，绝不触碰已确认声纹档案与 L1 事件）。
   */
  function dismissFragmentedPendingVoiceprints({
    excludeEngine = '3dspeaker-eres2netv2-zh-192',
    legacyEnginesOnly = true,
    maxSampleCount = null,
    maxDurationMs = null,
    dryRun = false,
  } = {}) {
    const where = ["status = 'pending'"]
    const args = []
    if (legacyEnginesOnly && excludeEngine) {
      where.push('embedding_engine != ?')
      args.push(String(excludeEngine))
    }
    if (Number.isFinite(Number(maxSampleCount)) && Number(maxSampleCount) > 0) {
      where.push('sample_count <= ?')
      args.push(Math.trunc(Number(maxSampleCount)))
    }
    if (Number.isFinite(Number(maxDurationMs)) && Number(maxDurationMs) > 0) {
      where.push('duration_ms <= ?')
      args.push(Math.trunc(Number(maxDurationMs)))
    }
    const whereSql = where.join(' AND ')
    const rows = db.prepare(`SELECT pending_id, embedding_engine, sample_audio_path FROM voiceprint_pending WHERE ${whereSql}`).all(...args)
    const byEngine = {}
    for (const r of rows) {
      const eng = String(r.embedding_engine || 'unknown')
      byEngine[eng] = (byEngine[eng] || 0) + 1
    }
    if (dryRun || !rows.length) {
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        matched: rows.length,
        dismissed: 0,
        byEngine,
        samplePaths: rows.map((r) => r.sample_audio_path).filter(Boolean),
      }
    }
    const at = iso()
    let dismissed = 0
    withImmediateTx(() => {
      const res = db.prepare(`UPDATE voiceprint_pending SET status = 'ignored', resolved_at = ?, updated_at = ? WHERE ${whereSql}`).run(at, at, ...args)
      dismissed = Number(res.changes ?? 0)
      if (dismissed > 0) bumpRevision()
    })
    return {
      ok: true,
      dryRun: false,
      matched: rows.length,
      dismissed,
      byEngine,
      samplePaths: rows.map((r) => r.sample_audio_path).filter(Boolean),
    }
  }

  function listPendingVoiceprints({ status = 'pending', limit = 50 } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50))
    if (status && status !== 'all') {
      return db.prepare('SELECT * FROM voiceprint_pending WHERE status = ? ORDER BY updated_at DESC LIMIT ?')
        .all(String(status), safeLimit)
        .map(mapVoiceprintPending)
    }
    return db.prepare('SELECT * FROM voiceprint_pending ORDER BY status ASC, updated_at DESC LIMIT ?')
      .all(safeLimit)
      .map(mapVoiceprintPending)
  }

  function getPendingVoiceprint(pendingId) {
    return mapVoiceprintPending(db.prepare('SELECT * FROM voiceprint_pending WHERE pending_id = ?').get(String(pendingId ?? '')))
  }

  function upsertPendingVoiceprint(input = {}) {
    const at = iso()
    const pendingId = String(input.pendingId || `vpp_${randomUUID().replace(/-/g, '').slice(0, 12)}`)
    const existing = getPendingVoiceprint(pendingId)
    const clusterKey = String(input.clusterKey ?? existing?.clusterKey ?? pendingId)
    const sampleAudioPath = input.sampleAudioPath !== undefined ? (input.sampleAudioPath || null) : (existing?.sampleAudioPath ?? null)
    const sampleText = String(input.sampleText ?? existing?.sampleText ?? '').trim().slice(0, 400)
    const sourceId = input.sourceId !== undefined ? (input.sourceId || null) : (existing?.sourceId ?? null)
    const eventIds = [...new Set([...(existing?.eventIds ?? []), ...(Array.isArray(input.eventIds) ? input.eventIds : [])].filter(Boolean))].slice(-500)
    const embeddingEngine = String(input.embeddingEngine ?? existing?.embeddingEngine ?? 'unknown')
    const embedding = Array.isArray(input.embedding) ? input.embedding : (existing?.embedding ?? [])
    const sampleCount = Math.max(1, Number(input.sampleCount ?? existing?.sampleCount ?? 1))
    const sampleQuality = Number.isFinite(Number(input.sampleQuality)) ? Number(input.sampleQuality) : Number(existing?.sampleQuality ?? 0)
    const candidateProfileId = input.candidateProfileId !== undefined ? (input.candidateProfileId || null) : (existing?.candidateProfileId ?? null)
    const candidateScore = input.candidateScore !== undefined
      ? (input.candidateScore === null ? null : Number(input.candidateScore))
      : (existing?.candidateScore ?? null)
    const durationMs = Math.max(0, Number(input.durationMs ?? existing?.durationMs ?? 0))
    const status = ['pending', 'confirmed', 'ignored'].includes(input.status) ? input.status : (existing?.status ?? 'pending')
    const resolvedProfileId = input.resolvedProfileId !== undefined ? (input.resolvedProfileId || null) : (existing?.resolvedProfileId ?? null)
    const resolvedAt = status === 'pending' ? null : (input.resolvedAt ?? existing?.resolvedAt ?? at)
    withImmediateTx(() => {
      db.prepare(`
        INSERT INTO voiceprint_pending(
          pending_id, cluster_key, sample_audio_path, sample_text, source_id, event_ids_json,
          embedding_engine, embedding_json, sample_count, sample_quality,
          candidate_profile_id, candidate_score, duration_ms, status, resolved_profile_id,
          created_at, updated_at, resolved_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(pending_id) DO UPDATE SET
          cluster_key=excluded.cluster_key,
          sample_audio_path=excluded.sample_audio_path,
          sample_text=excluded.sample_text,
          source_id=COALESCE(excluded.source_id, voiceprint_pending.source_id),
          event_ids_json=excluded.event_ids_json,
          embedding_engine=excluded.embedding_engine,
          embedding_json=excluded.embedding_json,
          sample_count=excluded.sample_count,
          sample_quality=excluded.sample_quality,
          candidate_profile_id=excluded.candidate_profile_id,
          candidate_score=excluded.candidate_score,
          duration_ms=excluded.duration_ms,
          status=excluded.status,
          resolved_profile_id=excluded.resolved_profile_id,
          updated_at=excluded.updated_at,
          resolved_at=excluded.resolved_at
      `).run(
        pendingId, clusterKey, sampleAudioPath, sampleText, sourceId, JSON.stringify(eventIds),
        embeddingEngine, JSON.stringify(embedding), sampleCount, sampleQuality,
        candidateProfileId, candidateScore, durationMs, status, resolvedProfileId,
        existing?.createdAt ?? at, at, resolvedAt,
      )
      bumpRevision()
    })
    return getPendingVoiceprint(pendingId)
  }

  /**
   * L1 只增不改安全回填发言人署名与权威等级（写入 event_speaker_attributions 叠层表，绝不 UPDATE episodic_events）。
   */
  function applySpeakerAttribution(eventIds, {
    role,
    authority,
    profileId = null,
    personId = null,
    relationToOwner = '',
    isOwner = false,
    attributedBy = 'voiceprint_confirm',
  } = {}) {
    const ids = [...new Set((Array.isArray(eventIds) ? eventIds : [eventIds]).map((x) => String(x ?? '').trim()).filter(Boolean))]
    if (!ids.length) return { updated: 0 }
    const auth = assertAuthority(authority || (isOwner ? 'user_direct' : 'meeting_participant'))
    const cleanRole = String(role || (isOwner ? '我' : '发言人')).trim()
    const cleanRel = String(relationToOwner || '').trim()
    const at = iso()
    let updated = 0
    withImmediateTx(() => {
      const existsStmt = db.prepare('SELECT 1 FROM episodic_events WHERE event_id = ?')
      const upsertStmt = db.prepare(`
        INSERT INTO event_speaker_attributions(
          event_id, role, authority, profile_id, person_id, relation_to_owner, is_owner, attributed_by, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(event_id) DO UPDATE SET
          role=excluded.role,
          authority=excluded.authority,
          profile_id=excluded.profile_id,
          person_id=excluded.person_id,
          relation_to_owner=excluded.relation_to_owner,
          is_owner=excluded.is_owner,
          attributed_by=excluded.attributed_by,
          updated_at=excluded.updated_at
      `)
      for (const id of ids) {
        if (!existsStmt.get(id)) continue
        upsertStmt.run(id, cleanRole, auth, profileId || null, personId || null, cleanRel, isOwner ? 1 : 0, String(attributedBy || 'voiceprint_confirm'), at)
        updated += 1
      }
      if (updated > 0) bumpRevision()
    })
    return { updated }
  }

  /**
   * 严守 L1 append-only 不可变约束：通过 event_speaker_attributions 叠层标记被更清晰数字系统音频替代的外放回声，
   * 使 L2 消化与实时字幕自动跳过该重复回声（绝不 UPDATE/DELETE episodic_events）。
   */
  function markEventsSupersededBySystemAudio(eventIds) {
    const ids = [...new Set((Array.isArray(eventIds) ? eventIds : [eventIds]).map((x) => String(x ?? '').trim()).filter(Boolean))]
    if (!ids.length) return { updated: 0 }
    const at = iso()
    let updated = 0
    withImmediateTx(() => {
      const fetchStmt = db.prepare('SELECT role, authority FROM episodic_events WHERE event_id = ?')
      const upsertStmt = db.prepare(`
        INSERT INTO event_speaker_attributions(
          event_id, role, authority, profile_id, person_id, relation_to_owner, is_owner, attributed_by, updated_at
        ) VALUES (?,?,?,NULL,NULL,'',0,'system_echo_superseded',?)
        ON CONFLICT(event_id) DO UPDATE SET
          attributed_by='system_echo_superseded',
          updated_at=excluded.updated_at
      `)
      for (const id of ids) {
        const row = fetchStmt.get(id)
        if (!row) continue
        upsertStmt.run(id, String(row.role || '发言人'), String(row.authority || 'meeting_participant'), at)
        updated += 1
      }
      if (updated > 0) bumpRevision()
    })
    return { updated }
  }

  function updateEpisodeDigestResult(episodeId, { status, title, summary, metadata }) {
    const existing = getEpisode(episodeId)
    if (!existing) return null
    const at = iso()
    db.prepare(`
      UPDATE episodes SET status = ?, title = COALESCE(?, title), summary = COALESCE(?, summary),
        metadata_json = ?, updated_at = ?
      WHERE episode_id = ?
    `).run(
      status ?? existing.status,
      title ?? null,
      summary ?? null,
      JSON.stringify({ ...(existing.metadata ?? {}), ...(metadata ?? {}) }),
      at,
      episodeId,
    )
    return getEpisode(episodeId)
  }

  // ------------------------------------------------------------ 持久化任务队列（mem_tasks）

  function enqueueTaskInner({ type, sourceId = null, episodeId = null, payload = {} }) {
    if (episodeId) {
      const dup = db.prepare(`SELECT * FROM mem_tasks WHERE type = ? AND episode_id = ? AND status IN ('queued','claimed','done')`).get(type, episodeId)
      if (dup) return dup
    } else if (sourceId) {
      const dup = db.prepare(`SELECT * FROM mem_tasks WHERE type = ? AND source_id = ? AND status IN ('queued','claimed')`).get(type, sourceId)
      if (dup) return dup
    }
    const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM mem_tasks').get().s)
    const taskId = `tsk:${randomUUID().slice(0, 16)}`
    const at = iso()
    db.prepare(`
      INSERT INTO mem_tasks(task_id, type, source_id, episode_id, payload_json, status, seq, created_at)
      VALUES (?,?,?,?,?,'queued',?,?)
    `).run(taskId, type, sourceId, episodeId, JSON.stringify(payload), maxSeq + 1, at)
    return db.prepare('SELECT * FROM mem_tasks WHERE task_id = ?').get(taskId)
  }

  function enqueueTask(input) {
    return withImmediateTx(() => enqueueTaskInner(input))
  }

  function claimNextTask(workerId, { types = null } = {}) {
    return withImmediateTx(() => {
      const at = iso()
      const typeList = Array.isArray(types) && types.length ? types.map(String) : null
      const row = typeList
        ? db.prepare(`
            SELECT * FROM mem_tasks
            WHERE status = 'queued' AND permanent = 0
              AND type IN (${typeList.map(() => '?').join(',')})
              AND (next_retry_at IS NULL OR next_retry_at <= ?)
            ORDER BY seq ASC
            LIMIT 1
          `).get(...typeList, at)
        : db.prepare(`
            SELECT * FROM mem_tasks
            WHERE status = 'queued' AND permanent = 0 AND (next_retry_at IS NULL OR next_retry_at <= ?)
            ORDER BY seq ASC
            LIMIT 1
          `).get(at)
      if (!row) return null
      db.prepare(`
        UPDATE mem_tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, attempts = attempts + 1
        WHERE task_id = ?
      `).run(workerId, at, row.task_id)
      const updated = db.prepare('SELECT * FROM mem_tasks WHERE task_id = ?').get(row.task_id)
      return { ...updated, payload: parseJson(updated.payload_json, {}) }
    })
  }

  function completeTask(taskId) {
    db.prepare(`UPDATE mem_tasks SET status = 'done', completed_at = ?, error_code = NULL, error_message = NULL WHERE task_id = ?`)
      .run(iso(), taskId)
  }

  function failTask(taskId, { code, message, permanent = false, maxAttempts = 3, backoffMs = 30_000 } = {}) {
    return withImmediateTx(() => {
      const row = db.prepare('SELECT attempts FROM mem_tasks WHERE task_id = ?').get(taskId)
      const attempts = Number(row?.attempts ?? 1)
      const isPermanent = Boolean(permanent) || attempts >= maxAttempts
      const nextRetry = isPermanent ? null : new Date(now() + backoffMs * attempts).toISOString()
      db.prepare(`
        UPDATE mem_tasks
        SET status = ?, permanent = ?, error_code = ?, error_message = ?, next_retry_at = ?, completed_at = ?
        WHERE task_id = ?
      `).run(
        isPermanent ? 'failed' : 'queued',
        isPermanent ? 1 : 0,
        String(code ?? 'task_failed'),
        String(message ?? '').slice(0, 500),
        nextRetry,
        isPermanent ? iso() : null,
        taskId,
      )
      return { permanent: isPermanent, attempts, nextRetry }
    })
  }

  /** 崩溃恢复（事务一致性不变量）：退回僵尸 claimed 任务并回滚未完成 running 批次。 */
  function recoverCrashedTasks() {
    return withImmediateTx(() => {
      const at = iso()
      const tasks = db.prepare(`
        UPDATE mem_tasks SET status = 'queued', claimed_by = NULL, claimed_at = NULL
        WHERE status = 'claimed'
      `).run().changes
      const batches = db.prepare(`
        UPDATE mem_batches SET status = 'rolled_back', completed_at = ?
        WHERE status = 'running'
      `).run(at).changes
      return { requeuedTasks: tasks, rolledBackBatches: batches }
    })
  }

  function taskQueueStats({ types = null } = {}) {
    const typeList = Array.isArray(types) && types.length ? types.map(String) : null
    const rows = typeList
      ? db.prepare(`SELECT type, status, permanent, COUNT(*) AS n FROM mem_tasks WHERE type IN (${typeList.map(() => '?').join(',')}) GROUP BY type, status, permanent`).all(...typeList)
      : db.prepare(`SELECT type, status, permanent, COUNT(*) AS n FROM mem_tasks GROUP BY type, status, permanent`).all()
    const stats = { queued: 0, claimed: 0, done: 0, failed: 0, permanentBlocked: 0, byType: {} }
    for (const r of rows) {
      const n = Number(r.n)
      stats[r.status] = (stats[r.status] ?? 0) + n
      if (r.permanent) stats.permanentBlocked += n
      const t = r.type || 'unknown'
      if (!stats.byType[t]) stats.byType[t] = { queued: 0, claimed: 0, done: 0, failed: 0, permanentBlocked: 0 }
      stats.byType[t][r.status] = (stats.byType[t][r.status] ?? 0) + n
      if (r.permanent) stats.byType[t].permanentBlocked += n
    }
    return stats
  }

  /**
   * 无损恢复因远程代理 0-token 短路或熔断误触发而失败/挂起的 episode_digest 积压任务：
   *  - 绝不删除任何 L1 事件、Episode 或已有 L2 记忆，只重置目标任务状态回到 queued；
   *  - onlyZeroTokenShortCircuit=true 时仅精准回收「0-token 短路 / 熔断暂停」关联任务，不乱动真实业务永久错误；
   *  - onlyZeroTokenShortCircuit=false 时按 errorCodes 回收所有可重试失败任务并解除退避延迟。
   */
  function requeueRecoverableDigestTasks({
    errorCodes = [
      'plan_validation_failed',
      'bridge_stateless_unsupported',
      'empty_model_output',
      'analysis_session_unavailable',
      'external_hook_blocked',
      'analysis_context_truncated',
      'circuit_breaker_open',
      'llm_failed',
      'llm_timeout',
    ],
    onlyZeroTokenShortCircuit = false,
    includeDeferredQueued = true,
  } = {}) {
    const allowedCodes = [...new Set((Array.isArray(errorCodes) ? errorCodes : []).map(String).filter(Boolean))]
    if (!allowedCodes.length) {
      return { requeuedFailed: 0, unpausedQueued: 0, totalRecovered: 0, taskIds: [] }
    }
    const placeholders = allowedCodes.map(() => '?').join(',')

    return withImmediateTx(() => {
      const failedCandidates = db.prepare(`
        SELECT task_id, episode_id, error_code, error_message
        FROM mem_tasks
        WHERE type = 'episode_digest'
          AND status = 'failed'
          AND error_code IN (${placeholders})
        ORDER BY seq ASC
      `).all(...allowedCodes)

      const hasZeroTokenShortCircuitLedger = db.prepare(`
        SELECT 1 AS hit
        FROM llm_usage_ledger
        WHERE episode_id = ?
          AND (
            (total_tokens = 0 AND provider LIKE '%-bridge')
            OR error_code IN (
              'bridge_stateless_unsupported',
              'empty_model_output',
              'analysis_session_unavailable',
              'external_hook_blocked',
              'analysis_context_truncated'
            )
          )
        LIMIT 1
      `)

      const failedToRequeue = []
      for (const row of failedCandidates) {
        if (!onlyZeroTokenShortCircuit) {
          failedToRequeue.push(row)
          continue
        }
        const msg = String(row.error_message ?? '')
        const code = String(row.error_code ?? '')
        const channelFailure = code === 'bridge_stateless_unsupported'
          || code === 'empty_model_output'
          || code === 'analysis_session_unavailable'
          || code === 'external_hook_blocked'
          || code === 'analysis_context_truncated'
          || code === 'circuit_breaker_open'
        const jsonShortCircuit = code === 'plan_validation_failed'
          && /不是合法 JSON|模型输出为空|无状态短路|占位提示/u.test(msg)
          && row.episode_id
          && Boolean(hasZeroTokenShortCircuitLedger.get(row.episode_id))
        if (channelFailure || jsonShortCircuit) {
          failedToRequeue.push(row)
        }
      }

      const deferredQueued = includeDeferredQueued
        ? db.prepare(`
            SELECT task_id, episode_id, error_code
            FROM mem_tasks
            WHERE type = 'episode_digest'
              AND status = 'queued'
              AND (
                error_code IN (${placeholders})
                OR next_retry_at IS NOT NULL
              )
            ORDER BY seq ASC
          `).all(...allowedCodes)
        : []

      const resetStmt = db.prepare(`
        UPDATE mem_tasks
        SET status = 'queued',
            permanent = 0,
            attempts = 0,
            claimed_by = NULL,
            claimed_at = NULL,
            completed_at = NULL,
            next_retry_at = NULL,
            error_code = NULL,
            error_message = NULL
        WHERE task_id = ?
      `)

      const taskIds = []
      for (const row of failedToRequeue) {
        resetStmt.run(row.task_id)
        taskIds.push(row.task_id)
      }
      for (const row of deferredQueued) {
        resetStmt.run(row.task_id)
        taskIds.push(row.task_id)
      }
      if (taskIds.length) bumpRevision()
      return {
        requeuedFailed: failedToRequeue.length,
        unpausedQueued: deferredQueued.length,
        totalRecovered: taskIds.length,
        taskIds,
      }
    })
  }

  // ------------------------------------------------------------ L2 读取与唯一归属解析

  function mapDomain(row) {
    if (!row) return null
    return {
      domainId: row.domain_id, id: row.domain_id, name: row.name, definition: row.definition,
      aliases: parseJson(row.aliases_json, []), status: row.status,
      userOverrides: parseJson(row.user_overrides_json, {}),
      version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  function mapMatter(row) {
    if (!row) return null
    return {
      matterId: row.matter_id, id: row.matter_id, domainId: row.domain_id,
      identityAttrs: parseJson(row.identity_attrs_json, {}), identityKey: row.identity_key,
      title: row.title, summary: row.summary, lifecycleStatus: row.lifecycle_status,
      snoozeUntil: row.snooze_until, userOverrides: parseJson(row.user_overrides_json, {}),
      synthesisDirty: Boolean(row.synthesis_dirty), presentationDirty: Boolean(row.presentation_dirty),
      version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  function mapPerson(row) {
    if (!row) return null
    return {
      personId: row.person_id, id: row.person_id, sourceScope: row.source_scope,
      label: row.label, aliases: parseJson(row.aliases_json, []), status: row.status,
      userOverrides: parseJson(row.user_overrides_json, {}),
      version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  function mapClaim(row) {
    if (!row) return null
    return {
      claimId: row.claim_id, id: row.claim_id, subjectKind: row.subject_kind, subjectId: row.subject_id,
      domainId: row.domain_id, attribute: row.attribute, claimKind: row.claim_kind,
      valueJson: row.value_json, value: parseJson(row.value_json, row.value_json),
      condition: parseJson(row.condition_json, null), conditionText: row.condition_text,
      scopeLevel: row.scope_level, status: row.status, supersedes: row.supersedes,
      derivedFrom: parseJson(row.derived_from_json, []),
      observedAt: row.observed_at, validFrom: row.valid_from, validTo: row.valid_to,
      version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  function mapRelation(row) {
    if (!row) return null
    return {
      relationId: row.relation_id, id: row.relation_id,
      fromKind: row.from_kind, fromId: row.from_id, toKind: row.to_kind, toId: row.to_id,
      relationKind: row.relation_kind, condition: parseJson(row.condition_json, null),
      conditionText: row.condition_text, outcome: row.outcome,
      supportIds: parseJson(row.support_ids_json, []), counterIds: parseJson(row.counter_ids_json, []),
      status: row.status, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  /**
   * owner_kind → 所属 subject 解析的**唯一实现**（L2 证据归属不变量）。
   * 未知 owner_kind 显式报错，绝不静默返回 null。
   */
  function evidenceOwnerSubject(ownerKind, ownerId) {
    const kind = assertOwnerKind(ownerKind)
    if (kind === 'domain') {
      const r = db.prepare('SELECT domain_id FROM mem_domains WHERE domain_id = ?').get(ownerId)
      return r ? { subjectKind: 'domain', subjectId: r.domain_id } : null
    }
    if (kind === 'matter') {
      const r = db.prepare('SELECT matter_id FROM mem_matters WHERE matter_id = ?').get(ownerId)
      return r ? { subjectKind: 'matter', subjectId: r.matter_id } : null
    }
    if (kind === 'person') {
      const r = db.prepare('SELECT person_id FROM mem_people WHERE person_id = ?').get(ownerId)
      return r ? { subjectKind: 'person', subjectId: r.person_id } : null
    }
    if (kind === 'claim') {
      const r = db.prepare('SELECT subject_kind, subject_id FROM mem_claims WHERE claim_id = ?').get(ownerId)
      return r ? { subjectKind: r.subject_kind, subjectId: r.subject_id } : null
    }
    if (kind === 'relation') {
      const r = db.prepare('SELECT from_kind, from_id FROM mem_relations WHERE relation_id = ?').get(ownerId)
      return r ? { subjectKind: r.from_kind, subjectId: r.from_id } : null
    }
    throw new MemoryRuleError('invalid_owner_kind', `无法解析证据归属: ${ownerKind}`)
  }

  function listDomains() { return db.prepare('SELECT * FROM mem_domains ORDER BY domain_id ASC').all().map(mapDomain) }
  function getDomain(id) { return mapDomain(db.prepare('SELECT * FROM mem_domains WHERE domain_id = ?').get(id)) }
  function listMatters({ activeOnly = false } = {}) {
    const sql = activeOnly
      ? `SELECT * FROM mem_matters WHERE lifecycle_status IN ('active','waiting','snoozed') ORDER BY matter_id ASC`
      : `SELECT * FROM mem_matters ORDER BY updated_at DESC, matter_id ASC`
    return db.prepare(sql).all().map(mapMatter)
  }
  function getMatter(id) { return mapMatter(db.prepare('SELECT * FROM mem_matters WHERE matter_id = ?').get(id)) }
  function listPeople() { return db.prepare('SELECT * FROM mem_people ORDER BY person_id ASC').all().map(mapPerson) }
  function getPerson(id) { return mapPerson(db.prepare('SELECT * FROM mem_people WHERE person_id = ?').get(id)) }
  function listClaims({ subjectKind, subjectId, status, claimKind } = {}) {
    const where = []
    const args = []
    if (subjectKind) { where.push('subject_kind = ?'); args.push(subjectKind) }
    if (subjectId) { where.push('subject_id = ?'); args.push(subjectId) }
    if (status) { where.push('status = ?'); args.push(status) }
    if (claimKind) { where.push('claim_kind = ?'); args.push(claimKind) }
    return db.prepare(`SELECT * FROM mem_claims ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY claim_id ASC`)
      .all(...args).map(mapClaim)
  }
  function getClaim(id) { return mapClaim(db.prepare('SELECT * FROM mem_claims WHERE claim_id = ?').get(id)) }
  function listRelations({ relationKind } = {}) {
    if (relationKind) {
      return db.prepare('SELECT * FROM mem_relations WHERE relation_kind = ? ORDER BY relation_id ASC').all(relationKind).map(mapRelation)
    }
    return db.prepare('SELECT * FROM mem_relations ORDER BY relation_id ASC').all().map(mapRelation)
  }

  function evidenceForOwner(ownerKind, ownerId) {
    assertOwnerKind(ownerKind)
    return db.prepare(`
      SELECT v.*, e.source_id, e.authority, e.role, e.occurred_at, e.source_seq
      FROM mem_evidence v
      JOIN episodic_events e ON e.event_id = v.event_id
      WHERE v.owner_kind = ? AND v.owner_id = ?
      ORDER BY v.created_at ASC
    `).all(ownerKind, ownerId).map((r) => ({
      ownerKind: r.owner_kind, ownerId: r.owner_id, eventId: r.event_id,
      quote: r.quote, spanStart: Number(r.span_start), spanEnd: Number(r.span_end),
      polarity: r.polarity, sourceId: r.source_id, authority: r.authority,
      role: r.role, occurredAt: r.occurred_at, sourceSeq: r.source_seq,
    }))
  }

  function claimsForSlot(subjectKind, subjectId, domainId, attribute) {
    const rows = db.prepare(`
      SELECT * FROM mem_claims
      WHERE subject_kind = ? AND subject_id = ? AND domain_id IS ? AND attribute = ?
      ORDER BY version ASC, created_at ASC
    `).all(subjectKind, subjectId, domainId ?? null, attribute).map(mapClaim)
    return rows.map((c) => {
      const evs = evidenceForOwner('claim', c.claimId)
      const eventIds = [...new Set(evs.map((e) => e.eventId))]
      const sourceIds = [...new Set(evs.map((e) => e.sourceId))]
      const authorities = [...new Set(evs.map((e) => e.authority))]
      const nonAiSourceIds = [...new Set(evs.filter((e) => isFactEligibleAuthority(e.authority)).map((e) => e.sourceId))]
      return { ...c, eventIds, sourceIds, authorities, nonAiSourceIds }
    })
  }

  /** 统一排除清单（整理侧提示词与查询侧共用同一份 isExcluded 规则）。 */
  function listExcludedClaims(limit = 60) {
    return listClaims()
      .filter((c) => isExcluded(c.status))
      .slice(-limit)
      .map((c) => ({
        claimId: c.claimId,
        subjectKind: c.subjectKind,
        subjectId: c.subjectId,
        attribute: c.attribute,
        value: c.value,
        status: c.status,
      }))
  }

  // ------------------------------------------------------------ L2 唯一原子写入口：applyPlan()

  /**
   * 事务外预检（便于 Stage 1 在提交前决定是否定向修复 1 次）+ 事务内最终自检共用逻辑。
   */
  function validatePlan(plan, { actorAuthority = 'meeting_participant', allowUserOnlyRelations = false } = {}) {
    const violations = []
    if (!plan || typeof plan !== 'object') {
      return [{ code: 'invalid_plan', where: 'plan', message: 'BatchPlan 必须是对象' }]
    }
    const domains = Array.isArray(plan.domains) ? plan.domains : []
    const matters = Array.isArray(plan.matters) ? plan.matters : []
    const people = Array.isArray(plan.people) ? plan.people : []
    const claims = Array.isArray(plan.claims) ? plan.claims : []
    const relations = Array.isArray(plan.relations) ? plan.relations : []

    // 校验所有引用的 L1 事件存在且引文严格逐字
    const checkEvidenceList = (where, list, required = true) => {
      const evs = Array.isArray(list) ? list : []
      if (required && evs.length === 0) {
        violations.push({ code: 'evidence_required', where, message: '每条 L2 结论至少需要 1 条 L1 逐字引文' })
        return
      }
      for (const e of evs) {
        const eventId = String(e?.eventId ?? e?.event_id ?? '')
        const quote = e?.quote
        const row = db.prepare('SELECT content FROM episodic_events WHERE event_id = ?').get(eventId)
        if (!row) {
          violations.push({ code: 'event_not_found', where, message: `L1 事件不存在: ${eventId}` })
          continue
        }
        const q = verifyQuote(row.content, quote)
        if (!q.ok) {
          violations.push({ code: q.code, where, message: `${q.message} (event=${eventId})`, hint: q.hint })
        }
      }
    }

    // 1. 新开 Matter 准入预算检查
    const existingKeys = new Set(db.prepare('SELECT identity_key FROM mem_matters').all().map((r) => r.identity_key))
    const existingMatterIds = new Set(db.prepare('SELECT matter_id FROM mem_matters').all().map((r) => r.matter_id))
    let newMattersInBatch = 0
    for (const [idx, m] of matters.entries()) {
      const where = `matter[${idx}](${m?.title ?? m?.matterId ?? '?'})`
      if (m?.matterId && existingMatterIds.has(m.matterId)) {
        if (m.evidence?.length) checkEvidenceList(where, m.evidence, false)
        continue
      }
      const idCheck = checkIdentityAttrs(m?.identityAttrs ?? m?.identity_attrs)
      if (!idCheck.ok) {
        violations.push({ code: idCheck.code, where, message: idCheck.message })
        continue
      }
      const key = identityKeyOf('matter', m.identityAttrs ?? m.identity_attrs)
      if (!existingKeys.has(key)) {
        newMattersInBatch += 1
        existingKeys.add(key)
      }
      checkEvidenceList(where, m.evidence, true)
    }
    const activeMatters = Number(db.prepare(`SELECT COUNT(*) AS n FROM mem_matters WHERE lifecycle_status IN ('active','waiting','snoozed')`).get().n)
    const budget = checkAdmissionBudget({ activeMatters, newMattersInBatch })
    if (!budget.ok) violations.push({ code: budget.code, where: 'matters', message: budget.message })

    for (const [idx, d] of domains.entries()) {
      const where = `domain[${idx}](${d?.name ?? '?'})`
      if (!String(d?.name ?? '').trim()) violations.push({ code: 'invalid_domain', where, message: 'domain.name 不能为空' })
      checkEvidenceList(where, d.evidence, actorAuthority !== 'user_calibration')
    }

    for (const [idx, p] of people.entries()) {
      const where = `person[${idx}](${p?.label ?? '?'})`
      if (!String(p?.label ?? '').trim()) violations.push({ code: 'invalid_person', where, message: 'person.label 不能为空' })
      checkEvidenceList(where, p.evidence, actorAuthority !== 'user_calibration')
    }

    for (const [idx, c] of claims.entries()) {
      const where = `claim[${idx}](${c?.attribute ?? '?'})`
      if (!SUBJECT_KINDS.includes(c?.subjectKind)) violations.push({ code: 'invalid_subject_kind', where, message: `无效 subjectKind: ${c?.subjectKind}` })
      if (!CLAIM_KINDS.includes(c?.claimKind)) violations.push({ code: 'invalid_claim_kind', where, message: `无效 claimKind: ${c?.claimKind}` })
      if (!String(c?.attribute ?? '').trim()) violations.push({ code: 'invalid_attribute', where, message: 'claim.attribute 不能为空' })
      if (c?.scopeLevel === 'condition') {
        const cc = checkCondition(c.condition, { allowGlobal: isDirectiveClaimKind(c.claimKind) })
        if (!cc.ok) violations.push({ code: cc.code, where, message: cc.message })
      } else if (c?.condition) {
        const cc = checkCondition(c.condition, { allowGlobal: true })
        if (!cc.ok) violations.push({ code: cc.code, where, message: cc.message })
      }
      checkEvidenceList(where, c.evidence, true)
    }

    for (const [idx, r] of relations.entries()) {
      const where = `relation[${idx}](${r?.relationKind ?? '?'})`
      if (!RELATION_KINDS.includes(r?.relationKind)) {
        violations.push({ code: 'invalid_relation_kind', where, message: `无效 relationKind: ${r?.relationKind}` })
        continue
      }
      if (USER_ONLY_RELATION_KINDS.has(r.relationKind) && !allowUserOnlyRelations && actorAuthority !== 'user_calibration') {
        violations.push({ code: 'user_only_relation', where, message: `${r.relationKind} 只能由用户校准产生` })
      }
      if (!STRUCTURAL_RELATION_KINDS.has(r.relationKind) && actorAuthority !== 'user_calibration') {
        const cc = checkCondition(r.condition, { allowGlobal: false })
        if (!cc.ok) violations.push({ code: cc.code, where, message: cc.message })
      }
      checkEvidenceList(where, r.evidence, actorAuthority !== 'user_calibration')
    }

    const entityUpdates = Array.isArray(plan?.entityUpdates) ? plan.entityUpdates : []
    const entityMerges = Array.isArray(plan?.entityMerges) ? plan.entityMerges : []
    const claimVerdicts = Array.isArray(plan?.claimVerdicts) ? plan.claimVerdicts : []
    const relationRemovals = Array.isArray(plan?.relationRemovals) ? plan.relationRemovals : []
    if ((entityUpdates.length || entityMerges.length || claimVerdicts.length || relationRemovals.length) && actorAuthority !== 'user_calibration') {
      violations.push({ code: 'calibration_only_patch', where: 'plan', message: '实体修正/合并/断言核验/关系移除仅允许 user_calibration 权威执行' })
    }
    for (const [idx, u] of entityUpdates.entries()) {
      const where = `entityUpdate[${idx}](${u?.targetKind}:${u?.targetId})`
      if (!['matter', 'domain', 'person'].includes(u?.targetKind)) {
        violations.push({ code: 'invalid_target_kind', where, message: `不支持的实体类型: ${u?.targetKind}` })
        continue
      }
      const existing = u.targetKind === 'matter' ? getMatter(u.targetId) : u.targetKind === 'domain' ? getDomain(u.targetId) : getPerson(u.targetId)
      if (!existing) {
        violations.push({ code: 'NOT_FOUND', where, message: `${u.targetKind} 不存在: ${u.targetId}` })
        continue
      }
      if (u.expectedVersion !== undefined && existing.version !== u.expectedVersion) {
        violations.push({ code: 'VERSION_CONFLICT', where, message: `版本冲突：期望 ${u.expectedVersion}，当前 ${existing.version}` })
      }
      if (u.evidence?.length) checkEvidenceList(where, u.evidence, false)
    }
    for (const [idx, mg] of entityMerges.entries()) {
      const where = `entityMerge[${idx}](${mg?.targetKind}:${mg?.targetId})`
      if (!['matter', 'domain'].includes(mg?.targetKind)) {
        violations.push({ code: 'invalid_target_kind', where, message: `不支持合并的类型: ${mg?.targetKind}` })
        continue
      }
      const target = mg.targetKind === 'matter' ? getMatter(mg.targetId) : getDomain(mg.targetId)
      if (!target) violations.push({ code: 'NOT_FOUND', where, message: `目标不存在: ${mg.targetId}` })
      const srcIds = [...new Set((mg.sourceIds ?? []).map((id) => String(id).trim()).filter((id) => id && id !== mg.targetId))]
      if (!srcIds.length) violations.push({ code: 'INVALID_ARGUMENT', where, message: '至少需要 1 个源对象' })
      else {
        const found = srcIds.map((id) => (mg.targetKind === 'matter' ? getMatter(id) : getDomain(id))).filter(Boolean)
        if (!found.length) violations.push({ code: 'NOT_FOUND', where, message: '待合并的源对象不存在' })
      }
      if (mg.evidence?.length) checkEvidenceList(where, mg.evidence, false)
    }
    for (const [idx, v] of claimVerdicts.entries()) {
      const where = `claimVerdict[${idx}](${v?.claimId})`
      if (!['verify', 'negate'].includes(v?.verdict)) {
        violations.push({ code: 'INVALID_ARGUMENT', where, message: `无效裁定: ${v?.verdict}` })
      }
      if (!getClaim(v?.claimId)) violations.push({ code: 'NOT_FOUND', where, message: `断言不存在: ${v?.claimId}` })
      checkEvidenceList(where, v?.evidence, true)
    }
    for (const [idx, rr] of relationRemovals.entries()) {
      const where = `relationRemoval[${idx}](${rr?.relationId})`
      const relRow = db.prepare('SELECT relation_id FROM mem_relations WHERE relation_id = ?').get(rr?.relationId ?? '')
      if (!relRow) violations.push({ code: 'NOT_FOUND', where, message: `关系不存在: ${rr?.relationId}` })
      if (rr?.evidence?.length) checkEvidenceList(where, rr.evidence, false)
    }

    return violations
  }

  /**
   * 唯一的 L2 原子写入口（BEGIN IMMEDIATE）：
   * 任一硬校验失败 → 整批回滚并在独立记录中写 mem_batches(rolled_back)。
   */
  function applyPlan({ taskId = null, inputHash = null, plan, actorAuthority = 'meeting_participant', allowUserOnlyRelations = false } = {}) {
    const batchId = `bat:${randomUUID().slice(0, 16)}`
    const startedAt = iso()
    const violations = validatePlan(plan, { actorAuthority, allowUserOnlyRelations })
    if (violations.length > 0) {
      withImmediateTx(() => {
        db.prepare(`
          INSERT INTO ${assertL2Table('mem_batches')}(batch_id, task_id, input_hash, plan_json, rejected_json, decisions_json, status, created_at, completed_at)
          VALUES (?,?,?,?,?,?,'rolled_back',?,?)
        `).run(batchId, taskId, inputHash, JSON.stringify(plan ?? {}), JSON.stringify(violations), '[]', startedAt, iso())
      })
      return { ok: false, batchId, violations }
    }

    return withImmediateTx(() => {
      const at = iso()
      const decisions = []
      const touchedMatterIds = new Set()
      const domainIdMap = new Map()
      const matterIdMap = new Map()
      const personIdMap = new Map()
      let usefulDeltaCount = 0

      // 辅助：插入经逐字校验的 mem_evidence
      const insertEvidence = (ownerKind, ownerId, evList = []) => {
        assertOwnerKind(ownerKind)
        const stmt = db.prepare(`
          INSERT OR IGNORE INTO ${assertL2Table('mem_evidence')}(owner_kind, owner_id, event_id, quote, span_start, span_end, polarity, created_at)
          VALUES (?,?,?,?,?,?,?,?)
        `)
        let added = 0
        for (const e of evList) {
          const eventId = String(e.eventId ?? e.event_id)
          const row = db.prepare('SELECT content FROM episodic_events WHERE event_id = ?').get(eventId)
          if (!row) throw new MemoryRuleError('event_not_found', `事件不存在: ${eventId}`)
          const q = verifyQuote(row.content, e.quote)
          if (!q.ok) throw new MemoryRuleError(q.code, q.message, q.hint)
          const polarity = e.polarity === 'negate' ? 'negate' : 'support'
          const info = stmt.run(ownerKind, ownerId, eventId, e.quote, q.spanStart, q.spanEnd, polarity, at)
          if (info.changes > 0) added += 1
        }
        return added
      }

      // 1. Domains（按 ID、全名、别名、规范词根去重，物理杜绝同项目换括号副标题重复建领域）
      const canonicalDomainStem = (raw) => String(raw ?? '')
        .replace(/[（(][^）)]*[）)]/gu, ' ')
        .replace(/[-_/\s]+/gu, ' ')
        .trim()
        .toLowerCase()
      for (const d of (plan.domains ?? [])) {
        const name = String(d.name).trim()
        const stem = canonicalDomainStem(name)
        let existing = db.prepare("SELECT * FROM mem_domains WHERE status != 'archived' AND (domain_id = ? OR lower(name) = lower(?))").get(d.domainId ?? '', name)
        if (!existing && stem.length >= 2) {
          const allActiveDomains = db.prepare("SELECT * FROM mem_domains WHERE status != 'archived'").all()
          existing = allActiveDomains.find((row) => {
            const rowStem = canonicalDomainStem(row.name)
            const rowAliases = parseJson(row.aliases_json, [])
            if (rowAliases.some((a) => String(a).toLowerCase() === name.toLowerCase() || (canonicalDomainStem(a) && canonicalDomainStem(a) === stem))) return true
            if (rowStem && rowStem === stem) return true
            if (stem.length >= 4 && rowStem.length >= 4 && (
              rowStem.startsWith(stem + ' ') || stem.startsWith(rowStem + ' ')
              || rowStem.endsWith(' ' + stem) || stem.endsWith(' ' + rowStem)
            )) return true
            return false
          }) ?? null
        }
        if (existing) {
          const id = existing.domain_id
          domainIdMap.set(name, id)
          if (d.ref) domainIdMap.set(d.ref, id)
          const overrides = parseJson(existing.user_overrides_json, {})
          const aliases = [...new Set([...parseJson(existing.aliases_json, []), ...(d.aliases ?? []), ...(name.toLowerCase() !== existing.name.toLowerCase() ? [name] : [])])]
          const nextDef = overrides.definition ? existing.definition : (d.definition || existing.definition)
          db.prepare(`UPDATE ${assertL2Table('mem_domains')} SET definition=?, aliases_json=?, updated_at=? WHERE domain_id=?`)
            .run(nextDef, JSON.stringify(aliases), at, id)
          if (d.evidence?.length) insertEvidence('domain', id, d.evidence)
        } else {
          const id = d.domainId || `dom:${sha256Hex(name.toLowerCase()).slice(0, 16)}`
          db.prepare(`
            INSERT INTO ${assertL2Table('mem_domains')}(domain_id, name, definition, aliases_json, status, user_overrides_json, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,1,?,?)
          `).run(
            id, name, d.definition ?? '', JSON.stringify(d.aliases ?? []),
            actorAuthority === 'user_calibration' ? 'confirmed' : 'active',
            actorAuthority === 'user_calibration' ? JSON.stringify({ name: true }) : '{}',
            at, at,
          )
          domainIdMap.set(name, id)
          if (d.ref) domainIdMap.set(d.ref, id)
          if (d.evidence?.length) insertEvidence('domain', id, d.evidence)
          usefulDeltaCount += 1
        }
      }

      const resolveDomainId = (ref) => {
        if (!ref) return null
        if (domainIdMap.has(ref)) return domainIdMap.get(ref)
        const byId = db.prepare('SELECT domain_id FROM mem_domains WHERE domain_id = ? OR lower(name) = lower(?)').get(ref, ref)
        return byId ? byId.domain_id : null
      }

      // 2. People
      for (const p of (plan.people ?? [])) {
        const label = String(p.label).trim()
        const scope = String(p.sourceScope ?? '')
        const existing = (p.personId && db.prepare('SELECT * FROM mem_people WHERE person_id = ?').get(p.personId))
          || db.prepare('SELECT * FROM mem_people WHERE source_scope = ? AND lower(label) = lower(?)').get(scope, label)
          || (actorAuthority === 'user_calibration' ? db.prepare('SELECT * FROM mem_people WHERE lower(label) = lower(?) LIMIT 1').get(label) : null)
        if (existing) {
          const id = existing.person_id
          personIdMap.set(label, id)
          if (p.ref) personIdMap.set(p.ref, id)
          const aliases = [...new Set([...parseJson(existing.aliases_json, []), ...(p.aliases ?? [])].filter((a) => a && a !== existing.label))]
          db.prepare(`UPDATE ${assertL2Table('mem_people')} SET aliases_json=?, updated_at=? WHERE person_id=?`)
            .run(JSON.stringify(aliases), at, id)
          if (p.evidence?.length) insertEvidence('person', id, p.evidence)
        } else {
          const id = p.personId || `per:${sha256Hex(scope, label.toLowerCase()).slice(0, 16)}`
          db.prepare(`
            INSERT INTO ${assertL2Table('mem_people')}(person_id, source_scope, label, aliases_json, status, user_overrides_json, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,1,?,?)
          `).run(
            id, scope, label, JSON.stringify(p.aliases ?? []),
            actorAuthority === 'user_calibration' ? 'confirmed' : 'candidate',
            actorAuthority === 'user_calibration' ? JSON.stringify({ label: true }) : '{}',
            at, at,
          )
          personIdMap.set(label, id)
          if (p.ref) personIdMap.set(p.ref, id)
          if (p.evidence?.length) insertEvidence('person', id, p.evidence)
          usefulDeltaCount += 1
        }
      }

      const resolvePersonId = (ref) => {
        if (!ref) return null
        if (personIdMap.has(ref)) return personIdMap.get(ref)
        const row = db.prepare('SELECT person_id FROM mem_people WHERE person_id = ? OR lower(label) = lower(?) LIMIT 1').get(ref, ref)
        return row ? row.person_id : null
      }

      // 3. Matters（聚合根：存在则增量更新且受 userOverrides 保护，不新建重复对象）
      for (const m of (plan.matters ?? [])) {
        const domainId = resolveDomainId(m.domainId ?? m.domainRef)
        let existing = m.matterId ? db.prepare('SELECT * FROM mem_matters WHERE matter_id = ?').get(m.matterId) : null
        let key = existing?.identity_key ?? null
        if (!existing) {
          const attrs = m.identityAttrs ?? m.identity_attrs
          key = identityKeyOf('matter', attrs)
          existing = db.prepare('SELECT * FROM mem_matters WHERE identity_key = ?').get(key)
        }
        if (existing) {
          const id = existing.matter_id
          matterIdMap.set(id, id)
          if (m.ref) matterIdMap.set(m.ref, id)
          if (m.title) matterIdMap.set(m.title, id)
          const overrides = parseJson(existing.user_overrides_json, {})
          const nextTitle = (overrides.title && actorAuthority !== 'user_calibration') ? existing.title : (m.title || existing.title)
          const nextSummary = (overrides.summary && actorAuthority !== 'user_calibration') ? existing.summary : (m.summary || existing.summary)
          const nextStatus = (overrides.lifecycleStatus && actorAuthority !== 'user_calibration')
            ? existing.lifecycle_status
            : (MATTER_STATUSES.includes(m.lifecycleStatus) ? m.lifecycleStatus : existing.lifecycle_status)
          const nextDomain = (overrides.domainId && actorAuthority !== 'user_calibration') ? existing.domain_id : (domainId ?? existing.domain_id)
          const changed = nextTitle !== existing.title || nextSummary !== existing.summary || nextStatus !== existing.lifecycle_status || nextDomain !== existing.domain_id
          db.prepare(`
            UPDATE ${assertL2Table('mem_matters')}
            SET domain_id=?, title=?, summary=?, lifecycle_status=?, synthesis_dirty=?, presentation_dirty=?, version=version+1, updated_at=?
            WHERE matter_id=?
          `).run(nextDomain, nextTitle, nextSummary, nextStatus, changed ? 1 : existing.synthesis_dirty, changed ? 1 : existing.presentation_dirty, at, id)
          const evAdded = m.evidence?.length ? insertEvidence('matter', id, m.evidence) : 0
          if (changed || evAdded > 0) {
            touchedMatterIds.add(id)
            usefulDeltaCount += 1
          }
        } else {
          const attrs = m.identityAttrs ?? m.identity_attrs
          const id = m.matterId || `mat:${key.slice(0, 16)}`
          const lifecycle = MATTER_STATUSES.includes(m.lifecycleStatus) ? m.lifecycleStatus : 'active'
          db.prepare(`
            INSERT INTO ${assertL2Table('mem_matters')}(
              matter_id, domain_id, identity_attrs_json, identity_key, title, summary,
              lifecycle_status, snooze_until, user_overrides_json, synthesis_dirty, presentation_dirty,
              version, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,1,1,1,?,?)
          `).run(
            id, domainId, JSON.stringify(attrs), key, String(m.title ?? '').trim() || '未命名事情',
            String(m.summary ?? '').trim(), lifecycle, m.snoozeUntil ?? null,
            actorAuthority === 'user_calibration' ? JSON.stringify({ title: true }) : '{}',
            at, at,
          )
          matterIdMap.set(id, id)
          if (m.ref) matterIdMap.set(m.ref, id)
          if (m.title) matterIdMap.set(m.title, id)
          if (m.evidence?.length) insertEvidence('matter', id, m.evidence)
          touchedMatterIds.add(id)
          usefulDeltaCount += 1
        }
      }

      const resolveSubjectId = (kind, ref) => {
        if (kind === 'global') return 'global'
        if (kind === 'matter') {
          if (matterIdMap.has(ref)) return matterIdMap.get(ref)
          const r = db.prepare('SELECT matter_id FROM mem_matters WHERE matter_id = ?').get(ref)
          return r ? r.matter_id : null
        }
        if (kind === 'domain') return resolveDomainId(ref)
        if (kind === 'person') return resolvePersonId(ref)
        return null
      }

      // 4. Claims（严格走五分支 decideClaimUpdate）
      for (const c of (plan.claims ?? [])) {
        const subjectId = resolveSubjectId(c.subjectKind, c.subjectId ?? c.subjectRef)
        if (!subjectId) {
          throw new MemoryRuleError('subject_not_found', `Claim 指向不存在的对象: ${c.subjectKind}:${c.subjectId ?? c.subjectRef}`)
        }
        const domainId = resolveDomainId(c.domainId ?? c.domainRef)
          ?? (c.subjectKind === 'matter' ? db.prepare('SELECT domain_id FROM mem_matters WHERE matter_id = ?').get(subjectId)?.domain_id ?? null : null)

        const primaryEv = c.evidence[0]
        const primaryEventId = String(primaryEv.eventId ?? primaryEv.event_id)
        const evRow = db.prepare('SELECT source_id, authority, occurred_at FROM episodic_events WHERE event_id = ?').get(primaryEventId)
        const incomingAuthority = actorAuthority === 'user_calibration' ? 'user_calibration' : (evRow?.authority ?? actorAuthority)
        const existingSlot = claimsForSlot(c.subjectKind, subjectId, domainId, c.attribute)
        const decision = decideClaimUpdate({
          value: c.value,
          attribute: c.attribute,
          claimKind: c.claimKind,
          eventId: primaryEventId,
          sourceId: evRow?.source_id ?? primaryEventId,
          authority: incomingAuthority,
          polarity: primaryEv.polarity === 'negate' ? 'negate' : 'support',
        }, existingSlot)
        decisions.push({ slot: `${c.subjectKind}:${subjectId}#${c.attribute}`, ...decision })

        const valueJson = JSON.stringify(c.value)
        const condJson = c.condition ? JSON.stringify(c.condition) : null
        const observedAt = c.observedAt ?? evRow?.occurred_at ?? at

        if (decision.action === 'idempotent') {
          continue
        }
        if (decision.action === 'corroborate') {
          const added = insertEvidence('claim', decision.target, c.evidence)
          db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status=?, updated_at=? WHERE claim_id=?`)
            .run(decision.nextStatus, at, decision.target)
          for (const otherId of (decision.supersedeOtherIds ?? [])) {
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status='superseded', version=version+1, updated_at=? WHERE claim_id=?`)
              .run(at, otherId)
          }
          if (added > 0 || (decision.supersedeOtherIds?.length ?? 0) > 0) usefulDeltaCount += 1
          if (c.subjectKind === 'matter') {
            db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET synthesis_dirty=1, presentation_dirty=1, updated_at=? WHERE matter_id=?`).run(at, subjectId)
            touchedMatterIds.add(subjectId)
          }
          continue
        }
        if (decision.action === 'negate') {
          insertEvidence('claim', decision.target, c.evidence)
          db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status='negated', version=version+1, updated_at=? WHERE claim_id=?`)
            .run(at, decision.target)
          usefulDeltaCount += 1
          if (c.subjectKind === 'matter') {
            db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET synthesis_dirty=1, presentation_dirty=1, updated_at=? WHERE matter_id=?`).run(at, subjectId)
            touchedMatterIds.add(subjectId)
          }
          continue
        }

        // extend / cover / contest 均写入新 Claim 行
        const newClaimId = c.claimId || `clm:${sha256Hex(c.subjectKind, subjectId, domainId ?? '', c.attribute, valueJson, randomUUID()).slice(0, 16)}`
        if (decision.action === 'cover') {
          for (const oldId of (decision.coverAllIds ?? [decision.target]).filter(Boolean)) {
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status='superseded', updated_at=? WHERE claim_id=?`).run(at, oldId)
          }
        } else if (decision.action === 'contest') {
          for (const oldId of (decision.contestedIds ?? [decision.target]).filter(Boolean)) {
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status='contested', updated_at=? WHERE claim_id=?`).run(at, oldId)
          }
        }
        db.prepare(`
          INSERT INTO ${assertL2Table('mem_claims')}(
            claim_id, subject_kind, subject_id, domain_id, attribute, claim_kind, value_json,
            condition_json, condition_text, scope_level, status, supersedes, derived_from_json,
            observed_at, valid_from, valid_to, version, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
        `).run(
          newClaimId, c.subjectKind, subjectId, domainId, c.attribute, c.claimKind, valueJson,
          condJson, c.conditionText ?? null, c.scopeLevel ?? 'subject',
          decision.initialStatus ?? 'unverified',
          decision.action === 'cover' ? (decision.target ?? null) : null,
          JSON.stringify(c.derivedFrom ?? []),
          observedAt, c.validFrom ?? c.condition?.validFrom ?? null, c.validTo ?? c.condition?.validTo ?? null,
          at, at,
        )
        insertEvidence('claim', newClaimId, c.evidence)
        usefulDeltaCount += 1
        if (c.subjectKind === 'matter') {
          db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET synthesis_dirty=1, presentation_dirty=1, updated_at=? WHERE matter_id=?`).run(at, subjectId)
          touchedMatterIds.add(subjectId)
        }
      }

      // 5. Relations（保留已有 counter_ids，禁止丢弃反例）
      for (const r of (plan.relations ?? [])) {
        const fromId = resolveSubjectId(r.fromKind, r.fromId ?? r.fromRef)
        const toId = resolveSubjectId(r.toKind, r.toId ?? r.toRef)
        if (!fromId || !toId) {
          throw new MemoryRuleError('relation_endpoint_not_found', `关系端点不存在: ${r.fromKind}:${r.fromId ?? r.fromRef} -> ${r.toKind}:${r.toId ?? r.toRef}`)
        }
        const condText = String(r.conditionText ?? '')
        const existing = db.prepare(`
          SELECT * FROM mem_relations
          WHERE from_kind=? AND from_id=? AND to_kind=? AND to_id=? AND relation_kind=? AND COALESCE(condition_text,'')=?
        `).get(r.fromKind, fromId, r.toKind, toId, r.relationKind, condText)
        const nextSupports = [...new Set([...(existing ? parseJson(existing.support_ids_json, []) : []), ...(r.supportEventIds ?? []), ...(r.evidence ?? []).filter((e) => e.polarity !== 'negate').map((e) => e.eventId ?? e.event_id)])]
        const nextCounters = [...new Set([...(r.counterEventIds ?? []), ...(r.evidence ?? []).filter((e) => e.polarity === 'negate').map((e) => e.eventId ?? e.event_id)])]
        if (existing) {
          const priorCounters = parseJson(existing.counter_ids_json, [])
          const dropped = priorCounters.filter((cid) => !nextCounters.includes(cid))
          if (dropped.length > 0) {
            throw new MemoryRuleError('counterexample_dropped', `更新关系时丢掉了已有反例: ${dropped.join(', ')}`)
          }
          db.prepare(`
            UPDATE ${assertL2Table('mem_relations')}
            SET condition_json=?, outcome=?, support_ids_json=?, counter_ids_json=?, version=version+1, updated_at=?
            WHERE relation_id=?
          `).run(r.condition ? JSON.stringify(r.condition) : existing.condition_json, r.outcome ?? existing.outcome,
            JSON.stringify(nextSupports), JSON.stringify(nextCounters), at, existing.relation_id)
          if (r.evidence?.length) insertEvidence('relation', existing.relation_id, r.evidence)
        } else {
          const relId = r.relationId || `rel:${sha256Hex(r.fromKind, fromId, r.toKind, toId, r.relationKind, condText).slice(0, 16)}`
          db.prepare(`
            INSERT INTO ${assertL2Table('mem_relations')}(
              relation_id, from_kind, from_id, to_kind, to_id, relation_kind,
              condition_json, condition_text, outcome, support_ids_json, counter_ids_json,
              status, version, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'active',1,?,?)
          `).run(
            relId, r.fromKind, fromId, r.toKind, toId, r.relationKind,
            r.condition ? JSON.stringify(r.condition) : null, condText || null, r.outcome ?? null,
            JSON.stringify(nextSupports), JSON.stringify(nextCounters), at, at,
          )
          if (r.evidence?.length) insertEvidence('relation', relId, r.evidence)
          usefulDeltaCount += 1
        }
      }

      // 6. 结构化用户校准指令（仅 user_calibration，全走同一唯一 L2 写入口与 mem_batches 审计）
      let beforeVersion = 0
      let afterVersion = 1
      let beforeSnapshot = null
      let afterSnapshot = null

      for (const u of (plan.entityUpdates ?? [])) {
        const patch = u.patch ?? {}
        if (u.targetKind === 'matter') {
          const current = getMatter(u.targetId)
          if (!current) throw new MemoryRuleError('NOT_FOUND', `事情不存在: ${u.targetId}`)
          beforeVersion = current.version
          beforeSnapshot = current
          const overrides = { ...current.userOverrides }
          const nextTitle = patch.title !== undefined ? (overrides.title = true, String(patch.title).trim()) : current.title
          const nextSummary = patch.summary !== undefined ? (overrides.summary = true, String(patch.summary).trim()) : current.summary
          const nextStatus = patch.lifecycleStatus !== undefined ? (overrides.lifecycleStatus = true, patch.lifecycleStatus) : current.lifecycleStatus
          const nextDomain = patch.domainId !== undefined ? (overrides.domainId = true, patch.domainId) : current.domainId
          db.prepare(`
            UPDATE ${assertL2Table('mem_matters')}
            SET title=?, summary=?, lifecycle_status=?, domain_id=?, user_overrides_json=?,
                synthesis_dirty=1, presentation_dirty=1, version=version+1, updated_at=?
            WHERE matter_id=?
          `).run(nextTitle, nextSummary, nextStatus, nextDomain, JSON.stringify(overrides), at, u.targetId)
          if (u.evidence?.length) insertEvidence('matter', u.targetId, u.evidence)
          afterSnapshot = getMatter(u.targetId)
          afterVersion = afterSnapshot?.version ?? (current.version + 1)
          touchedMatterIds.add(u.targetId)
          usefulDeltaCount += 1
        } else if (u.targetKind === 'domain') {
          const current = getDomain(u.targetId)
          if (!current) throw new MemoryRuleError('NOT_FOUND', `项目/领域不存在: ${u.targetId}`)
          beforeVersion = current.version
          beforeSnapshot = current
          const nextName = (patch.name ?? patch.label) !== undefined ? String(patch.name ?? patch.label).trim() : current.name
          const nextDef = (patch.definition ?? patch.summary ?? patch.body) !== undefined ? String(patch.definition ?? patch.summary ?? patch.body).trim() : current.definition
          const nextStatus = patch.status ?? current.status
          const nextAliases = patch.aliases !== undefined
            ? [...new Set(patch.aliases.map((a) => String(a).trim()).filter(Boolean))]
            : (nextName !== current.name ? [...new Set([...current.aliases, current.name])] : current.aliases)
          db.prepare(`
            UPDATE ${assertL2Table('mem_domains')} SET name=?, definition=?, aliases_json=?, status=?, version=version+1, updated_at=?
            WHERE domain_id=?
          `).run(nextName, nextDef, JSON.stringify(nextAliases), nextStatus, at, u.targetId)
          if (u.evidence?.length) insertEvidence('domain', u.targetId, u.evidence)
          afterSnapshot = getDomain(u.targetId)
          afterVersion = afterSnapshot?.version ?? (current.version + 1)
          usefulDeltaCount += 1
        } else if (u.targetKind === 'person') {
          const current = getPerson(u.targetId)
          if (!current) throw new MemoryRuleError('NOT_FOUND', `人物不存在: ${u.targetId}`)
          beforeVersion = current.version
          beforeSnapshot = current
          const overrides = { ...current.userOverrides }
          const nextLabel = patch.label !== undefined ? (overrides.label = true, String(patch.label).trim()) : current.label
          const nextAliases = patch.aliases !== undefined
            ? (overrides.aliases = true, [...new Set(patch.aliases.map((a) => String(a).trim()).filter(Boolean))])
            : (nextLabel !== current.label ? [...new Set([...current.aliases, current.label])] : current.aliases)
          const nextStatus = patch.status ?? 'confirmed'
          db.prepare(`
            UPDATE ${assertL2Table('mem_people')} SET label=?, aliases_json=?, status=?, user_overrides_json=?, version=version+1, updated_at=?
            WHERE person_id=?
          `).run(nextLabel, JSON.stringify(nextAliases), nextStatus, JSON.stringify(overrides), at, u.targetId)
          if (u.evidence?.length) insertEvidence('person', u.targetId, u.evidence)
          afterSnapshot = getPerson(u.targetId)
          afterVersion = afterSnapshot?.version ?? (current.version + 1)
          usefulDeltaCount += 1
        }
      }

      for (const mg of (plan.entityMerges ?? [])) {
        const cleanSources = [...new Set((mg.sourceIds ?? []).map((id) => String(id).trim()).filter((id) => id && id !== mg.targetId))]
        if (mg.targetKind === 'matter') {
          const target = getMatter(mg.targetId)
          if (!target) throw new MemoryRuleError('NOT_FOUND', `目标事情不存在: ${mg.targetId}`)
          const sources = cleanSources.map((id) => getMatter(id)).filter(Boolean)
          beforeVersion = target.version
          beforeSnapshot = { target, sources: sources.map((s) => ({ id: s.matterId, title: s.title })) }
          for (const src of sources) {
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET subject_id=?, domain_id=COALESCE(?, domain_id), updated_at=? WHERE subject_kind='matter' AND subject_id=?`)
              .run(mg.targetId, target.domainId, at, src.matterId)
            const srcEvs = db.prepare("SELECT event_id, quote, span_start, span_end, polarity, created_at FROM mem_evidence WHERE owner_kind='matter' AND owner_id=?").all(src.matterId)
            const insEv = db.prepare(`INSERT OR IGNORE INTO ${assertL2Table('mem_evidence')}(owner_kind, owner_id, event_id, quote, span_start, span_end, polarity, created_at) VALUES ('matter',?,?,?,?,?,?,?)`)
            for (const ev of srcEvs) insEv.run(mg.targetId, ev.event_id, ev.quote, ev.span_start, ev.span_end, ev.polarity, ev.created_at)
            db.prepare(`DELETE FROM ${assertL2Table('mem_relations')} WHERE (from_kind='matter' AND from_id=? AND to_kind='matter' AND to_id=?) OR (from_kind='matter' AND from_id=? AND to_kind='matter' AND to_id=?)`)
              .run(src.matterId, mg.targetId, mg.targetId, src.matterId)
            db.prepare(`UPDATE ${assertL2Table('mem_relations')} SET from_id=?, updated_at=? WHERE from_kind='matter' AND from_id=?`).run(mg.targetId, at, src.matterId)
            db.prepare(`UPDATE ${assertL2Table('mem_relations')} SET to_id=?, updated_at=? WHERE to_kind='matter' AND to_id=?`).run(mg.targetId, at, src.matterId)
            db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET lifecycle_status='archived', synthesis_dirty=0, version=version+1, updated_at=? WHERE matter_id=?`)
              .run(at, src.matterId)
          }
          db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET synthesis_dirty=1, presentation_dirty=1, version=version+1, updated_at=? WHERE matter_id=?`)
            .run(at, mg.targetId)
          if (mg.evidence?.length) insertEvidence('matter', mg.targetId, mg.evidence)
          afterSnapshot = getMatter(mg.targetId)
          afterVersion = afterSnapshot?.version ?? (target.version + 1)
          touchedMatterIds.add(mg.targetId)
          usefulDeltaCount += 1
        } else if (mg.targetKind === 'domain') {
          const target = getDomain(mg.targetId)
          if (!target) throw new MemoryRuleError('NOT_FOUND', `目标领域不存在: ${mg.targetId}`)
          const sources = cleanSources.map((id) => getDomain(id)).filter(Boolean)
          beforeVersion = target.version
          beforeSnapshot = { target, sources: sources.map((s) => ({ id: s.domainId, name: s.name })) }
          const mergedAliases = new Set(target.aliases)
          for (const src of sources) {
            if (src.name && src.name !== target.name) mergedAliases.add(src.name)
            for (const a of src.aliases) if (a && a !== target.name) mergedAliases.add(a)
            db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET domain_id=?, updated_at=? WHERE domain_id=?`).run(mg.targetId, at, src.domainId)
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET domain_id=?, updated_at=? WHERE domain_id=?`).run(mg.targetId, at, src.domainId)
            db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET subject_id=?, updated_at=? WHERE subject_kind='domain' AND subject_id=?`).run(mg.targetId, at, src.domainId)
            db.prepare(`UPDATE ${assertL2Table('mem_domains')} SET status='archived', version=version+1, updated_at=? WHERE domain_id=?`).run(at, src.domainId)
          }
          db.prepare(`UPDATE ${assertL2Table('mem_domains')} SET aliases_json=?, version=version+1, updated_at=? WHERE domain_id=?`)
            .run(JSON.stringify([...mergedAliases]), at, mg.targetId)
          if (mg.evidence?.length) insertEvidence('domain', mg.targetId, mg.evidence)
          afterSnapshot = getDomain(mg.targetId)
          afterVersion = afterSnapshot?.version ?? (target.version + 1)
          usefulDeltaCount += 1
        }
      }

      for (const v of (plan.claimVerdicts ?? [])) {
        const existing = getClaim(v.claimId)
        if (!existing) throw new MemoryRuleError('NOT_FOUND', `断言不存在: ${v.claimId}`)
        beforeVersion = existing.version
        beforeSnapshot = existing
        const nextStatus = v.verdict === 'verify' ? 'verified' : 'negated'
        insertEvidence('claim', existing.claimId, v.evidence)
        db.prepare(`UPDATE ${assertL2Table('mem_claims')} SET status=?, version=version+1, updated_at=? WHERE claim_id=?`)
          .run(nextStatus, at, existing.claimId)
        // 若用户确认了某个 contested 冲突分支，则自动将同槽位其他竞争分支置为 superseded
        if (v.verdict === 'verify' && existing.status === 'contested') {
          db.prepare(`
            UPDATE ${assertL2Table('mem_claims')}
            SET status='superseded', version=version+1, updated_at=?
            WHERE subject_kind=? AND subject_id=? AND attribute=? AND claim_id != ? AND status='contested'
          `).run(at, existing.subjectKind, existing.subjectId, existing.attribute, existing.claimId)
        }
        if (existing.subjectKind === 'matter') {
          db.prepare(`UPDATE ${assertL2Table('mem_matters')} SET synthesis_dirty=1, presentation_dirty=1, updated_at=? WHERE matter_id=?`).run(at, existing.subjectId)
          touchedMatterIds.add(existing.subjectId)
        }
        afterSnapshot = getClaim(existing.claimId)
        afterVersion = afterSnapshot?.version ?? (existing.version + 1)
        decisions.push({ slot: `${existing.subjectKind}:${existing.subjectId}#${existing.attribute}`, action: v.verdict, target: existing.claimId, nextStatus })
        usefulDeltaCount += 1
      }

      for (const rr of (plan.relationRemovals ?? [])) {
        db.prepare(`UPDATE ${assertL2Table('mem_relations')} SET status='archived', version=version+1, updated_at=? WHERE relation_id=?`)
          .run(at, rr.relationId)
        if (rr.evidence?.length) insertEvidence('relation', rr.relationId, rr.evidence)
        usefulDeltaCount += 1
      }

      db.prepare(`
        INSERT INTO ${assertL2Table('mem_batches')}(batch_id, task_id, input_hash, plan_json, rejected_json, decisions_json, status, created_at, completed_at)
        VALUES (?,?,?,?,'[]',?,'committed',?,?)
      `).run(batchId, taskId, inputHash, JSON.stringify(plan), JSON.stringify(decisions), startedAt, at)

      if (usefulDeltaCount > 0) bumpRevision()
      return {
        ok: true,
        batchId,
        usefulDeltaCount,
        decisions,
        touchedMatterIds: [...touchedMatterIds],
        matterIdMap: Object.fromEntries(matterIdMap),
        beforeVersion,
        afterVersion,
        beforeSnapshot,
        afterSnapshot,
      }
    })
  }

  // ------------------------------------------------------------ 用户校准（0 LLM，统一走 L1 审计 + 唯一 L2 入口 applyPlan()）

  function ensureUserCalibrationSource() {
    const id = 'workbench:input'
    if (!getSource(id)) {
      putSource({ id, kind: 'workbench_input', title: '工作台用户输入与校准', version: 1, status: 'ready' })
    }
    return id
  }

  function appendUserCalibrationEvent(text, { operationId, targetType, targetId, signalKind = 'fact_assertion' } = {}) {
    const sourceId = ensureUserCalibrationSource()
    const cleanText = String(text ?? '').trim() || `工作台校准(${targetType ?? 'memory'})`
    const eventId = `ev:cal:${operationId ? sha256Hex(operationId).slice(0, 16) : randomUUID().slice(0, 16)}`
    appendEpisodicEvents({
      events: [{
        eventId,
        sourceId,
        sourceVersion: 1,
        eventType: signalKind === 'directive' ? 'user_directive' : 'user_calibration',
        role: 'user',
        authority: 'user_calibration',
        actor: 'user_calibration',
        context: 'workbench_input',
        signalKind,
        content: cleanText,
        locator: { operationId, targetType, targetId },
        occurredAt: iso(),
      }],
    })
    return eventId
  }

  function recordOperation({ operationId, kind, targetType, targetId, beforeVersion = 0, afterVersion = 0, before = {}, after = {}, patch = {}, payloadHash = '', requestId = null, callId = null, undoOf = null }) {
    const at = iso()
    const receipt = { operationId, kind, targetType, targetId, beforeVersion, afterVersion, committedAt: at, ...(undoOf ? { undoOf } : {}) }
    db.prepare(`
      INSERT INTO operations(operation_id, kind, target_type, target_id, before_version, after_version, before_json, after_json, patch_json, receipt_json, payload_hash, request_id, call_id, undo_of, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(operationId, kind, targetType, targetId, beforeVersion, afterVersion, JSON.stringify(before), JSON.stringify(after), JSON.stringify(patch), JSON.stringify(receipt), payloadHash, requestId, callId, undoOf, at)
    return receipt
  }

  function getOperation(operationId) {
    const row = db.prepare('SELECT * FROM operations WHERE operation_id = ?').get(operationId)
    if (!row) return null
    return {
      operationId: row.operation_id, kind: row.kind, targetType: row.target_type, targetId: row.target_id,
      beforeVersion: Number(row.before_version), afterVersion: Number(row.after_version),
      before: parseJson(row.before_json, {}), after: parseJson(row.after_json, {}),
      patch: parseJson(row.patch_json, {}), receipt: parseJson(row.receipt_json, {}),
      payloadHash: row.payload_hash, requestId: row.request_id, callId: row.call_id, undoOf: row.undo_of,
      createdAt: row.created_at,
    }
  }

  function listOperations(limit = 100) {
    return db.prepare('SELECT * FROM operations ORDER BY created_at DESC LIMIT ?').all(limit).map((row) => ({
      operationId: row.operation_id, kind: row.kind, targetType: row.target_type, targetId: row.target_id,
      beforeVersion: Number(row.before_version), afterVersion: Number(row.after_version),
      patch: parseJson(row.patch_json, {}), receipt: parseJson(row.receipt_json, {}), createdAt: row.created_at,
    }))
  }

  function checkIdempotency(operationId, payloadHash) {
    const prior = getOperation(operationId)
    if (!prior) return null
    if (prior.payloadHash !== payloadHash) {
      throw Object.assign(new Error('同一操作 ID 被用于不同内容'), { code: 'IDEMPOTENCY_CONFLICT', status: 409 })
    }
    return prior
  }

  // ------------------------------------------------------------ L3 展示偏好（pin/snooze/dismiss_sunk 绝不污染 L2）

  function mapViewPreference(row) {
    if (!row) return null
    return {
      targetKind: row.target_kind,
      targetId: row.target_id,
      pinned: Boolean(row.pinned),
      snoozeUntil: row.snooze_until ?? null,
      dismissedSunk: Boolean(row.dismissed_sunk),
      orderBias: Number(row.order_bias ?? 0),
      updatedAt: row.updated_at,
    }
  }

  function getViewPreference(targetKind, targetId) {
    return mapViewPreference(db.prepare('SELECT * FROM view_preferences WHERE target_kind = ? AND target_id = ?').get(targetKind, targetId))
  }

  function listViewPreferences(targetKind = null) {
    const rows = targetKind
      ? db.prepare('SELECT * FROM view_preferences WHERE target_kind = ?').all(targetKind)
      : db.prepare('SELECT * FROM view_preferences').all()
    return rows.map(mapViewPreference)
  }

  function setViewPreference({ targetKind = 'matter', targetId, pinned, snoozeUntil, dismissedSunk, orderBias } = {}) {
    const at = iso()
    return withImmediateTx(() => {
      const existing = getViewPreference(targetKind, targetId)
      const nextPinned = pinned !== undefined ? (pinned ? 1 : 0) : (existing?.pinned ? 1 : 0)
      const nextSnooze = snoozeUntil !== undefined ? (snoozeUntil || null) : (existing?.snoozeUntil ?? null)
      const nextDismissed = dismissedSunk !== undefined ? (dismissedSunk ? 1 : 0) : (existing?.dismissedSunk ? 1 : 0)
      const nextBias = orderBias !== undefined ? Number(orderBias) : (existing?.orderBias ?? 0)
      db.prepare(`
        INSERT INTO view_preferences(target_kind, target_id, pinned, snooze_until, dismissed_sunk, order_bias, updated_at)
        VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(target_kind, target_id) DO UPDATE SET
          pinned=excluded.pinned, snooze_until=excluded.snooze_until,
          dismissed_sunk=excluded.dismissed_sunk, order_bias=excluded.order_bias, updated_at=excluded.updated_at
      `).run(targetKind, targetId, nextPinned, nextSnooze, nextDismissed, nextBias, at)
      const rev = bumpRevision()
      return { preference: getViewPreference(targetKind, targetId), revision: rev }
    })
  }

  // ------------------------------------------------------------ Agent 记忆变更提案审批（mem_proposals）

  function mapProposal(row) {
    if (!row) return null
    return {
      proposalId: row.proposal_id,
      id: row.proposal_id,
      sessionId: row.session_id,
      callId: row.call_id,
      title: row.title,
      rationale: row.rationale,
      changes: parseJson(row.changes_json, []),
      status: row.status,
      appliedChangeIds: parseJson(row.applied_change_ids_json, []),
      batchId: row.batch_id,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    }
  }

  function saveProposal({ proposalId, sessionId, callId = null, title, rationale = '', changes = [] }) {
    const id = proposalId || `prop:${randomUUID().slice(0, 12)}`
    const at = iso()
    withImmediateTx(() => {
      db.prepare(`
        INSERT INTO mem_proposals(proposal_id, session_id, call_id, title, rationale, changes_json, status, applied_change_ids_json, batch_id, created_at, decided_at)
        VALUES (?,?,?,?,?,?,'pending','[]',NULL,?,NULL)
      `).run(id, sessionId, callId, title, rationale, JSON.stringify(changes), at)
      bumpRevision()
    })
    return getProposal(id)
  }

  function getProposal(proposalId) {
    return mapProposal(db.prepare('SELECT * FROM mem_proposals WHERE proposal_id = ?').get(proposalId))
  }

  function listProposals({ sessionId = null, status = null, limit = 50 } = {}) {
    const where = []
    const args = []
    if (sessionId) { where.push('session_id = ?'); args.push(sessionId) }
    if (status) { where.push('status = ?'); args.push(status) }
    const sql = `SELECT * FROM mem_proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return db.prepare(sql).all(...args, limit).map(mapProposal)
  }

  function updateProposal(proposalId, patch = {}) {
    const current = getProposal(proposalId)
    if (!current) return null
    const at = iso()
    withImmediateTx(() => {
      db.prepare(`
        UPDATE mem_proposals
        SET changes_json=?, status=?, applied_change_ids_json=?, batch_id=?, decided_at=?
        WHERE proposal_id=?
      `).run(
        JSON.stringify(patch.changes !== undefined ? patch.changes : current.changes),
        patch.status ?? current.status,
        JSON.stringify(patch.appliedChangeIds ?? current.appliedChangeIds),
        patch.batchId !== undefined ? patch.batchId : current.batchId,
        patch.decidedAt !== undefined ? patch.decidedAt : at,
        proposalId,
      )
      bumpRevision()
    })
    return getProposal(proposalId)
  }

  function updateMatterDirect(matterId, patch = {}, expectedVersion, operationId, meta = {}) {
    const payloadHash = sha256Hex('updateMatter', matterId, stableStringify(patch))
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { matter: getMatter(matterId), receipt: replayed.receipt, revision: revision(), replayed: true }

    const current = getMatter(matterId)
    if (!current) throw Object.assign(new Error('事情不存在'), { code: 'NOT_FOUND', status: 404 })
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw Object.assign(new Error('事情版本已变更，请刷新后重试'), { code: 'VERSION_CONFLICT', status: 409, details: { current } })
    }

    // L3 展示偏好（pinned / snoozeUntil）与 L2 事实字段严格分离：
    // 仅改 pinned 或暂缓时间时不污染 L2 mem_matters！
    const l3Patch = {}
    if (patch.pinned !== undefined) l3Patch.pinned = Boolean(patch.pinned)
    if (patch.snoozeUntil !== undefined) l3Patch.snoozeUntil = patch.snoozeUntil
    const l2Patch = {}
    for (const k of ['title', 'summary', 'lifecycleStatus', 'domainId']) {
      if (patch[k] !== undefined) l2Patch[k] = patch[k]
    }
    // 若仅传 lifecycleStatus='snoozed'（历史兼容），同步写 L3 snoozeUntil 且仍保持 L2 语义兼容
    if (Object.keys(l3Patch).length > 0) {
      setViewPreference({ targetKind: 'matter', targetId: matterId, ...l3Patch })
    }

    if (Object.keys(l2Patch).length === 0) {
      const pref = getViewPreference('matter', matterId)
      const after = getMatter(matterId)
      const receipt = recordOperation({
        operationId, kind: 'view_preference', targetType: 'matter', targetId: matterId,
        beforeVersion: current.version, afterVersion: current.version,
        before: { pinned: Boolean(current.userOverrides?.pinned) }, after: { pref }, patch: l3Patch, payloadHash,
        requestId: meta.requestId, callId: meta.callId,
      })
      return { matter: { ...after, pinned: Boolean(pref?.pinned), snoozeUntil: pref?.snoozeUntil ?? after.snoozeUntil }, viewPreference: pref, receipt, revision: revision() }
    }

    const quote = `修订事情(${matterId}): ${JSON.stringify(l2Patch)}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'matter', targetId: matterId })
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        entityUpdates: [{
          targetKind: 'matter',
          targetId: matterId,
          expectedVersion,
          patch: l2Patch,
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
      },
    })
    if (!applied.ok) {
      const v0 = applied.violations?.[0]
      throw Object.assign(new Error(v0?.message || '更新事情失败'), { code: v0?.code || 'UPDATE_FAILED', status: v0?.code === 'VERSION_CONFLICT' ? 409 : 400 })
    }
    const after = getMatter(matterId)
    const pref = getViewPreference('matter', matterId)
    const receipt = recordOperation({
      operationId, kind: 'matter', targetType: 'matter', targetId: matterId,
      beforeVersion: current.version, afterVersion: after.version,
      before: current, after, patch, payloadHash, requestId: meta.requestId, callId: meta.callId,
    })
    return {
      matter: { ...after, pinned: Boolean(pref?.pinned), snoozeUntil: pref?.snoozeUntil ?? after.snoozeUntil },
      receipt,
      revision: revision(),
    }
  }

  function updateDomainDirect(domainId, patch, expectedVersion, operationId, meta = {}) {
    const payloadHash = sha256Hex('updateDomain', domainId, stableStringify(patch))
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { domain: getDomain(domainId), receipt: replayed.receipt, revision: revision(), replayed: true }

    const current = getDomain(domainId)
    if (!current) throw Object.assign(new Error('项目/领域不存在'), { code: 'NOT_FOUND', status: 404 })
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw Object.assign(new Error('项目版本已变更，请刷新后重试'), { code: 'VERSION_CONFLICT', status: 409, details: { current } })
    }
    const quote = `修订项目(${domainId}): ${JSON.stringify(patch)}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'domain', targetId: domainId })
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        entityUpdates: [{
          targetKind: 'domain',
          targetId: domainId,
          expectedVersion,
          patch,
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
      },
    })
    if (!applied.ok) {
      const v0 = applied.violations?.[0]
      throw Object.assign(new Error(v0?.message || '更新项目失败'), { code: v0?.code || 'UPDATE_FAILED', status: v0?.code === 'VERSION_CONFLICT' ? 409 : 400 })
    }
    const after = getDomain(domainId)
    const receipt = recordOperation({
      operationId, kind: 'domain', targetType: 'domain', targetId: domainId,
      beforeVersion: current.version, afterVersion: after.version,
      before: current, after, patch, payloadHash, requestId: meta.requestId, callId: meta.callId,
    })
    return { domain: after, receipt, revision: revision() }
  }

  /** Stage 2 全局状态校准：仅更新未被用户手动锁定的 Matter 状态（绝不覆写 userOverrides.lifecycleStatus）。 */
  function applySynthesisStatusUpdates(updates = []) {
    const applied = []
    if (!Array.isArray(updates) || !updates.length) return applied
    const at = iso()
    withImmediateTx(() => {
      for (const u of updates) {
        const matterId = String(u?.matterId ?? '').trim()
        const status = String(u?.status ?? '').trim()
        if (!matterId || !['active', 'waiting', 'resolved'].includes(status)) continue
        const current = getMatter(matterId)
        if (!current || current.lifecycleStatus === 'archived') continue
        if (current.userOverrides?.lifecycleStatus) continue
        if (current.lifecycleStatus === status) continue
        db.prepare(`
          UPDATE ${assertL2Table('mem_matters')}
          SET lifecycle_status=?, presentation_dirty=1, version=version+1, updated_at=?
          WHERE matter_id=?
        `).run(status, at, matterId)
        applied.push({ matterId, from: current.lifecycleStatus, status, reason: String(u.reason ?? '') })
      }
      if (applied.length) bumpRevision()
    })
    return applied
  }

  /** 0-LLM 原子合并多件重复拆分的事情到目标 Matter（统一经 L1 审计 + applyPlan() 落 L2）。 */
  function mergeMatters({ targetMatterId, sourceMatterIds = [], operationId }) {
    const uniqueSources = [...new Set(sourceMatterIds.map((id) => String(id).trim()).filter((id) => id && id !== targetMatterId))]
    if (!targetMatterId || !uniqueSources.length) {
      throw Object.assign(new Error('至少需要指定 1 个被合并的源事情'), { code: 'INVALID_ARGUMENT', status: 400 })
    }
    const payloadHash = sha256Hex('mergeMatters', targetMatterId, uniqueSources.sort().join(','))
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { matter: getMatter(targetMatterId), mergedIds: uniqueSources, receipt: replayed.receipt, revision: revision(), replayed: true }

    const target = getMatter(targetMatterId)
    if (!target) throw Object.assign(new Error('目标事情不存在'), { code: 'NOT_FOUND', status: 404 })
    const sources = uniqueSources.map((id) => getMatter(id)).filter(Boolean)
    if (!sources.length) throw Object.assign(new Error('待合并的源事情不存在'), { code: 'NOT_FOUND', status: 404 })

    const quote = `合并事情 ${sources.map((s) => s.matterId).join(',')} -> ${targetMatterId}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'matter', targetId: targetMatterId })
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        entityMerges: [{
          targetKind: 'matter',
          targetId: targetMatterId,
          sourceIds: sources.map((s) => s.matterId),
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
      },
    })
    if (!applied.ok) throw new MemoryRuleError('merge_failed', JSON.stringify(applied.violations))
    const after = getMatter(targetMatterId)
    const receipt = recordOperation({
      operationId, kind: 'merge_matters', targetType: 'matter', targetId: targetMatterId,
      beforeVersion: target.version, afterVersion: after.version,
      before: { target, sources: sources.map((s) => ({ id: s.matterId, title: s.title })) },
      after, patch: { sourceMatterIds: sources.map((s) => s.matterId) }, payloadHash,
    })
    return { matter: after, mergedIds: sources.map((s) => s.matterId), receipt, revision: revision() }
  }

  /** 0-LLM 原子合并多个重复项目/领域到目标 Domain（统一经 L1 审计 + applyPlan() 落 L2）。 */
  function mergeDomains({ targetDomainId, sourceDomainIds = [], operationId }) {
    const uniqueSources = [...new Set(sourceDomainIds.map((id) => String(id).trim()).filter((id) => id && id !== targetDomainId))]
    if (!targetDomainId || !uniqueSources.length) {
      throw Object.assign(new Error('至少需要指定 1 个被合并的源领域'), { code: 'INVALID_ARGUMENT', status: 400 })
    }
    const payloadHash = sha256Hex('mergeDomains', targetDomainId, uniqueSources.sort().join(','))
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { domain: getDomain(targetDomainId), mergedIds: uniqueSources, receipt: replayed.receipt, revision: revision(), replayed: true }

    const target = getDomain(targetDomainId)
    if (!target) throw Object.assign(new Error('目标领域不存在'), { code: 'NOT_FOUND', status: 404 })
    const sources = uniqueSources.map((id) => getDomain(id)).filter(Boolean)
    if (!sources.length) throw Object.assign(new Error('待合并的源领域不存在'), { code: 'NOT_FOUND', status: 404 })

    const quote = `合并项目 ${sources.map((s) => s.domainId).join(',')} -> ${targetDomainId}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'domain', targetId: targetDomainId })
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        entityMerges: [{
          targetKind: 'domain',
          targetId: targetDomainId,
          sourceIds: sources.map((s) => s.domainId),
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
      },
    })
    if (!applied.ok) throw new MemoryRuleError('merge_failed', JSON.stringify(applied.violations))
    const after = getDomain(targetDomainId)
    const receipt = recordOperation({
      operationId, kind: 'merge_domains', targetType: 'domain', targetId: targetDomainId,
      beforeVersion: target.version, afterVersion: after.version,
      before: { target, sources: sources.map((s) => ({ id: s.domainId, name: s.name })) },
      after, patch: { sourceDomainIds: sources.map((s) => s.domainId) }, payloadHash,
    })
    return { domain: after, mergedIds: sources.map((s) => s.domainId), receipt, revision: revision() }
  }

  function updatePersonDirect(personId, patch, expectedVersion, operationId, meta = {}) {
    const payloadHash = sha256Hex('updatePerson', personId, stableStringify(patch))
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { person: getPerson(personId), receipt: replayed.receipt, revision: revision(), replayed: true }

    const current = getPerson(personId)
    if (!current) throw Object.assign(new Error('人物不存在'), { code: 'NOT_FOUND', status: 404 })
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw Object.assign(new Error('人物版本已变更，请刷新后重试'), { code: 'VERSION_CONFLICT', status: 409, details: { current } })
    }

    const quote = `校准人物(${personId}): ${JSON.stringify(patch)}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'person', targetId: personId })
    const extraClaims = []
    for (const [attr, field] of [['role', 'role'], ['organization', 'organization'], ['relationship', 'relationship'], ['summary', 'summary']]) {
      if (patch[field] !== undefined && String(patch[field]).trim()) {
        const val = String(patch[field]).trim()
        const claimEvId = appendUserCalibrationEvent(`人物校准(${personId}) ${attr}=${val}`, { operationId: `${operationId}:${attr}`, targetType: 'person', targetId: personId })
        extraClaims.push({
          subjectKind: 'person', subjectId: personId, attribute: attr, claimKind: 'fact',
          value: val, scopeLevel: 'subject',
          evidence: [{ eventId: claimEvId, quote: val, polarity: 'support' }],
        })
      }
    }
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        entityUpdates: [{
          targetKind: 'person',
          targetId: personId,
          expectedVersion,
          patch,
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
        claims: extraClaims,
      },
    })
    if (!applied.ok) {
      const v0 = applied.violations?.[0]
      throw Object.assign(new Error(v0?.message || '更新人物失败'), { code: v0?.code || 'UPDATE_FAILED', status: v0?.code === 'VERSION_CONFLICT' ? 409 : 400 })
    }
    const after = getPerson(personId)
    const receipt = recordOperation({
      operationId, kind: 'person', targetType: 'person', targetId: personId,
      beforeVersion: current.version, afterVersion: after.version,
      before: current, after, patch, payloadHash, requestId: meta.requestId, callId: meta.callId,
    })
    return { person: after, receipt, revision: revision() }
  }

  function calibrateIdentityDirect({ personId, otherId, decision, expectedVersion, expectedOtherVersion, operationId }) {
    if (!['same', 'different'].includes(decision)) throw Object.assign(new Error('decision 必须为 same 或 different'), { code: 'INVALID_ARGUMENT', status: 400 })
    const pair = [personId, otherId].sort()
    const payloadHash = sha256Hex('identity', pair[0], pair[1], decision)
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { person: getPerson(personId), receipt: replayed.receipt, revision: revision(), replayed: true }

    const a = getPerson(personId)
    const b = getPerson(otherId)
    if (!a || !b) throw Object.assign(new Error('人物不存在'), { code: 'NOT_FOUND', status: 404 })
    if (expectedVersion !== undefined && a.version !== expectedVersion) throw Object.assign(new Error('版本冲突'), { code: 'VERSION_CONFLICT', status: 409 })
    if (expectedOtherVersion !== undefined && b.version !== expectedOtherVersion) throw Object.assign(new Error('对方版本冲突'), { code: 'VERSION_CONFLICT', status: 409 })

    const quote = `用户确认 ${a.label}(${a.personId}) 与 ${b.label}(${b.personId}) ${decision === 'same' ? '是同一人' : '不是同一人'}`
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: 'person', targetId: personId })
    const applied = applyPlan({
      actorAuthority: 'user_calibration',
      allowUserOnlyRelations: true,
      plan: {
        relations: [{
          fromKind: 'person', fromId: pair[0], toKind: 'person', toId: pair[1],
          relationKind: decision === 'same' ? 'same_as' : 'not_same_as',
          outcome: quote,
          evidence: [{ eventId: evId, quote, polarity: 'support' }],
        }],
      },
    })
    if (!applied.ok) throw new MemoryRuleError('calibration_failed', JSON.stringify(applied.violations))
    const receipt = recordOperation({
      operationId, kind: 'identity', targetType: 'person', targetId: personId,
      beforeVersion: a.version, afterVersion: a.version,
      before: { pair }, after: { pair, decision }, patch: { otherId, decision }, payloadHash,
    })
    return { person: getPerson(personId), receipt, revision: revision() }
  }

  function upsertUserClaim({
    operationId,
    subjectKind = 'global',
    subjectId = 'global',
    domainId = null,
    attribute,
    claimKind = 'background',
    value,
    condition = null,
    conditionText = null,
    scopeLevel = 'subject',
    validFrom = null,
    validTo = null,
    polarity = 'support',
    meta = {},
  }) {
    const payloadHash = sha256Hex('claim', subjectKind, subjectId, domainId ?? '', attribute, claimKind, stableStringify(value), stableStringify(condition), polarity)
    const replayed = checkIdempotency(operationId, payloadHash)
    if (replayed) return { claim: getClaim(replayed.targetId), receipt: replayed.receipt, revision: revision(), replayed: true }

    const quote = typeof value === 'string' ? value : JSON.stringify(value)
    const evId = appendUserCalibrationEvent(quote, { operationId, targetType: subjectKind, targetId: subjectId })
    const res = applyPlan({
      actorAuthority: 'user_calibration',
      plan: {
        claims: [{
          subjectKind, subjectId, domainId, attribute, claimKind, value,
          condition, conditionText, scopeLevel, validFrom, validTo,
          evidence: [{ eventId: evId, quote, polarity }],
        }],
      },
    })
    if (!res.ok) throw new MemoryRuleError('user_claim_failed', JSON.stringify(res.violations))
    const attrClaims = listClaims({ subjectKind, subjectId }).filter((c) => c.attribute === attribute)
    const latest = attrClaims.find((c) => !isExcluded(c.status)) ?? attrClaims[0]
    const receipt = recordOperation({
      operationId, kind: claimKind, targetType: 'claim', targetId: latest?.claimId ?? subjectId,
      beforeVersion: 0, afterVersion: latest?.version ?? 1,
      before: {}, after: latest ?? {}, patch: { attribute, value, polarity }, payloadHash,
      requestId: meta.requestId, callId: meta.callId,
    })
    return { claim: latest, receipt, revision: revision(), decisions: res.decisions }
  }

  // ------------------------------------------------------------ 紧凑 L2 快照（给 Stage 1 冻结前缀）& 证据链反查

  /**
   * 生成按 ID 稳定排序的紧凑 L2 逻辑快照 + 统一 excluded 清单。
   * 故意不含时钟时间戳，确保同批次多窗口间前缀字节完全一致（Provider Prefix Cache 命中最大化）。
   */
  function compactL2Snapshot({ maxMatters = 40, maxPeople = 60, maxExcluded = 40 } = {}) {
    const domains = listDomains()
      .filter((d) => d.status !== 'archived')
      .map((d) => ({ id: d.domainId, name: d.name, definition: d.definition, aliases: d.aliases }))
    const matters = listMatters({ activeOnly: true })
      .slice(0, maxMatters)
      .map((m) => {
        const claims = listClaims({ subjectKind: 'matter', subjectId: m.matterId })
          .filter((c) => !isExcluded(c.status) || c.status === 'contested')
          .slice(0, 10)
          .map((c) => ({ id: c.claimId, kind: c.claimKind, attr: c.attribute, val: c.value, status: c.status }))
        return {
          id: m.matterId, domainId: m.domainId, title: m.title, summary: m.summary,
          status: m.lifecycleStatus, identityAttrs: m.identityAttrs, claims,
        }
      })
    const canonPeople = buildPersonCanonicalMap(listPeople().filter((p) => p.status !== 'archived'), listRelations({ relationKind: 'same_as' }).concat(listRelations({ relationKind: 'not_same_as' })))
    const people = canonPeople.list.slice(0, maxPeople).map((p) => ({
      id: p.personId, label: p.label, aliases: p.aliases, status: p.status, scope: p.sourceScope,
    }))
    const globalRules = listClaims({ subjectKind: 'global' })
      .filter((c) => !isExcluded(c.status) && isDirectiveClaimKind(c.claimKind))
      .slice(0, 20)
      .map((c) => ({ id: c.claimId, kind: c.claimKind, attr: c.attribute, val: c.value, condition: c.condition }))
    const excluded = listExcludedClaims(maxExcluded)
    return { domains, matters, people, globalRules, excluded }
  }

  /** 沿 mem_evidence 原文引文反查 L2 对象。 */
  function findByEvidence(query, limit = 20) {
    const q = String(query ?? '').trim()
    if (!q) return []
    const tokens = q.split(/[\s,，。；;、]+/).filter((t) => t.length >= 2).slice(0, 8)
    if (!tokens.length) return []
    const hits = new Map()
    for (const tok of tokens) {
      const like = `%${tok.replace(/[%_\\]/g, '\\$&')}%`
      const rows = db.prepare(`
        SELECT v.owner_kind, v.owner_id, v.event_id, v.quote, e.authority
        FROM mem_evidence v
        JOIN episodic_events e ON e.event_id = v.event_id
        WHERE v.quote LIKE ? ESCAPE '\\'
        LIMIT ?
      `).all(like, limit)
      for (const r of rows) {
        const subject = evidenceOwnerSubject(r.owner_kind, r.owner_id)
        if (!subject) continue
        const key = `${subject.subjectKind}:${subject.subjectId}`
        if (!hits.has(key)) {
          hits.set(key, { ...subject, matchedQuote: r.quote.slice(0, 200), eventId: r.event_id, authority: r.authority, ownerKind: r.owner_kind, ownerId: r.owner_id })
        }
      }
    }
    return [...hits.values()].slice(0, limit)
  }

  /** 0-LLM 确定性组装单个 Matter 完整档案（供工作台详情与主会话工具共用）。 */
  function getMatterDossier(matterId, { nowMs = now() } = {}) {
    const matter = getMatter(matterId)
    if (!matter) return null
    const domainsById = new Map(listDomains().map((d) => [d.domainId, d]))
    const domain = matter.domainId ? (domainsById.get(matter.domainId) ?? null) : null
    const allMattersById = new Map(listMatters({ activeOnly: false }).map((m) => [m.matterId, m]))
    const allPeople = listPeople()
    const idRels = listRelations({ relationKind: 'same_as' }).concat(listRelations({ relationKind: 'not_same_as' }))
    const canonPeople = buildPersonCanonicalMap(allPeople, idRels)

    const rawRelations = db.prepare(`
      SELECT * FROM mem_relations
      WHERE status != 'archived' AND ((from_kind='matter' AND from_id=?) OR (to_kind='matter' AND to_id=?))
      ORDER BY created_at ASC
    `).all(matterId, matterId).map(mapRelation).map((r) => ({
      ...r,
      evidence: evidenceForOwner('relation', r.relationId),
    }))

    const allClaims = listClaims({ subjectKind: 'matter', subjectId: matterId }).map((c) => ({
      ...c,
      evidence: evidenceForOwner('claim', c.claimId),
      conditionEval: c.condition ? evaluateCondition(c.condition, { nowMs, domainIds: domain ? [domain.domainId] : [], matterIds: [matterId], skipPredicateMatch: true }) : { verdict: 'satisfied', reason: '无额外条件' },
    }))
    const matterEvidence = evidenceForOwner('matter', matterId)
    const allEvidenceIds = [...new Set([
      ...matterEvidence.map((e) => e.eventId),
      ...allClaims.flatMap((c) => c.evidence.map((e) => e.eventId)),
      ...rawRelations.flatMap((r) => [...r.evidence.map((e) => e.eventId), ...(r.supportIds ?? [])]),
    ])]

    // 映射 eventId -> episodeIds，让每条证据、断言、关系都能精确落到发展脉络的关键节点
    const episodeIdsByEvent = new Map()
    const epEventRows = allEvidenceIds.length
      ? db.prepare(`
          SELECT episode_id, event_id FROM episode_events
          WHERE event_id IN (${allEvidenceIds.map(() => '?').join(',')})
        `).all(...allEvidenceIds)
      : []
    for (const row of epEventRows) {
      if (!episodeIdsByEvent.has(row.event_id)) episodeIdsByEvent.set(row.event_id, [])
      episodeIdsByEvent.get(row.event_id).push(row.episode_id)
    }

    const enrichEvidenceItem = (e) => {
      const epIds = episodeIdsByEvent.get(e.eventId) ?? []
      return { ...e, episodeId: epIds[0] ?? null, episodeIds: epIds }
    }
    const enrichedClaims = allClaims.map((c) => ({
      ...c,
      evidence: c.evidence.map(enrichEvidenceItem),
    }))
    const evidenceEvents = allEvidenceIds
      .map((id) => getEvent(id))
      .filter(Boolean)
      .map((ev) => {
        const epIds = episodeIdsByEvent.get(ev.eventId) ?? []
        return { ...ev, episodeId: epIds[0] ?? null, episodeIds: epIds }
      })
      .sort((a, b) => String(a.occurredAt ?? a.recordedAt ?? '').localeCompare(String(b.occurredAt ?? b.recordedAt ?? '')) || (a.sourceSeq - b.sourceSeq))

    const sourceIds = [...new Set(evidenceEvents.map((e) => e.sourceId))]
    const sources = sourceIds.map((id) => getSource(id)).filter(Boolean)
    const sourcesById = new Map(sources.map((s) => [s.id, s]))

    const episodeIdSet = [...new Set(epEventRows.map((r) => r.episode_id))]
    const rawEpisodes = episodeIdSet.length
      ? db.prepare(`
          SELECT * FROM episodes
          WHERE episode_id IN (${episodeIdSet.map(() => '?').join(',')})
          ORDER BY COALESCE(started_at, created_at) ASC
        `).all(...episodeIdSet).map(mapEpisode)
      : []

    const resolveEndpoint = (kind, id) => {
      if (kind === 'matter') {
        const m = allMattersById.get(id)
        return { kind, id, label: m?.title ?? id, status: m?.lifecycleStatus ?? null, domainId: m?.domainId ?? null, domainName: m?.domainId ? (domainsById.get(m.domainId)?.name ?? null) : null }
      }
      if (kind === 'domain') {
        const d = domainsById.get(id)
        return { kind, id, label: d?.name ?? id, status: d?.status ?? null }
      }
      if (kind === 'person') {
        const p = canonPeople.byId.get(id)
        return { kind, id: p?.personId ?? id, label: p?.label ?? id, status: p?.status ?? null }
      }
      return { kind, id, label: id, status: null }
    }

    const relations = rawRelations.map((r) => {
      const from = resolveEndpoint(r.fromKind, r.fromId)
      const to = resolveEndpoint(r.toKind, r.toId)
      const direction = (r.fromKind === 'matter' && r.fromId === matterId) ? 'outgoing' : 'incoming'
      const other = direction === 'outgoing' ? to : from
      const relEvidence = r.evidence.map(enrichEvidenceItem)
      const relEpisodeIds = [...new Set([
        ...relEvidence.flatMap((e) => e.episodeIds),
        ...(r.supportIds ?? []).flatMap((evId) => episodeIdsByEvent.get(evId) ?? []),
      ])]
      return {
        ...r,
        fromId: from.id,
        toId: to.id,
        fromLabel: from.label,
        fromStatus: from.status,
        toLabel: to.label,
        toStatus: to.status,
        direction,
        otherKind: other.kind,
        otherId: other.id,
        otherLabel: other.label,
        otherStatus: other.status,
        evidence: relEvidence,
        episodeIds: relEpisodeIds,
      }
    })

    // 统计每个 Episode 内同场演进的其他事情（关联事件）与涉及人物（节点实体）
    const coMattersByEpisode = new Map()
    const episodePeopleByEpisode = new Map()
    if (episodeIdSet.length) {
      const epPlaceholders = episodeIdSet.map(() => '?').join(',')
      const coMatterRows = db.prepare(`
        SELECT DISTINCT ee.episode_id, m.matter_id, m.title, m.lifecycle_status, m.domain_id, m.summary, m.updated_at
        FROM episode_events ee
        JOIN mem_evidence me ON me.event_id = ee.event_id
        LEFT JOIN mem_claims mc ON me.owner_kind = 'claim' AND me.owner_id = mc.claim_id
        JOIN mem_matters m ON (
          (me.owner_kind = 'matter' AND me.owner_id = m.matter_id)
          OR (mc.subject_kind = 'matter' AND mc.subject_id = m.matter_id)
        )
        WHERE ee.episode_id IN (${epPlaceholders}) AND m.matter_id != ? AND m.lifecycle_status != 'archived'
        ORDER BY m.updated_at DESC
      `).all(...episodeIdSet, matterId)
      for (const row of coMatterRows) {
        if (!coMattersByEpisode.has(row.episode_id)) coMattersByEpisode.set(row.episode_id, [])
        const list = coMattersByEpisode.get(row.episode_id)
        if (!list.some((x) => x.matterId === row.matter_id)) {
          list.push({
            matterId: row.matter_id,
            id: row.matter_id,
            title: row.title,
            lifecycleStatus: row.lifecycle_status,
            domainId: row.domain_id,
            domainName: row.domain_id ? (domainsById.get(row.domain_id)?.name ?? null) : null,
            summary: row.summary,
            updatedAt: row.updated_at,
          })
        }
      }

      const epPersonRows = db.prepare(`
        SELECT DISTINCT ee.episode_id, me.owner_id AS person_id
        FROM episode_events ee
        JOIN mem_evidence me ON me.event_id = ee.event_id
        WHERE ee.episode_id IN (${epPlaceholders}) AND me.owner_kind = 'person'
      `).all(...episodeIdSet)
      for (const row of epPersonRows) {
        const canon = canonPeople.byId.get(row.person_id)
        if (!canon || canon.status === 'archived') continue
        if (!episodePeopleByEpisode.has(row.episode_id)) episodePeopleByEpisode.set(row.episode_id, new Map())
        episodePeopleByEpisode.get(row.episode_id).set(canon.personId, canon)
      }
    }

    // 汇总人物与角色关系、出现节点
    const personRoles = new Map()
    const personEpisodeIds = new Map()
    const addPersonLink = (canonPerson, { role = null, episodeIds = [] } = {}) => {
      if (!canonPerson || canonPerson.status === 'archived') return
      const pid = canonPerson.personId
      if (!personRoles.has(pid)) personRoles.set(pid, new Set())
      if (role) personRoles.get(pid).add(role)
      if (!personEpisodeIds.has(pid)) personEpisodeIds.set(pid, new Set())
      for (const epId of episodeIds) {
        personEpisodeIds.get(pid).add(epId)
        if (!episodePeopleByEpisode.has(epId)) episodePeopleByEpisode.set(epId, new Map())
        episodePeopleByEpisode.get(epId).set(pid, canonPerson)
      }
    }
    for (const r of relations) {
      if (r.fromKind === 'person') addPersonLink(canonPeople.byId.get(r.fromId), { role: r.relationKind, episodeIds: r.episodeIds })
      if (r.toKind === 'person') addPersonLink(canonPeople.byId.get(r.toId), { role: r.relationKind, episodeIds: r.episodeIds })
    }
    for (const [epId, pMap] of episodePeopleByEpisode.entries()) {
      for (const canon of pMap.values()) addPersonLink(canon, { episodeIds: [epId] })
    }
    const people = [...personRoles.keys()]
      .map((pid) => {
        const canon = canonPeople.byId.get(pid)
        if (!canon) return null
        const pClaims = listClaims({ subjectKind: 'person', subjectId: pid }).filter((c) => !isExcluded(c.status))
        const bio = pClaims.slice(0, 2).map((c) => `${c.attribute}: ${typeof c.value === 'string' ? c.value : JSON.stringify(c.value)}`).join('；')
        return {
          ...canon,
          relationKinds: [...(personRoles.get(pid) ?? [])],
          episodeIds: [...(personEpisodeIds.get(pid) ?? [])],
          bio,
        }
      })
      .filter(Boolean)

    const episodes = rawEpisodes.map((ep) => {
      const src = sourcesById.get(ep.sourceId)
      const cwd = src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''
      const epPeople = [...(episodePeopleByEpisode.get(ep.episodeId)?.values() ?? [])].map((p) => ({
        personId: p.personId,
        label: p.label,
        relationKinds: [...(personRoles.get(p.personId) ?? [])],
      }))
      return {
        ...ep,
        sourceTitle: src?.title ?? ep.title ?? ep.sourceId,
        sourceKind: src?.kind ?? ep.episodeKind,
        cwd,
        coMatters: coMattersByEpisode.get(ep.episodeId) ?? [],
        people: epPeople,
      }
    })

    // 汇总事情级关联事项：显式关系 > 同场经历共现 > 同项目相关事项
    const relatedMap = new Map()
    const upsertRelatedMatter = (m, patch) => {
      if (!m || m.matterId === matterId || m.lifecycleStatus === 'archived') return
      const existing = relatedMap.get(m.matterId) ?? {
        matterId: m.matterId,
        id: m.matterId,
        title: m.title,
        lifecycleStatus: m.lifecycleStatus,
        domainId: m.domainId ?? null,
        domainName: m.domainName ?? (m.domainId ? (domainsById.get(m.domainId)?.name ?? null) : null),
        summary: m.summary ?? '',
        updatedAt: m.updatedAt ?? null,
        linkKinds: [],
        relations: [],
        sharedEpisodeIds: [],
      }
      if (patch.linkKind && !existing.linkKinds.includes(patch.linkKind)) existing.linkKinds.push(patch.linkKind)
      if (patch.relation && !existing.relations.some((x) => x.relationId === patch.relation.relationId)) {
        existing.relations.push(patch.relation)
      }
      if (patch.episodeId && !existing.sharedEpisodeIds.includes(patch.episodeId)) {
        existing.sharedEpisodeIds.push(patch.episodeId)
      }
      relatedMap.set(m.matterId, existing)
    }
    for (const r of relations) {
      if (r.otherKind === 'matter') {
        const m = allMattersById.get(r.otherId)
        if (m) {
          upsertRelatedMatter(m, {
            linkKind: 'relation',
            relation: { relationId: r.relationId, relationKind: r.relationKind, direction: r.direction, outcome: r.outcome, conditionText: r.conditionText },
          })
        }
      }
    }
    for (const ep of episodes) {
      for (const cm of ep.coMatters) {
        upsertRelatedMatter(cm, { linkKind: 'shared_episode', episodeId: ep.episodeId })
      }
    }
    if (domain) {
      const sameDomain = [...allMattersById.values()]
        .filter((m) => m.matterId !== matterId && m.domainId === domain.domainId && m.lifecycleStatus !== 'archived')
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, 6)
      for (const sm of sameDomain) {
        upsertRelatedMatter(sm, { linkKind: 'same_domain' })
      }
    }
    const linkScore = (x) => (x.linkKinds.includes('relation') ? 300 : 0) + (x.sharedEpisodeIds.length * 40) + (x.linkKinds.includes('same_domain') ? 10 : 0)
    const relatedMatters = [...relatedMap.values()]
      .map((x) => ({ ...x, sharedEpisodeCount: x.sharedEpisodeIds.length }))
      .sort((a, b) => linkScore(b) - linkScore(a) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))

    const activeClaims = enrichedClaims.filter((c) => !isExcluded(c.status) && c.conditionEval.verdict === 'satisfied')
    const contestedClaims = enrichedClaims.filter((c) => c.status === 'contested')
    const excludedClaims = enrichedClaims.filter((c) => isExcluded(c.status) || c.conditionEval.verdict !== 'satisfied')

    return {
      matter,
      domain,
      people,
      activeClaims,
      contestedClaims,
      excludedClaims,
      relations,
      relatedMatters,
      episodes,
      evidence: evidenceEvents,
      sources,
      operations: db.prepare(`SELECT * FROM operations WHERE target_id = ? ORDER BY created_at ASC`).all(matterId).map((r) => ({
        operationId: r.operation_id, kind: r.kind, patch: parseJson(r.patch_json, {}), createdAt: r.created_at,
      })),
    }
  }

  function canonicalPeople() {
    const allPeople = listPeople().filter((p) => p.status !== 'archived')
    const idRels = listRelations({ relationKind: 'same_as' }).concat(listRelations({ relationKind: 'not_same_as' }))
    return buildPersonCanonicalMap(allPeople, idRels)
  }

  /**
   * 从不可变 L1 账本安全重建 L2 语义模型与 L3 关注快照（「数据重新梳理」）：
   *  - 严守 L1 append-only 不变量：绝不修改或删除 episodic_events / sources / state / requests / llm_usage_ledger；
   *  - 保留已有全局用户校准看法/规则（calibration:user）；
   *  - 清空派生 L2/L3 与旧 episodes，按当前噪声过滤与工作块边界规则重新切分，并按真实发生时间正序入队 Stage 1。
   */
  function resetDerivedMemoryForRebuild({
    excludeSourceIds = [],
    idleMinutes = null,
    assistantWorkspacePath = '',
    analysisWorkspacePath = '',
  } = {}) {
    const cfg = settings()
    const bind = binding()
    const analysisSession = getMeta('analysis_session', null)
    const idleMs = Math.max(1, Number(idleMinutes ?? cfg.sessionIdleMinutes ?? 15)) * 60_000
    const pathOpts = { resolveReal: true, logger }
    const assistantRoot = normalizePathForCompare(assistantWorkspacePath, pathOpts)
    const analysisRoot = normalizePathForCompare(analysisWorkspacePath || analysisSession?.cwd || '', pathOpts)
    const excludedSet = new Set([
      'calibration:user',
      'workbench:input',
      ...(bind?.sessionId ? [`session:${bind.sessionId}`] : []),
      ...(analysisSession?.sessionId ? [`session:${analysisSession.sessionId}`] : []),
      ...(Array.isArray(excludeSourceIds) ? excludeSourceIds.map(String) : []),
    ])

    // 保留全局 user_calibration 看法/规则（如用户手工添加的立场与全局准则）
    const preservedGlobalCalibrations = db.prepare(`
      SELECT c.*, e.event_id, e.quote, e.polarity
      FROM mem_claims c
      JOIN mem_evidence e ON e.owner_kind = 'claim' AND e.owner_id = c.claim_id
      JOIN episodic_events ev ON ev.event_id = e.event_id
      WHERE c.subject_kind = 'global' AND c.status NOT IN ('superseded','negated','expired')
        AND ev.authority = 'user_calibration'
    `).all()

    const pendingEnqueue = []
    let sourcesProcessed = 0
    let excludedSources = 0
    let episodesCreated = 0
    let skippedTrivial = 0

    withImmediateTx(() => {
      db.prepare(`DELETE FROM ${assertL2Table('mem_evidence')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_claims')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_relations')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_matters')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_people')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_domains')}`).run()
      db.prepare(`DELETE FROM ${assertL2Table('mem_batches')}`).run()
      db.prepare('DELETE FROM attention_snapshots').run()
      db.prepare('DELETE FROM matter_presentations').run()
      db.prepare('DELETE FROM episode_events').run()
      db.prepare('DELETE FROM episodes').run()
      db.prepare(`DELETE FROM mem_tasks WHERE type = 'episode_digest'`).run()

      const at = iso()
      const insEpisode = db.prepare(`
        INSERT INTO episodes(
          episode_id, source_id, source_version, from_seq, to_seq, episode_kind, status,
          title, summary, content_hash, started_at, ended_at, metadata_json, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `)
      const insEpEvent = db.prepare('INSERT OR IGNORE INTO episode_events(episode_id, event_id, position) VALUES (?,?,?)')

      const allSources = listSources()
      for (const src of allSources) {
        if (excludedSet.has(src.id) || src.kind === 'calibration' || src.kind === 'workbench_input') {
          excludedSources += 1
          continue
        }
        const cwd = normalizePathForCompare(src.metadata?.cwd, pathOpts)
        if (src.kind === 'session' && cwd) {
          if (
            (assistantRoot && isPathInside(cwd, assistantRoot, pathOpts))
            || basenameForDisplay(cwd) === HIDDEN_ASSISTANT_DIR_NAME
            || cwd.includes(`/${HIDDEN_ASSISTANT_DIR_NAME}/`)
            || (analysisRoot && isPathInside(cwd, analysisRoot, pathOpts))
            || basenameForDisplay(cwd) === HIDDEN_ANALYSIS_DIR_NAME
            || cwd.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`)
            || basenameForDisplay(cwd) === HIDDEN_ROUTINE_DIR_NAME
            || cwd.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`)
          ) {
            excludedSources += 1
            continue
          }
        }
        const rawEvents = listSourceEvents(src.id, { version: src.version })
          .filter((e) => !e.excludeFromModel && Number.isFinite(e.sourceSeq))
        if (!rawEvents.length) continue
        sourcesProcessed += 1

        if (src.kind === 'recording') {
          const cleanRec = rawEvents.filter((e) => String(e.content ?? '').trim())
          if (!cleanRec.length) continue
          const fromSeq = Number(cleanRec[0].sourceSeq)
          const toSeq = Number(cleanRec[cleanRec.length - 1].sourceSeq)
          const eventIds = cleanRec.map((e) => e.eventId)
          const episodeId = `ep:${sha256Hex(src.id, src.version, fromSeq, toSeq).slice(0, 16)}`
          const contentHash = sha256Hex(src.id, src.version, fromSeq, toSeq, ...eventIds).slice(0, 24)
          const startedAt = cleanRec[0].occurredAt ?? src.occurredAt ?? at
          const endedAt = cleanRec[cleanRec.length - 1].occurredAt ?? startedAt
          insEpisode.run(
            episodeId, src.id, Number(src.version), fromSeq, toSeq, 'meeting', 'settled',
            src.title, null, contentHash, startedAt, endedAt, JSON.stringify({ rebuild: true }), at, at,
          )
          eventIds.forEach((eid, idx) => insEpEvent.run(episodeId, eid, idx))
          episodesCreated += 1
          pendingEnqueue.push({ sourceId: src.id, episodeId, episodeKind: 'meeting', startedAt })
          continue
        }

        // 会话来源：先剔除纯框架噪音事件，再按静默间隙与用户新轮次切分连贯工作块（用户发言 + 助手交付同块）
        const cleanEvents = rawEvents.filter((e) => stripHarnessNoise(e.content ?? '').trim().length > 0)
        if (!cleanEvents.length) continue
        const blocks = []
        let cur = []
        let lastMs = null
        for (const ev of cleanEvents) {
          const t = Date.parse(ev.occurredAt ?? '')
          const isUser = ev.authority !== 'assistant_statement'
          if (cur.length > 0 && isUser && Number.isFinite(t) && lastMs !== null && (t - lastMs) >= idleMs) {
            blocks.push(cur)
            cur = []
          }
          cur.push(ev)
          if (Number.isFinite(t)) lastMs = t
        }
        if (cur.length > 0) blocks.push(cur)

        let hadSubstantiveBlock = false
        for (const block of blocks) {
          const condensed = condenseSessionEvents(block, { allowAssistantOnly: hadSubstantiveBlock })
          const fromSeq = Number(block[0].sourceSeq)
          const toSeq = Number(block[block.length - 1].sourceSeq)
          const eventIds = block.map((e) => e.eventId)
          const episodeId = `ep:${sha256Hex(src.id, src.version, fromSeq, toSeq).slice(0, 16)}`
          const contentHash = sha256Hex(src.id, src.version, fromSeq, toSeq, ...eventIds).slice(0, 24)
          const times = block.map((e) => e.occurredAt).filter(Boolean).sort()
          const startedAt = times[0] ?? src.occurredAt ?? at
          const endedAt = times[times.length - 1] ?? startedAt
          const episodeKind = condensed.trivial ? 'routine_chat' : 'work_session'
          const status = condensed.trivial ? 'skipped_trivial' : 'settled'
          const summary = condensed.trivial ? '常规简短交互或纯工具过程，无新增事情变更' : null
          insEpisode.run(
            episodeId, src.id, Number(src.version), fromSeq, toSeq, episodeKind, status,
            src.title, summary, contentHash, startedAt, endedAt,
            JSON.stringify({ rebuild: true, condenseStats: condensed.stats }), at, at,
          )
          eventIds.forEach((eid, idx) => insEpEvent.run(episodeId, eid, idx))
          episodesCreated += 1
          if (condensed.trivial) {
            skippedTrivial += 1
          } else {
            hadSubstantiveBlock = true
            pendingEnqueue.push({ sourceId: src.id, episodeId, episodeKind, startedAt })
          }
        }
      }

      // 严格按发生时间正序入队 Stage 1，让事件脉络按真实时间轴自然生长
      pendingEnqueue.sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')) || a.episodeId.localeCompare(b.episodeId))
      for (const item of pendingEnqueue) {
        enqueueTaskInner({
          type: 'episode_digest',
          sourceId: item.sourceId,
          episodeId: item.episodeId,
          payload: { sourceId: item.sourceId, episodeId: item.episodeId, episodeKind: item.episodeKind, rebuild: true },
        })
      }
      bumpRevision()
    })

    // 恢复已保存的全局用户校准看法/规则
    if (preservedGlobalCalibrations.length) {
      const byClaimId = new Map()
      for (const row of preservedGlobalCalibrations) {
        if (!byClaimId.has(row.claim_id)) {
          byClaimId.set(row.claim_id, {
            subjectKind: 'global',
            subjectId: 'global',
            attribute: row.attribute,
            claimKind: row.claim_kind,
            value: parseJson(row.value_json, row.value_json),
            scopeLevel: row.scope_level || 'global',
            condition: parseJson(row.condition_json, null),
            conditionText: row.condition_text ?? null,
            observedAt: row.observed_at,
            validFrom: row.valid_from ?? null,
            validTo: row.valid_to ?? null,
            evidence: [],
          })
        }
        byClaimId.get(row.claim_id).evidence.push({
          eventId: row.event_id,
          quote: row.quote,
          polarity: row.polarity || 'support',
        })
      }
      applyPlan({
        actorAuthority: 'user_calibration',
        plan: { claims: [...byClaimId.values()] },
      })
    }

    return {
      sourcesProcessed,
      excludedSources,
      episodesCreated,
      queuedForDigest: pendingEnqueue.length,
      skippedTrivial,
      preservedGlobalCalibrations: preservedGlobalCalibrations.length,
    }
  }

  // ------------------------------------------------------------ L3 快照 / 简报 / 请求 / 通知 / 用量账本

  function saveAttentionSnapshot({ inputFingerprint, payload, excludedSummary = [] }) {
    const snapshotId = `att:${randomUUID().slice(0, 16)}`
    const at = iso()
    withImmediateTx(() => {
      db.prepare(`INSERT INTO attention_snapshots(snapshot_id, input_fingerprint, payload_json, excluded_summary_json, created_at) VALUES (?,?,?,?,?)`)
        .run(snapshotId, inputFingerprint, JSON.stringify(payload), JSON.stringify(excludedSummary), at)
      db.prepare('UPDATE mem_matters SET synthesis_dirty = 0 WHERE synthesis_dirty = 1').run()
      bumpRevision()
    })
    return latestAttentionSnapshot()
  }

  function latestAttentionSnapshot() {
    const row = db.prepare('SELECT * FROM attention_snapshots ORDER BY created_at DESC LIMIT 1').get()
    if (!row) return null
    return {
      snapshotId: row.snapshot_id,
      inputFingerprint: row.input_fingerprint,
      payload: parseJson(row.payload_json, {}),
      excludedSummary: parseJson(row.excluded_summary_json, []),
      createdAt: row.created_at,
    }
  }

  function saveMatterPresentation(matterId, { fingerprint, payload }) {
    const at = iso()
    withImmediateTx(() => {
      db.prepare(`
        INSERT INTO matter_presentations(matter_id, fingerprint, payload_json, created_at) VALUES (?,?,?,?)
        ON CONFLICT(matter_id) DO UPDATE SET fingerprint=excluded.fingerprint, payload_json=excluded.payload_json, created_at=excluded.created_at
      `).run(matterId, fingerprint, JSON.stringify(payload), at)
      db.prepare('UPDATE mem_matters SET presentation_dirty = 0 WHERE matter_id = ?').run(matterId)
      bumpRevision()
    })
    return getMatterPresentation(matterId)
  }

  function getMatterPresentation(matterId) {
    const row = db.prepare('SELECT * FROM matter_presentations WHERE matter_id = ?').get(matterId)
    if (!row) return null
    return { matterId: row.matter_id, fingerprint: row.fingerprint, payload: parseJson(row.payload_json, {}), createdAt: row.created_at }
  }

  function saveBrief({ id, slot, day, mode, inputHash = '', content, payload = {} }) {
    const briefId = id || `brief:${day}:${slot}:${randomUUID().slice(0, 8)}`
    const at = iso()
    db.prepare(`
      INSERT INTO briefs(id, slot, day, mode, input_hash, content, payload_json, created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET content=excluded.content, payload_json=excluded.payload_json, created_at=excluded.created_at
    `).run(briefId, slot, day, mode, inputHash, content, JSON.stringify(payload), at)
    bumpRevision()
    return { id: briefId, slot, day, mode, inputHash, content, payload, createdAt: at }
  }

  function listBriefs(limit = 30) {
    return db.prepare('SELECT * FROM briefs ORDER BY created_at DESC LIMIT ?').all(limit).map((r) => ({
      id: r.id, slot: r.slot, day: r.day, mode: r.mode, inputHash: r.input_hash,
      content: r.content, payload: parseJson(r.payload_json, {}), createdAt: r.created_at,
    }))
  }

  function saveRequest(req) {
    const at = req.createdAt ?? iso()
    db.prepare(`
      INSERT INTO requests(id, session_id, status, created_at, updated_at, payload_json) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, payload_json=excluded.payload_json
    `).run(req.id, req.sessionId ?? null, req.status, at, req.updatedAt ?? at, JSON.stringify(req))
    bumpRevision()
    return req
  }

  function getRequest(id) {
    const row = db.prepare('SELECT payload_json FROM requests WHERE id = ?').get(id)
    return row ? parseJson(row.payload_json, null) : null
  }

  function updateRequest(id, patch) {
    const current = getRequest(id)
    if (!current) throw Object.assign(new Error('请求不存在'), { code: 'REQUEST_NOT_FOUND', status: 404 })
    return saveRequest({ ...current, ...patch, updatedAt: patch.updatedAt ?? iso() })
  }

  function listRequests(limit = 100) {
    return db.prepare('SELECT payload_json FROM requests ORDER BY updated_at DESC LIMIT ?').all(limit).map((r) => parseJson(r.payload_json, null)).filter(Boolean)
  }

  function putNotice(notice) {
    db.prepare(`INSERT OR REPLACE INTO notices(id, created_at, payload_json) VALUES (?,?,?)`)
      .run(notice.id, notice.createdAt ?? iso(), JSON.stringify(notice))
    bumpRevision()
    return notice
  }

  function listNotices(limit = 50) {
    return db.prepare('SELECT payload_json FROM notices ORDER BY created_at DESC LIMIT ?').all(limit).map((r) => parseJson(r.payload_json, null)).filter(Boolean)
  }

  function appendInteraction(record) {
    const id = record.id || `int:${randomUUID().slice(0, 16)}`
    const at = record.createdAt ?? iso()
    db.prepare(`
      INSERT OR IGNORE INTO workbench_interactions(id, kind, target_type, target_id, origin, created_at, payload_json)
      VALUES (?,?,?,?,?,?,?)
    `).run(id, record.kind, record.targetType ?? 'workbench', record.targetId ?? null, record.origin ?? 'user', at, JSON.stringify(record))
    return { ...record, id, createdAt: at }
  }

  function listInteractions({ since = null, until = null, kinds = null, limit = 500 } = {}) {
    const where = []
    const args = []
    if (since) { where.push('created_at >= ?'); args.push(since) }
    if (until) { where.push('created_at < ?'); args.push(until) }
    if (Array.isArray(kinds) && kinds.length) {
      where.push(`kind IN (${kinds.map(() => '?').join(',')})`)
      args.push(...kinds)
    }
    const sql = `SELECT * FROM workbench_interactions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, seq ASC LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(5000, Number(limit) || 500))).map((r) => ({
      seq: r.seq,
      id: r.id,
      kind: r.kind,
      targetType: r.target_type,
      targetId: r.target_id,
      origin: r.origin,
      createdAt: r.created_at,
      payload: parseJson(r.payload_json, {}),
    }))
  }

  // ------------------------------------------------------------ RSI 元数据 CRUD（独立于业务 mem_*）

  function mapRsiWorkUnit(row) {
    if (!row) return null
    return {
      unitId: row.unit_id,
      day: row.day,
      sourceId: row.source_id,
      episodeId: row.episode_id,
      matterId: row.matter_id,
      unitKey: row.unit_key,
      summary: row.summary,
      intentType: row.intent_type,
      origin: row.origin,
      delegability: row.delegability,
      handoffId: row.handoff_id,
      proposalId: row.proposal_id,
      outcome: row.outcome,
      effective: row.effective === null || row.effective === undefined ? null : Boolean(row.effective),
      metadata: parseJson(row.metadata_json, {}),
      occurredAt: row.occurred_at,
      updatedAt: row.updated_at,
    }
  }

  function upsertRsiWorkUnit(unit) {
    const unitId = String(unit.unitId || `wu:${randomUUID().slice(0, 16)}`)
    const at = iso()
    const occurredAt = unit.occurredAt ?? at
    const day = unit.day || String(occurredAt).slice(0, 10)
    const existing = db.prepare('SELECT * FROM rsi_work_units WHERE unit_id = ?').get(unitId)
    const effectiveVal = unit.effective === undefined
      ? (existing ? existing.effective : null)
      : (unit.effective === null ? null : (unit.effective ? 1 : 0))
    db.prepare(`
      INSERT INTO rsi_work_units(
        unit_id, day, source_id, episode_id, matter_id, unit_key, summary,
        intent_type, origin, delegability, handoff_id, proposal_id, outcome,
        effective, metadata_json, occurred_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(unit_id) DO UPDATE SET
        matter_id = COALESCE(excluded.matter_id, rsi_work_units.matter_id),
        summary = excluded.summary,
        intent_type = excluded.intent_type,
        origin = excluded.origin,
        delegability = excluded.delegability,
        handoff_id = COALESCE(excluded.handoff_id, rsi_work_units.handoff_id),
        proposal_id = COALESCE(excluded.proposal_id, rsi_work_units.proposal_id),
        outcome = excluded.outcome,
        effective = excluded.effective,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      unitId,
      day,
      unit.sourceId ?? existing?.source_id ?? null,
      unit.episodeId ?? existing?.episode_id ?? null,
      unit.matterId ?? existing?.matter_id ?? null,
      String(unit.unitKey || unitId).slice(0, 160),
      String(unit.summary || '').slice(0, 400),
      unit.intentType === 'continuation' ? 'continuation' : 'new_task',
      ['assistant_direct', 'assistant_handoff', 'user_manual'].includes(unit.origin) ? unit.origin : 'user_manual',
      unit.delegability === 'direct_exploration' ? 'direct_exploration' : 'delegable',
      unit.handoffId ?? existing?.handoff_id ?? null,
      unit.proposalId ?? existing?.proposal_id ?? null,
      ['completed', 'in_progress', 'reworked', 'abandoned'].includes(unit.outcome) ? unit.outcome : 'in_progress',
      effectiveVal,
      JSON.stringify(unit.metadata ?? parseJson(existing?.metadata_json, {})),
      occurredAt,
      at,
    )
    return mapRsiWorkUnit(db.prepare('SELECT * FROM rsi_work_units WHERE unit_id = ?').get(unitId))
  }

  function updateRsiWorkUnit(unitId, patch = {}) {
    const existing = db.prepare('SELECT * FROM rsi_work_units WHERE unit_id = ?').get(unitId)
    if (!existing) return null
    const nextOutcome = patch.outcome !== undefined ? patch.outcome : existing.outcome
    const nextEffective = patch.effective === undefined
      ? existing.effective
      : (patch.effective === null ? null : (patch.effective ? 1 : 0))
    const nextMeta = patch.metadata !== undefined
      ? { ...parseJson(existing.metadata_json, {}), ...patch.metadata }
      : parseJson(existing.metadata_json, {})
    db.prepare(`
      UPDATE rsi_work_units SET outcome = ?, effective = ?, metadata_json = ?, updated_at = ? WHERE unit_id = ?
    `).run(nextOutcome, nextEffective, JSON.stringify(nextMeta), iso(), unitId)
    return mapRsiWorkUnit(db.prepare('SELECT * FROM rsi_work_units WHERE unit_id = ?').get(unitId))
  }

  function listRsiWorkUnits({ since = null, until = null, day = null, origin = null, delegability = null, proposalId = null, handoffId = null, limit = 500 } = {}) {
    const where = []
    const args = []
    if (since) { where.push('occurred_at >= ?'); args.push(since) }
    if (until) { where.push('occurred_at < ?'); args.push(until) }
    if (day) { where.push('day = ?'); args.push(day) }
    if (origin) { where.push('origin = ?'); args.push(origin) }
    if (delegability) { where.push('delegability = ?'); args.push(delegability) }
    if (proposalId) { where.push('proposal_id = ?'); args.push(proposalId) }
    if (handoffId) { where.push('handoff_id = ?'); args.push(handoffId) }
    const sql = `SELECT * FROM rsi_work_units ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY occurred_at DESC LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(2000, Number(limit) || 500))).map(mapRsiWorkUnit)
  }

  function mapRsiHandoff(row) {
    if (!row) return null
    return {
      handoffId: row.handoff_id,
      sessionId: row.session_id,
      matterId: row.matter_id,
      workspacePath: row.workspace_path,
      title: row.title,
      objective: row.objective,
      kind: row.kind,
      openedAt: row.opened_at,
      status: row.status,
      evaluation: parseJson(row.evaluation_json, {}),
      createdAt: row.created_at,
      evaluatedAt: row.evaluated_at,
    }
  }

  function saveRsiHandoff(row) {
    const at = row.createdAt ?? iso()
    db.prepare(`
      INSERT OR REPLACE INTO rsi_handoffs(
        handoff_id, session_id, matter_id, workspace_path, title, objective,
        kind, opened_at, status, evaluation_json, created_at, evaluated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      row.handoffId,
      row.sessionId,
      row.matterId ?? null,
      String(row.workspacePath ?? ''),
      String(row.title ?? ''),
      String(row.objective ?? ''),
      row.kind || 'business',
      row.openedAt ?? null,
      row.status || 'dispatched',
      JSON.stringify(row.evaluation ?? {}),
      at,
      row.evaluatedAt ?? null,
    )
    return mapRsiHandoff(db.prepare('SELECT * FROM rsi_handoffs WHERE handoff_id = ?').get(row.handoffId))
  }

  function getRsiHandoff(handoffId) {
    return mapRsiHandoff(db.prepare('SELECT * FROM rsi_handoffs WHERE handoff_id = ?').get(handoffId))
  }

  function getRsiHandoffBySession(sessionId) {
    if (!sessionId) return null
    return mapRsiHandoff(db.prepare('SELECT * FROM rsi_handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sessionId))
  }

  function listRsiHandoffs({ since = null, until = null, kind = null, status = null, limit = 200 } = {}) {
    const where = []
    const args = []
    if (since) { where.push('created_at >= ?'); args.push(since) }
    if (until) { where.push('created_at < ?'); args.push(until) }
    if (kind) { where.push('kind = ?'); args.push(kind) }
    if (status) { where.push('status = ?'); args.push(status) }
    const sql = `SELECT * FROM rsi_handoffs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(1000, Number(limit) || 200))).map(mapRsiHandoff)
  }

  function updateRsiHandoff(handoffId, patch = {}) {
    const cur = db.prepare('SELECT * FROM rsi_handoffs WHERE handoff_id = ?').get(handoffId)
    if (!cur) return null
    const openedAt = patch.openedAt !== undefined ? patch.openedAt : cur.opened_at
    const status = patch.status !== undefined ? patch.status : cur.status
    const evaluation = patch.evaluation !== undefined
      ? { ...parseJson(cur.evaluation_json, {}), ...patch.evaluation }
      : parseJson(cur.evaluation_json, {})
    const evaluatedAt = patch.evaluatedAt !== undefined ? patch.evaluatedAt : cur.evaluated_at
    db.prepare(`
      UPDATE rsi_handoffs SET opened_at = ?, status = ?, evaluation_json = ?, evaluated_at = ? WHERE handoff_id = ?
    `).run(openedAt, status, JSON.stringify(evaluation), evaluatedAt, handoffId)
    return mapRsiHandoff(db.prepare('SELECT * FROM rsi_handoffs WHERE handoff_id = ?').get(handoffId))
  }

  function mapRsiReview(row) {
    if (!row) return null
    return {
      reviewId: row.review_id,
      reviewDay: row.review_day,
      windowStart: row.window_start,
      windowEnd: row.window_end,
      status: row.status,
      metrics: parseJson(row.metrics_json, {}),
      missedDelegations: parseJson(row.missed_delegations_json, []),
      summary: row.summary || '',
      snapshotId: row.snapshot_id,
      presentedAt: row.presented_at,
      dismissedAt: row.dismissed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function saveRsiReview(row) {
    const at = iso()
    const reviewId = row.reviewId || `rsi_rev:${row.reviewDay}:${randomUUID().slice(0, 6)}`
    const existing = db.prepare('SELECT * FROM rsi_reviews WHERE review_day = ?').get(row.reviewDay)
    if (existing) {
      db.prepare(`
        UPDATE rsi_reviews
        SET window_start = ?, window_end = ?, status = ?, metrics_json = ?,
            missed_delegations_json = ?, summary = ?, snapshot_id = COALESCE(?, snapshot_id),
            presented_at = ?, dismissed_at = ?, updated_at = ?
        WHERE review_id = ?
      `).run(
        row.windowStart,
        row.windowEnd,
        row.status,
        JSON.stringify(row.metrics ?? {}),
        JSON.stringify(row.missedDelegations ?? []),
        String(row.summary ?? ''),
        row.snapshotId ?? null,
        row.presentedAt !== undefined ? row.presentedAt : existing.presented_at,
        row.dismissedAt !== undefined ? row.dismissedAt : existing.dismissed_at,
        at,
        existing.review_id,
      )
      bumpRevision()
      return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews WHERE review_id = ?').get(existing.review_id))
    }
    db.prepare(`
      INSERT INTO rsi_reviews(
        review_id, review_day, window_start, window_end, status, metrics_json,
        missed_delegations_json, summary, snapshot_id, presented_at, dismissed_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      reviewId,
      row.reviewDay,
      row.windowStart,
      row.windowEnd,
      row.status,
      JSON.stringify(row.metrics ?? {}),
      JSON.stringify(row.missedDelegations ?? []),
      String(row.summary ?? ''),
      row.snapshotId ?? null,
      row.presentedAt ?? null,
      row.dismissedAt ?? null,
      row.createdAt ?? at,
      at,
    )
    bumpRevision()
    return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews WHERE review_id = ?').get(reviewId))
  }

  function getRsiReview(reviewId) {
    return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews WHERE review_id = ?').get(reviewId))
  }

  function getRsiReviewByDay(reviewDay) {
    return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews WHERE review_day = ?').get(reviewDay))
  }

  function latestRsiReview() {
    return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews ORDER BY review_day DESC, created_at DESC LIMIT 1').get())
  }

  function listRsiReviews(limit = 14) {
    return db.prepare('SELECT * FROM rsi_reviews ORDER BY review_day DESC, created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(90, Number(limit) || 14)))
      .map(mapRsiReview)
  }

  function updateRsiReview(reviewId, patch = {}) {
    const cur = db.prepare('SELECT * FROM rsi_reviews WHERE review_id = ?').get(reviewId)
    if (!cur) return null
    const nextStatus = patch.status !== undefined ? patch.status : cur.status
    const nextPresented = patch.presentedAt !== undefined ? patch.presentedAt : cur.presented_at
    const nextDismissed = patch.dismissedAt !== undefined ? patch.dismissedAt : cur.dismissed_at
    const nextSummary = patch.summary !== undefined ? patch.summary : cur.summary
    const nextMetrics = patch.metrics !== undefined ? JSON.stringify(patch.metrics) : cur.metrics_json
    const nextMissed = patch.missedDelegations !== undefined ? JSON.stringify(patch.missedDelegations) : cur.missed_delegations_json
    db.prepare(`
      UPDATE rsi_reviews
      SET status = ?, presented_at = ?, dismissed_at = ?, summary = ?, metrics_json = ?, missed_delegations_json = ?, updated_at = ?
      WHERE review_id = ?
    `).run(nextStatus, nextPresented, nextDismissed, nextSummary, nextMetrics, nextMissed, iso(), reviewId)
    bumpRevision()
    return mapRsiReview(db.prepare('SELECT * FROM rsi_reviews WHERE review_id = ?').get(reviewId))
  }

  function mapRsiProposal(row) {
    if (!row) return null
    return {
      proposalId: row.proposal_id,
      reviewId: row.review_id,
      tier: row.tier,
      category: row.category,
      title: row.title,
      targetMetrics: parseJson(row.target_metrics_json, []),
      evidence: parseJson(row.evidence_json, []),
      rootCause: row.root_cause,
      designPlan: parseJson(row.design_plan_json, {}),
      verificationCriteria: row.verification_criteria || '',
      rollbackPlan: row.rollback_plan || '',
      status: row.status,
      artifactPath: row.artifact_path,
      discussionSessionId: row.discussion_session_id,
      appliedSnapshotId: row.applied_snapshot_id,
      rejectReason: row.reject_reason,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    }
  }

  function saveRsiProposal(row) {
    const proposalId = row.proposalId || `rsi_prop:${randomUUID().slice(0, 12)}`
    const at = row.createdAt ?? iso()
    db.prepare(`
      INSERT OR REPLACE INTO rsi_proposals(
        proposal_id, review_id, tier, category, title, target_metrics_json,
        evidence_json, root_cause, design_plan_json, verification_criteria,
        rollback_plan, status, artifact_path, discussion_session_id,
        applied_snapshot_id, reject_reason, created_at, decided_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      proposalId,
      row.reviewId,
      ['A', 'B', 'C'].includes(row.tier) ? row.tier : 'C',
      String(row.category || 'product_code'),
      String(row.title || '').slice(0, 200),
      JSON.stringify(Array.isArray(row.targetMetrics) ? row.targetMetrics : []),
      JSON.stringify(Array.isArray(row.evidence) ? row.evidence : []),
      String(row.rootCause || '').slice(0, 1200),
      JSON.stringify(row.designPlan ?? {}),
      String(row.verificationCriteria || '').slice(0, 600),
      String(row.rollbackPlan || '').slice(0, 600),
      row.status || 'pending',
      row.artifactPath ?? null,
      row.discussionSessionId ?? null,
      row.appliedSnapshotId ?? null,
      row.rejectReason ?? null,
      at,
      row.decidedAt ?? null,
    )
    bumpRevision()
    return mapRsiProposal(db.prepare('SELECT * FROM rsi_proposals WHERE proposal_id = ?').get(proposalId))
  }

  function deleteRsiProposalsForReview(reviewId) {
    db.prepare('DELETE FROM rsi_proposals WHERE review_id = ? AND status = ?').run(reviewId, 'pending')
  }

  function getRsiProposal(proposalId) {
    return mapRsiProposal(db.prepare('SELECT * FROM rsi_proposals WHERE proposal_id = ?').get(proposalId))
  }

  function listRsiProposals({ reviewId = null, status = null, tier = null, limit = 100 } = {}) {
    const where = []
    const args = []
    if (reviewId) { where.push('review_id = ?'); args.push(reviewId) }
    if (status) { where.push('status = ?'); args.push(status) }
    if (tier) { where.push('tier = ?'); args.push(tier) }
    const sql = `SELECT * FROM rsi_proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return db.prepare(sql).all(...args, Math.max(1, Math.min(500, Number(limit) || 100))).map(mapRsiProposal)
  }

  function updateRsiProposal(proposalId, patch = {}) {
    const cur = db.prepare('SELECT * FROM rsi_proposals WHERE proposal_id = ?').get(proposalId)
    if (!cur) return null
    db.prepare(`
      UPDATE rsi_proposals
      SET status = ?, artifact_path = ?, discussion_session_id = ?, applied_snapshot_id = ?, reject_reason = ?, decided_at = ?
      WHERE proposal_id = ?
    `).run(
      patch.status !== undefined ? patch.status : cur.status,
      patch.artifactPath !== undefined ? patch.artifactPath : cur.artifact_path,
      patch.discussionSessionId !== undefined ? patch.discussionSessionId : cur.discussion_session_id,
      patch.appliedSnapshotId !== undefined ? patch.appliedSnapshotId : cur.applied_snapshot_id,
      patch.rejectReason !== undefined ? patch.rejectReason : cur.reject_reason,
      patch.decidedAt !== undefined ? patch.decidedAt : cur.decided_at,
      proposalId,
    )
    bumpRevision()
    return mapRsiProposal(db.prepare('SELECT * FROM rsi_proposals WHERE proposal_id = ?').get(proposalId))
  }

  function saveRsiRejectedMemory(row) {
    const id = row.id || `rsi_rej:${randomUUID().slice(0, 12)}`
    const at = row.createdAt ?? iso()
    db.prepare(`
      INSERT OR REPLACE INTO rsi_rejected_memory(id, category, pattern_summary, reason, source_proposal_id, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(
      id,
      String(row.category || 'general'),
      String(row.patternSummary || '').slice(0, 300),
      String(row.reason || '').slice(0, 400),
      row.sourceProposalId ?? null,
      at,
      row.expiresAt ?? null,
    )
    return {
      id,
      category: String(row.category || 'general'),
      patternSummary: String(row.patternSummary || '').slice(0, 300),
      reason: String(row.reason || '').slice(0, 400),
      sourceProposalId: row.sourceProposalId ?? null,
      createdAt: at,
      expiresAt: row.expiresAt ?? null,
    }
  }

  function listRsiRejectedMemory(limit = 50) {
    const nowIso = iso()
    return db.prepare(`
      SELECT * FROM rsi_rejected_memory
      WHERE expires_at IS NULL OR expires_at > ?
      ORDER BY created_at DESC LIMIT ?
    `).all(nowIso, Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({
      id: r.id,
      category: r.category,
      patternSummary: r.pattern_summary,
      reason: r.reason,
      sourceProposalId: r.source_proposal_id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }))
  }

  function mapRsiSnapshot(row) {
    if (!row) return null
    return {
      snapshotId: row.snapshot_id,
      gitSha: row.git_sha,
      rulesHash: row.rules_hash,
      agentsMdHash: row.agents_md_hash,
      autonomyPolicy: parseJson(row.autonomy_policy_json, {}),
      linkedProposalId: row.linked_proposal_id,
      rollbackPayload: parseJson(row.rollback_payload_json, {}),
      metricsBefore: parseJson(row.metrics_before_json, {}),
      metricsAfter: parseJson(row.metrics_after_json, null),
      evaluationStatus: row.evaluation_status,
      createdAt: row.created_at,
      evaluatedAt: row.evaluated_at,
    }
  }

  function saveRsiSystemSnapshot(row) {
    const snapshotId = row.snapshotId || `rsi_snap:${randomUUID().slice(0, 12)}`
    const at = row.createdAt ?? iso()
    db.prepare(`
      INSERT OR REPLACE INTO rsi_system_snapshots(
        snapshot_id, git_sha, rules_hash, agents_md_hash, autonomy_policy_json,
        linked_proposal_id, rollback_payload_json, metrics_before_json,
        metrics_after_json, evaluation_status, created_at, evaluated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      snapshotId,
      row.gitSha ?? null,
      String(row.rulesHash ?? ''),
      String(row.agentsMdHash ?? ''),
      JSON.stringify(row.autonomyPolicy ?? {}),
      row.linkedProposalId ?? null,
      JSON.stringify(row.rollbackPayload ?? {}),
      JSON.stringify(row.metricsBefore ?? {}),
      row.metricsAfter !== undefined && row.metricsAfter !== null ? JSON.stringify(row.metricsAfter) : null,
      row.evaluationStatus || 'pending',
      at,
      row.evaluatedAt ?? null,
    )
    return mapRsiSnapshot(db.prepare('SELECT * FROM rsi_system_snapshots WHERE snapshot_id = ?').get(snapshotId))
  }

  function getRsiSystemSnapshot(snapshotId) {
    return mapRsiSnapshot(db.prepare('SELECT * FROM rsi_system_snapshots WHERE snapshot_id = ?').get(snapshotId))
  }

  function listRsiSystemSnapshots(limit = 30) {
    return db.prepare('SELECT * FROM rsi_system_snapshots ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, Number(limit) || 30)))
      .map(mapRsiSnapshot)
  }

  function updateRsiSystemSnapshot(snapshotId, patch = {}) {
    const cur = db.prepare('SELECT * FROM rsi_system_snapshots WHERE snapshot_id = ?').get(snapshotId)
    if (!cur) return null
    db.prepare(`
      UPDATE rsi_system_snapshots
      SET metrics_after_json = ?, evaluation_status = ?, evaluated_at = ?
      WHERE snapshot_id = ?
    `).run(
      patch.metricsAfter !== undefined ? (patch.metricsAfter === null ? null : JSON.stringify(patch.metricsAfter)) : cur.metrics_after_json,
      patch.evaluationStatus !== undefined ? patch.evaluationStatus : cur.evaluation_status,
      patch.evaluatedAt !== undefined ? patch.evaluatedAt : cur.evaluated_at,
      snapshotId,
    )
    return mapRsiSnapshot(db.prepare('SELECT * FROM rsi_system_snapshots WHERE snapshot_id = ?').get(snapshotId))
  }

  // ------------------------------------------------------------ 执行编排层 CRUD（Schema v8，独立于 L2 mem_*）

  function mapOrchMandate(row) {
    if (!row) return null
    return {
      mandateId: row.mandate_id,
      origin: row.origin,
      sourceSessionId: row.source_session_id ?? null,
      parentMandateId: row.parent_mandate_id ?? null,
      allowedWorkspaces: parseJson(row.allowed_workspaces_json, []),
      writeIntent: row.write_intent,
      allowExternalSideEffects: Boolean(row.allow_external_side_effects),
      constraints: parseJson(row.constraints_json, []),
      policyKey: row.policy_key ?? null,
      createdAt: row.created_at,
    }
  }

  function saveOrchMandate(input) {
    const mandateId = input.mandateId || `mnd_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = input.createdAt ?? iso()
    db.prepare(`
      INSERT INTO orch_mandates(
        mandate_id, origin, source_session_id, parent_mandate_id, allowed_workspaces_json,
        write_intent, allow_external_side_effects, constraints_json, policy_key, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      mandateId,
      input.origin === 'inferred' ? 'inferred' : 'explicit',
      input.sourceSessionId ?? null,
      input.parentMandateId ?? null,
      JSON.stringify(Array.isArray(input.allowedWorkspaces) ? input.allowedWorkspaces : []),
      input.writeIntent === 'readonly' ? 'readonly' : 'write',
      input.allowExternalSideEffects ? 1 : 0,
      JSON.stringify(Array.isArray(input.constraints) ? input.constraints : []),
      input.policyKey ?? null,
      at,
    )
    return getOrchMandate(mandateId)
  }

  function getOrchMandate(mandateId) {
    if (!mandateId) return null
    return mapOrchMandate(db.prepare('SELECT * FROM orch_mandates WHERE mandate_id = ?').get(mandateId))
  }

  function mapOrchTicket(row) {
    if (!row) return null
    return {
      ticketId: row.ticket_id,
      idempotencyKey: row.idempotency_key ?? null,
      handoffId: row.handoff_id ?? null,
      mandateId: row.mandate_id,
      matterId: row.matter_id ?? null,
      title: row.title,
      objective: row.objective,
      contextSummary: row.context_summary ?? '',
      constraints: parseJson(row.constraints_json, []),
      workspaceRoot: row.workspace_root,
      effectiveCwd: row.effective_cwd,
      isolationMode: row.isolation_mode,
      worktreeBranch: row.worktree_branch ?? null,
      worktreeBaseSha: row.worktree_base_sha ?? null,
      worktreeStatus: row.worktree_status ?? 'none',
      writeIntent: row.write_intent ?? 'write',
      priority: Number(row.priority ?? 0),
      status: row.status,
      waitReason: row.wait_reason ?? null,
      workingPhase: row.working_phase ?? null,
      activeSessionId: row.active_session_id ?? null,
      attemptCount: Number(row.attempt_count ?? 1),
      followupCount: Number(row.followup_count ?? 0),
      reworkCount: Number(row.rework_count ?? 0),
      lastReport: parseJson(row.last_report_json, null),
      lastReportSource: row.last_report_source ?? null,
      lastReportSeq: Number(row.last_report_seq ?? 0),
      lastEventSeq: Number(row.last_event_seq ?? 0),
      lastActivityAt: row.last_activity_at,
      stallWarningAt: row.stall_warning_at ?? null,
      errorCode: row.error_code ?? null,
      errorMessage: row.error_message ?? null,
      version: Number(row.version ?? 1),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? null,
    }
  }

  function insertOrchTicket(input) {
    const ticketId = input.ticketId || `tk_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = input.createdAt ?? iso()
    db.prepare(`
      INSERT INTO orch_tickets(
        ticket_id, idempotency_key, handoff_id, mandate_id, matter_id,
        title, objective, context_summary, constraints_json,
        workspace_root, effective_cwd, isolation_mode, worktree_branch, worktree_base_sha, worktree_status,
        write_intent, priority, status, wait_reason, working_phase,
        active_session_id, attempt_count, followup_count, rework_count,
        last_report_json, last_report_source, last_report_seq, last_event_seq,
        last_activity_at, stall_warning_at, error_code, error_message,
        version, created_at, updated_at, completed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      ticketId,
      input.idempotencyKey ?? null,
      input.handoffId ?? null,
      input.mandateId,
      input.matterId ?? null,
      input.title,
      input.objective,
      input.contextSummary ?? '',
      JSON.stringify(Array.isArray(input.constraints) ? input.constraints : []),
      input.workspaceRoot,
      input.effectiveCwd ?? input.workspaceRoot,
      input.isolationMode === 'worktree' ? 'worktree' : 'shared',
      input.worktreeBranch ?? null,
      input.worktreeBaseSha ?? null,
      input.worktreeStatus ?? 'none',
      input.writeIntent === 'readonly' ? 'readonly' : 'write',
      Number(input.priority ?? 0),
      input.status ?? 'queued',
      input.waitReason ?? null,
      input.workingPhase ?? null,
      input.activeSessionId ?? null,
      Number(input.attemptCount ?? 1),
      Number(input.followupCount ?? 0),
      Number(input.reworkCount ?? 0),
      input.lastReport ? JSON.stringify(input.lastReport) : null,
      input.lastReportSource ?? null,
      Number(input.lastReportSeq ?? 0),
      Number(input.lastEventSeq ?? 0),
      input.lastActivityAt ?? at,
      input.stallWarningAt ?? null,
      input.errorCode ?? null,
      input.errorMessage ?? null,
      1,
      at,
      input.updatedAt ?? at,
      input.completedAt ?? null,
    )
    return getOrchTicket(ticketId)
  }

  function getOrchTicket(ticketId) {
    if (!ticketId) return null
    return mapOrchTicket(db.prepare('SELECT * FROM orch_tickets WHERE ticket_id = ?').get(ticketId))
  }

  function getOrchTicketByIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return null
    return mapOrchTicket(db.prepare('SELECT * FROM orch_tickets WHERE idempotency_key = ?').get(idempotencyKey))
  }

  function getOrchTicketByHandoffId(handoffId) {
    if (!handoffId) return null
    return mapOrchTicket(db.prepare('SELECT * FROM orch_tickets WHERE handoff_id = ?').get(handoffId))
  }

  function getOrchTicketBySession(sessionId) {
    if (!sessionId) return null
    return mapOrchTicket(
      db.prepare('SELECT * FROM orch_tickets WHERE active_session_id = ? ORDER BY updated_at DESC LIMIT 1').get(sessionId),
    )
  }

  function listOrchTickets({ statuses = null, workspaceRoot = null, matterId = null, limit = 100 } = {}) {
    const where = []
    const params = []
    if (Array.isArray(statuses) && statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    } else if (typeof statuses === 'string' && statuses) {
      where.push('status = ?')
      params.push(statuses)
    }
    if (workspaceRoot) { where.push('workspace_root = ?'); params.push(workspaceRoot) }
    if (matterId) { where.push('matter_id = ?'); params.push(matterId) }
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)))
    const sql = `
      SELECT * FROM orch_tickets
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY
        CASE status
          WHEN 'waiting_human' THEN 0
          WHEN 'failed' THEN 1
          WHEN 'reviewable' THEN 2
          WHEN 'working' THEN 3
          WHEN 'queued' THEN 4
          WHEN 'done' THEN 5
          ELSE 6
        END ASC,
        priority DESC,
        updated_at DESC
      LIMIT ?
    `
    return db.prepare(sql).all(...params).map(mapOrchTicket)
  }

  function countActiveRepoWriteTickets(workspaceRoot, { excludeTicketId = null } = {}) {
    if (!workspaceRoot) return 0
    const row = excludeTicketId
      ? db.prepare(`
          SELECT COUNT(*) AS n FROM orch_tickets
          WHERE workspace_root = ?
            AND write_intent = 'write'
            AND status IN ('queued', 'working', 'waiting_human', 'reviewable')
            AND ticket_id != ?
        `).get(workspaceRoot, excludeTicketId)
      : db.prepare(`
          SELECT COUNT(*) AS n FROM orch_tickets
          WHERE workspace_root = ?
            AND write_intent = 'write'
            AND status IN ('queued', 'working', 'waiting_human', 'reviewable')
        `).get(workspaceRoot)
    return Number(row?.n ?? 0)
  }

  function updateOrchTicket(ticketId, patch = {}, { expectedVersion = null, bumpVersion = true } = {}) {
    const cur = db.prepare('SELECT * FROM orch_tickets WHERE ticket_id = ?').get(ticketId)
    if (!cur) return null
    if (Number.isInteger(expectedVersion) && Number(cur.version) !== expectedVersion) {
      throw Object.assign(new Error('工单版本已变更，请刷新后重试'), { code: 'TICKET_VERSION_CONFLICT', status: 409 })
    }
    const at = patch.updatedAt ?? iso()
    const nextVersion = bumpVersion ? Number(cur.version) + 1 : Number(cur.version)
    db.prepare(`
      UPDATE orch_tickets SET
        title = ?,
        objective = ?,
        context_summary = ?,
        constraints_json = ?,
        effective_cwd = ?,
        isolation_mode = ?,
        worktree_branch = ?,
        worktree_base_sha = ?,
        worktree_status = ?,
        priority = ?,
        status = ?,
        wait_reason = ?,
        working_phase = ?,
        active_session_id = ?,
        attempt_count = ?,
        followup_count = ?,
        rework_count = ?,
        last_report_json = ?,
        last_report_source = ?,
        last_report_seq = ?,
        last_event_seq = ?,
        last_activity_at = ?,
        stall_warning_at = ?,
        error_code = ?,
        error_message = ?,
        version = ?,
        updated_at = ?,
        completed_at = ?
      WHERE ticket_id = ?
    `).run(
      patch.title !== undefined ? patch.title : cur.title,
      patch.objective !== undefined ? patch.objective : cur.objective,
      patch.contextSummary !== undefined ? patch.contextSummary : cur.context_summary,
      patch.constraints !== undefined ? JSON.stringify(patch.constraints) : cur.constraints_json,
      patch.effectiveCwd !== undefined ? patch.effectiveCwd : cur.effective_cwd,
      patch.isolationMode !== undefined ? patch.isolationMode : cur.isolation_mode,
      patch.worktreeBranch !== undefined ? patch.worktreeBranch : cur.worktree_branch,
      patch.worktreeBaseSha !== undefined ? patch.worktreeBaseSha : cur.worktree_base_sha,
      patch.worktreeStatus !== undefined ? patch.worktreeStatus : cur.worktree_status,
      patch.priority !== undefined ? Number(patch.priority) : Number(cur.priority),
      patch.status !== undefined ? patch.status : cur.status,
      patch.waitReason !== undefined ? patch.waitReason : cur.wait_reason,
      patch.workingPhase !== undefined ? patch.workingPhase : cur.working_phase,
      patch.activeSessionId !== undefined ? patch.activeSessionId : cur.active_session_id,
      patch.attemptCount !== undefined ? Number(patch.attemptCount) : Number(cur.attempt_count),
      patch.followupCount !== undefined ? Number(patch.followupCount) : Number(cur.followup_count),
      patch.reworkCount !== undefined ? Number(patch.reworkCount) : Number(cur.rework_count),
      patch.lastReport !== undefined ? (patch.lastReport ? JSON.stringify(patch.lastReport) : null) : cur.last_report_json,
      patch.lastReportSource !== undefined ? patch.lastReportSource : cur.last_report_source,
      patch.lastReportSeq !== undefined ? Number(patch.lastReportSeq) : Number(cur.last_report_seq),
      patch.lastEventSeq !== undefined ? Number(patch.lastEventSeq) : Number(cur.last_event_seq),
      patch.lastActivityAt !== undefined ? patch.lastActivityAt : cur.last_activity_at,
      patch.stallWarningAt !== undefined ? patch.stallWarningAt : cur.stall_warning_at,
      patch.errorCode !== undefined ? patch.errorCode : cur.error_code,
      patch.errorMessage !== undefined ? patch.errorMessage : cur.error_message,
      nextVersion,
      at,
      patch.completedAt !== undefined ? patch.completedAt : cur.completed_at,
      ticketId,
    )
    return getOrchTicket(ticketId)
  }

  function mapOrchTicketEvent(row) {
    if (!row) return null
    return {
      id: Number(row.id),
      eventKey: row.event_key,
      ticketId: row.ticket_id,
      sessionId: row.session_id ?? null,
      actor: row.actor,
      kind: row.kind,
      fromStatus: row.from_status ?? null,
      toStatus: row.to_status ?? null,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
    }
  }

  function getOrchTicketEventByKey(eventKey) {
    if (!eventKey) return null
    return mapOrchTicketEvent(db.prepare('SELECT * FROM orch_ticket_events WHERE event_key = ?').get(eventKey))
  }

  function appendOrchTicketEvent(input) {
    const eventKey = input.eventKey || `ev:${input.ticketId}:${randomUUID().slice(0, 12)}`
    const existing = getOrchTicketEventByKey(eventKey)
    if (existing) return { event: existing, replayed: true }
    const at = input.createdAt ?? iso()
    db.prepare(`
      INSERT INTO orch_ticket_events(event_key, ticket_id, session_id, actor, kind, from_status, to_status, payload_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
      eventKey,
      input.ticketId,
      input.sessionId ?? null,
      input.actor ?? 'system',
      input.kind,
      input.fromStatus ?? null,
      input.toStatus ?? null,
      JSON.stringify(input.payload ?? {}),
      at,
    )
    return { event: getOrchTicketEventByKey(eventKey), replayed: false }
  }

  function listOrchTicketEvents(ticketId, limit = 50) {
    return db.prepare('SELECT * FROM orch_ticket_events WHERE ticket_id = ? ORDER BY id DESC LIMIT ?')
      .all(ticketId, Math.max(1, Math.min(200, Number(limit) || 50)))
      .map(mapOrchTicketEvent)
  }

  function mapOrchEffect(row) {
    if (!row) return null
    return {
      effectId: row.effect_id,
      effectKey: row.effect_key,
      ticketId: row.ticket_id,
      kind: row.kind,
      payload: parseJson(row.payload_json, {}),
      status: row.status,
      seq: Number(row.seq),
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      nextRetryAt: row.next_retry_at ?? null,
      lastError: row.last_error ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? null,
    }
  }

  function enqueueOrchEffect(input) {
    const effectKey = String(input.effectKey || `eff:${input.ticketId}:${input.kind}:${randomUUID().slice(0, 10)}`)
    const existing = db.prepare('SELECT * FROM orch_effects WHERE effect_key = ?').get(effectKey)
    if (existing) return { effect: mapOrchEffect(existing), replayed: true }
    const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM orch_effects').get().s)
    const effectId = input.effectId || `eff_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = input.createdAt ?? iso()
    db.prepare(`
      INSERT INTO orch_effects(
        effect_id, effect_key, ticket_id, kind, payload_json, status, seq, attempts, max_attempts, next_retry_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,'pending',?,0,?,?,?,?)
    `).run(
      effectId,
      effectKey,
      input.ticketId,
      input.kind,
      JSON.stringify(input.payload ?? {}),
      maxSeq + 1,
      Number(input.maxAttempts ?? 4),
      input.nextRetryAt ?? null,
      at,
      at,
    )
    return { effect: mapOrchEffect(db.prepare('SELECT * FROM orch_effects WHERE effect_id = ?').get(effectId)), replayed: false }
  }

  /** 按 ticket_id 保序、跨工单并发认领可执行 Effect。 */
  function claimNextOrchEffects(limit = 8) {
    return withImmediateTx(() => {
      const at = iso()
      const maxBatch = Math.max(1, Math.min(32, Number(limit) || 8))
      const runningTickets = new Set(
        db.prepare(`SELECT DISTINCT ticket_id FROM orch_effects WHERE status = 'running'`).all().map((r) => r.ticket_id),
      )
      const candidates = db.prepare(`
        SELECT * FROM orch_effects
        WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
        ORDER BY seq ASC
        LIMIT ?
      `).all(at, maxBatch * 4)

      const picked = []
      const blockedTicket = new Set(runningTickets)
      for (const row of candidates) {
        if (picked.length >= maxBatch) break
        if (blockedTicket.has(row.ticket_id)) continue
        const earlier = db.prepare(`
          SELECT 1 FROM orch_effects
          WHERE ticket_id = ? AND status = 'pending' AND seq < ?
          LIMIT 1
        `).get(row.ticket_id, row.seq)
        if (earlier) {
          blockedTicket.add(row.ticket_id)
          continue
        }
        db.prepare(`
          UPDATE orch_effects SET status = 'running', attempts = attempts + 1, updated_at = ?
          WHERE effect_id = ?
        `).run(at, row.effect_id)
        blockedTicket.add(row.ticket_id)
        picked.push(mapOrchEffect(db.prepare('SELECT * FROM orch_effects WHERE effect_id = ?').get(row.effect_id)))
      }
      return picked
    })
  }

  function completeOrchEffect(effectId) {
    const at = iso()
    db.prepare(`
      UPDATE orch_effects SET status = 'done', last_error = NULL, completed_at = ?, updated_at = ?
      WHERE effect_id = ?
    `).run(at, at, effectId)
  }

  function failOrchEffect(effectId, { error = '', permanent = false, backoffMs = 2_000 } = {}) {
    return withImmediateTx(() => {
      const row = db.prepare('SELECT * FROM orch_effects WHERE effect_id = ?').get(effectId)
      if (!row) return null
      const at = iso()
      const attempts = Number(row.attempts ?? 1)
      const maxAttempts = Number(row.max_attempts ?? 4)
      const isPermanent = Boolean(permanent) || attempts >= maxAttempts
      const delayMs = Math.min(60_000, backoffMs * Math.pow(2, Math.max(0, attempts - 1)))
      const nextRetry = isPermanent ? null : new Date(now() + delayMs).toISOString()
      db.prepare(`
        UPDATE orch_effects
        SET status = ?, next_retry_at = ?, last_error = ?, updated_at = ?, completed_at = ?
        WHERE effect_id = ?
      `).run(
        isPermanent ? 'failed' : 'pending',
        nextRetry,
        String(error ?? '').slice(0, 600),
        at,
        isPermanent ? at : null,
        effectId,
      )
      return { permanent: isPermanent, attempts, nextRetry, effect: mapOrchEffect(db.prepare('SELECT * FROM orch_effects WHERE effect_id = ?').get(effectId)) }
    })
  }

  function cancelPendingOrchEffectsForTicket(ticketId, { keepKinds = [] } = {}) {
    const at = iso()
    const keep = Array.isArray(keepKinds) && keepKinds.length ? keepKinds.map(String) : null
    if (keep) {
      return db.prepare(`
        UPDATE orch_effects SET status = 'cancelled', updated_at = ?, completed_at = ?
        WHERE ticket_id = ? AND status = 'pending' AND kind NOT IN (${keep.map(() => '?').join(',')})
      `).run(at, at, ticketId, ...keep).changes
    }
    return db.prepare(`
      UPDATE orch_effects SET status = 'cancelled', updated_at = ?, completed_at = ?
      WHERE ticket_id = ? AND status = 'pending'
    `).run(at, at, ticketId).changes
  }

  function recoverCrashedOrchEffects() {
    return withImmediateTx(() => {
      const at = iso()
      const requeued = db.prepare(`
        UPDATE orch_effects SET status = 'pending', next_retry_at = NULL, updated_at = ?
        WHERE status = 'running'
      `).run(at).changes
      return { requeuedEffects: requeued }
    })
  }

  function listOrchEffects({ ticketId = null, status = null, limit = 100 } = {}) {
    const where = []
    const params = []
    if (ticketId) { where.push('ticket_id = ?'); params.push(ticketId) }
    if (status) { where.push('status = ?'); params.push(status) }
    params.push(Math.max(1, Math.min(200, Number(limit) || 100)))
    const sql = `SELECT * FROM orch_effects ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ASC LIMIT ?`
    return db.prepare(sql).all(...params).map(mapOrchEffect)
  }

  function upsertOrchSubscription(subKey, ticketId, active = true) {
    const at = iso()
    db.prepare(`
      INSERT INTO orch_subscriptions(sub_key, ticket_id, active, created_at)
      VALUES (?,?,?,?)
      ON CONFLICT(sub_key, ticket_id) DO UPDATE SET active = excluded.active
    `).run(subKey, ticketId, active ? 1 : 0, at)
  }

  function deactivateOrchSubscriptionsForTicket(ticketId) {
    db.prepare('UPDATE orch_subscriptions SET active = 0 WHERE ticket_id = ?').run(ticketId)
  }

  function listOrchSubscriptions({ subKey = null, ticketId = null, activeOnly = true } = {}) {
    const where = []
    const params = []
    if (subKey) { where.push('sub_key = ?'); params.push(subKey) }
    if (ticketId) { where.push('ticket_id = ?'); params.push(ticketId) }
    if (activeOnly) where.push('active = 1')
    const sql = `SELECT * FROM orch_subscriptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`
    return db.prepare(sql).all(...params).map((r) => ({
      subKey: r.sub_key,
      ticketId: r.ticket_id,
      active: Boolean(r.active),
      createdAt: r.created_at,
    }))
  }

  function saveOrchIntakeCandidate(input) {
    const candidateId = input.candidateId || `cand_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = input.createdAt ?? iso()
    db.prepare(`
      INSERT INTO orch_intake_candidates(
        candidate_id, fingerprint, source_kind, source_ref_id, autonomy_mode,
        gate_status, gate_rule, eval_score, proposed_spec_json, decision_status, linked_ticket_id, created_at, decided_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      candidateId,
      input.fingerprint,
      input.sourceKind,
      input.sourceRefId ?? null,
      input.autonomyMode ?? 'observe',
      input.gateStatus ?? 'pending',
      input.gateRule ?? null,
      input.evalScore ?? null,
      JSON.stringify(input.proposedSpec ?? {}),
      input.decisionStatus ?? 'observed',
      input.linkedTicketId ?? null,
      at,
      input.decidedAt ?? null,
    )
    return db.prepare('SELECT * FROM orch_intake_candidates WHERE candidate_id = ?').get(candidateId)
  }

  function listOrchIntakeCandidates({ limit = 50 } = {}) {
    return db.prepare('SELECT * FROM orch_intake_candidates ORDER BY created_at DESC LIMIT ?').all(limit)
  }

  // ------------------------------------------------------------ Schema v9/v10: 今日 Todo 双主体域表（严禁旁路写 L2 mem_*）

  const ALL_SCHEDULE_DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])
  const WEEKDAY_ALIASES = Object.freeze({
    mon: 'mon', monday: 'mon', mo: 'mon', '1': 'mon', '周一': 'mon', '星期一': 'mon',
    tue: 'tue', tuesday: 'tue', tu: 'tue', '2': 'tue', '周二': 'tue', '星期二': 'tue',
    wed: 'wed', wednesday: 'wed', we: 'wed', '3': 'wed', '周三': 'wed', '星期三': 'wed',
    thu: 'thu', thursday: 'thu', th: 'thu', '4': 'thu', '周四': 'thu', '星期四': 'thu',
    fri: 'fri', friday: 'fri', fr: 'fri', '5': 'fri', '周五': 'fri', '星期五': 'fri',
    sat: 'sat', saturday: 'sat', sa: 'sat', '6': 'sat', '周六': 'sat', '星期六': 'sat',
    sun: 'sun', sunday: 'sun', su: 'sun', '0': 'sun', '7': 'sun', '周日': 'sun', '周天': 'sun', '星期日': 'sun', '星期天': 'sun',
  })

  function normalizeScheduleDays(raw, fallback = ALL_SCHEDULE_DAYS) {
    if (raw === null || raw === undefined || raw === '') return [...fallback]
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase()
      if (!s || s === 'daily' || s === 'everyday' || s === 'all' || s === '每天') return [...ALL_SCHEDULE_DAYS]
      if (s === 'weekdays' || s === 'workdays' || s === '工作日') return ['mon', 'tue', 'wed', 'thu', 'fri']
      if (s === 'weekends' || s === '周末') return ['sat', 'sun']
      const parts = s.split(/[\s,，、;/]+/u).filter(Boolean)
      const mapped = parts.map((p) => WEEKDAY_ALIASES[p]).filter(Boolean)
      return mapped.length ? [...new Set(mapped)] : [...fallback]
    }
    if (Array.isArray(raw)) {
      const mapped = raw
        .map((item) => WEEKDAY_ALIASES[String(item ?? '').trim().toLowerCase()])
        .filter(Boolean)
      return mapped.length ? [...new Set(mapped)] : [...fallback]
    }
    return [...fallback]
  }

  function normalizeScheduleTime(raw, fallback = '09:00') {
    const s = String(raw ?? '').trim()
    const m = /^(\d{1,2}):(\d{2})$/.exec(s)
    if (!m) return fallback
    const h = Number(m[1])
    const min = Number(m[2])
    if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return fallback
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
  }

  function normalizeTemplateOwnerAndMode(input = {}, fallback = { owner: 'user', generationMode: 'static' }) {
    const rawOwner = input.owner !== undefined ? String(input.owner ?? '').trim().toLowerCase() : ''
    const rawMode = input.generationMode !== undefined ? String(input.generationMode ?? '').trim().toLowerCase() : ''
    if (rawOwner === 'assistant' || rawMode === 'assistant_routine') {
      return { owner: 'assistant', generationMode: 'assistant_routine' }
    }
    const owner = rawOwner === 'user' ? 'user' : (fallback.owner === 'assistant' && !rawMode ? 'assistant' : 'user')
    if (owner === 'assistant') return { owner: 'assistant', generationMode: 'assistant_routine' }
    const generationMode = rawMode === 'plan_generated'
      ? 'plan_generated'
      : rawMode === 'static'
        ? 'static'
        : (fallback.generationMode === 'plan_generated' ? 'plan_generated' : 'static')
    return { owner, generationMode }
  }

  function normalizeSeenKeys(raw) {
    if (!Array.isArray(raw)) return []
    const out = []
    const seen = new Set()
    for (const item of raw) {
      const key = String(item ?? '').trim().slice(0, 240)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(key)
    }
    return out.slice(-300)
  }

  function mapDailyTodoTemplate(row) {
    if (!row) return null
    const owner = row.owner === 'assistant' ? 'assistant' : 'user'
    const generationMode = ['static', 'plan_generated', 'assistant_routine'].includes(row.generation_mode)
      ? row.generation_mode
      : (owner === 'assistant' ? 'assistant_routine' : 'static')
    return {
      templateId: row.template_id,
      owner,
      generationMode,
      title: row.title,
      notes: row.notes ?? '',
      planSpec: parseJson(row.plan_spec_json, {}) ?? {},
      executionPrompt: row.execution_prompt ?? '',
      scheduleTime: row.schedule_time || '09:00',
      scheduleDays: normalizeScheduleDays(parseJson(row.schedule_days_json, ALL_SCHEDULE_DAYS)),
      notifyPolicy: row.notify_policy === 'only_on_new_findings' ? 'only_on_new_findings' : 'always',
      priority: Number(row.priority ?? 1),
      domainId: row.domain_id ?? null,
      matterId: row.matter_id ?? null,
      workspacePath: row.workspace_path ?? null,
      enabled: Boolean(row.enabled),
      sortOrder: Number(row.sort_order ?? 0),
      lastRunDay: row.last_run_day ?? null,
      lastRunAt: row.last_run_at ?? null,
      lastRunStatus: row.last_run_status ?? null,
      lastSummary: row.last_summary ?? '',
      seenKeys: normalizeSeenKeys(parseJson(row.seen_keys_json, [])),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function listDailyTodoTemplates({ enabledOnly = false, owner = null, generationMode = null } = {}) {
    const where = []
    const params = []
    if (enabledOnly) where.push('enabled = 1')
    if (owner && ['user', 'assistant'].includes(owner)) { where.push('owner = ?'); params.push(owner) }
    if (generationMode && ['static', 'plan_generated', 'assistant_routine'].includes(generationMode)) {
      where.push('generation_mode = ?')
      params.push(generationMode)
    }
    const sql = `
      SELECT * FROM daily_todo_templates
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY enabled DESC, sort_order ASC, created_at ASC
    `
    return db.prepare(sql).all(...params).map(mapDailyTodoTemplate)
  }

  function getDailyTodoTemplate(templateId) {
    if (!templateId) return null
    return mapDailyTodoTemplate(db.prepare('SELECT * FROM daily_todo_templates WHERE template_id = ?').get(templateId))
  }

  function createDailyTodoTemplate(input = {}) {
    return withImmediateTx(() => {
      const at = iso()
      const templateId = input.templateId || `tpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const title = String(input.title ?? '').trim()
      if (!title) throw Object.assign(new Error('模板标题不能为空'), { code: 'INVALID_ARGUMENT', status: 400 })
      const { owner, generationMode } = normalizeTemplateOwnerAndMode(input)
      const priority = Math.max(0, Math.min(3, Number.isFinite(Number(input.priority)) ? Number(input.priority) : 1))
      const sortOrder = Number.isFinite(Number(input.sortOrder))
        ? Number(input.sortOrder)
        : Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM daily_todo_templates').get()?.next_order ?? 0)
      const planSpec = input.planSpec && typeof input.planSpec === 'object' && !Array.isArray(input.planSpec)
        ? { ...input.planSpec }
        : {}
      if (generationMode === 'plan_generated' && !planSpec.startDay) {
        planSpec.startDay = at.slice(0, 10)
      }
      const executionPrompt = String(input.executionPrompt ?? '').trim().slice(0, 4000)
      const defaultTime = generationMode === 'plan_generated' ? '00:00' : '09:00'
      const scheduleTime = normalizeScheduleTime(input.scheduleTime, defaultTime)
      const scheduleDays = normalizeScheduleDays(input.scheduleDays)
      const notifyPolicy = input.notifyPolicy === 'only_on_new_findings' ? 'only_on_new_findings' : 'always'
      const seenKeys = normalizeSeenKeys(input.seenKeys)
      db.prepare(`
        INSERT INTO daily_todo_templates(
          template_id, owner, generation_mode, title, notes,
          plan_spec_json, execution_prompt, schedule_time, schedule_days_json, notify_policy,
          priority, domain_id, matter_id, workspace_path,
          enabled, sort_order, last_run_day, last_run_at, last_run_status, last_summary, seen_keys_json,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        templateId,
        owner,
        generationMode,
        title.slice(0, 160),
        String(input.notes ?? '').trim().slice(0, 1200),
        JSON.stringify(planSpec),
        executionPrompt,
        scheduleTime,
        JSON.stringify(scheduleDays),
        notifyPolicy,
        priority,
        input.domainId || null,
        input.matterId || null,
        input.workspacePath || null,
        input.enabled === false ? 0 : 1,
        sortOrder,
        input.lastRunDay ?? null,
        input.lastRunAt ?? null,
        input.lastRunStatus ?? null,
        String(input.lastSummary ?? '').trim().slice(0, 600),
        JSON.stringify(seenKeys),
        at,
        at,
      )
      bumpRevision()
      return getDailyTodoTemplate(templateId)
    })
  }

  function updateDailyTodoTemplate(templateId, patch = {}, { bumpRev = true } = {}) {
    return withImmediateTx(() => {
      const cur = db.prepare('SELECT * FROM daily_todo_templates WHERE template_id = ?').get(templateId)
      if (!cur) return null
      const at = iso()
      const title = patch.title !== undefined ? String(patch.title ?? '').trim().slice(0, 160) : cur.title
      if (!title) throw Object.assign(new Error('模板标题不能为空'), { code: 'INVALID_ARGUMENT', status: 400 })
      const { owner, generationMode } = normalizeTemplateOwnerAndMode(patch, {
        owner: cur.owner,
        generationMode: cur.generation_mode,
      })
      const priority = patch.priority !== undefined
        ? Math.max(0, Math.min(3, Number(patch.priority) || 0))
        : Number(cur.priority)
      const nextPlanSpec = patch.planSpec !== undefined
        ? JSON.stringify(patch.planSpec && typeof patch.planSpec === 'object' && !Array.isArray(patch.planSpec) ? patch.planSpec : {})
        : cur.plan_spec_json
      const nextExecPrompt = patch.executionPrompt !== undefined
        ? String(patch.executionPrompt ?? '').trim().slice(0, 4000)
        : cur.execution_prompt
      const nextScheduleTime = patch.scheduleTime !== undefined
        ? normalizeScheduleTime(patch.scheduleTime, cur.schedule_time || '09:00')
        : cur.schedule_time
      const nextScheduleDays = patch.scheduleDays !== undefined
        ? JSON.stringify(normalizeScheduleDays(patch.scheduleDays))
        : cur.schedule_days_json
      const nextNotifyPolicy = patch.notifyPolicy !== undefined
        ? (patch.notifyPolicy === 'only_on_new_findings' ? 'only_on_new_findings' : 'always')
        : cur.notify_policy
      const nextSeenKeys = patch.seenKeys !== undefined
        ? JSON.stringify(normalizeSeenKeys(patch.seenKeys))
        : cur.seen_keys_json
      db.prepare(`
        UPDATE daily_todo_templates SET
          owner = ?,
          generation_mode = ?,
          title = ?,
          notes = ?,
          plan_spec_json = ?,
          execution_prompt = ?,
          schedule_time = ?,
          schedule_days_json = ?,
          notify_policy = ?,
          priority = ?,
          domain_id = ?,
          matter_id = ?,
          workspace_path = ?,
          enabled = ?,
          sort_order = ?,
          last_run_day = ?,
          last_run_at = ?,
          last_run_status = ?,
          last_summary = ?,
          seen_keys_json = ?,
          updated_at = ?
        WHERE template_id = ?
      `).run(
        owner,
        generationMode,
        title,
        patch.notes !== undefined ? String(patch.notes ?? '').trim().slice(0, 1200) : cur.notes,
        nextPlanSpec,
        nextExecPrompt,
        nextScheduleTime,
        nextScheduleDays,
        nextNotifyPolicy,
        priority,
        patch.domainId !== undefined ? (patch.domainId || null) : cur.domain_id,
        patch.matterId !== undefined ? (patch.matterId || null) : cur.matter_id,
        patch.workspacePath !== undefined ? (patch.workspacePath || null) : cur.workspace_path,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
        patch.sortOrder !== undefined ? Number(patch.sortOrder) : Number(cur.sort_order),
        patch.lastRunDay !== undefined ? (patch.lastRunDay || null) : cur.last_run_day,
        patch.lastRunAt !== undefined ? (patch.lastRunAt || null) : cur.last_run_at,
        patch.lastRunStatus !== undefined ? (patch.lastRunStatus || null) : cur.last_run_status,
        patch.lastSummary !== undefined ? String(patch.lastSummary ?? '').trim().slice(0, 600) : cur.last_summary,
        nextSeenKeys,
        at,
        templateId,
      )
      if (bumpRev) bumpRevision()
      return getDailyTodoTemplate(templateId)
    })
  }

  function deleteDailyTodoTemplate(templateId) {
    return withImmediateTx(() => {
      const cur = db.prepare('SELECT template_id FROM daily_todo_templates WHERE template_id = ?').get(templateId)
      if (!cur) return { deleted: false, templateId }
      db.prepare('DELETE FROM daily_todo_templates WHERE template_id = ?').run(templateId)
      bumpRevision()
      return { deleted: true, templateId }
    })
  }

  function mapDailyTodo(row) {
    if (!row) return null
    return {
      todoId: row.todo_id,
      day: row.day,
      bucket: row.bucket,
      origin: row.origin,
      templateId: row.template_id ?? null,
      runId: row.run_id ?? null,
      title: row.title,
      summary: row.summary ?? '',
      priority: Number(row.priority ?? 1),
      status: row.status,
      phaseText: row.phase_text ?? null,
      progressPercent: row.progress_percent === null || row.progress_percent === undefined ? null : Number(row.progress_percent),
      todoProgress: parseJson(row.todo_progress_json, null),
      needsAttention: Boolean(row.needs_attention),
      waitReason: row.wait_reason ?? null,
      matterId: row.matter_id ?? null,
      domainId: row.domain_id ?? null,
      ticketId: row.ticket_id ?? null,
      sessionId: row.session_id ?? null,
      workspacePath: row.workspace_path ?? null,
      callbackKey: row.callback_key ?? null,
      externalRef: row.external_ref ?? null,
      sourceRef: row.source_ref ?? null,
      evidenceIds: parseJson(row.evidence_ids_json, []),
      metadata: parseJson(row.metadata_json, {}),
      pinned: Boolean(row.pinned),
      snoozeUntil: row.snooze_until ?? null,
      userLocked: Boolean(row.user_locked),
      deleted: Boolean(row.deleted),
      lastCallbackAt: row.last_callback_at ?? null,
      lastSynthesizedAt: row.last_synthesized_at ?? null,
      completedAt: row.completed_at ?? null,
      sortOrder: Number(row.sort_order ?? 0),
      version: Number(row.version ?? 1),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function getDailyTodo(todoId) {
    if (!todoId) return null
    return mapDailyTodo(db.prepare('SELECT * FROM daily_todos WHERE todo_id = ?').get(todoId))
  }

  function findDailyTodoByKey({
    todoId = null,
    ticketId = null,
    sessionId = null,
    runId = null,
    callbackKey = null,
    externalRef = null,
    templateId = null,
    sourceRef = null,
    matterId = null,
    origin = null,
    day = null,
    includeDeleted = false,
  } = {}) {
    if (todoId) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE todo_id = ? ${includeDeleted ? '' : 'AND deleted = 0'}`).get(todoId)
      if (row) return mapDailyTodo(row)
    }
    if (runId) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE run_id = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(runId)
      if (row) return mapDailyTodo(row)
    }
    if (ticketId) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE ticket_id = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(ticketId)
      if (row) return mapDailyTodo(row)
    }
    if (sessionId) {
      const originFilter = origin ? 'AND origin = ?' : `AND origin = 'session'`
      const row = origin
        ? db.prepare(`SELECT * FROM daily_todos WHERE session_id = ? ${originFilter} ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(sessionId, origin)
        : db.prepare(`SELECT * FROM daily_todos WHERE session_id = ? ${originFilter} ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(sessionId)
      if (row) return mapDailyTodo(row)
    }
    if (callbackKey) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE callback_key = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(callbackKey)
      if (row) return mapDailyTodo(row)
    }
    if (externalRef) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE external_ref = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(externalRef)
      if (row) return mapDailyTodo(row)
    }
    if (templateId && day) {
      const row = origin
        ? db.prepare(`SELECT * FROM daily_todos WHERE day = ? AND template_id = ? AND origin = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY sort_order ASC, updated_at DESC LIMIT 1`).get(day, templateId, origin)
        : db.prepare(`SELECT * FROM daily_todos WHERE day = ? AND template_id = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY sort_order ASC, updated_at DESC LIMIT 1`).get(day, templateId)
      if (row) return mapDailyTodo(row)
    }
    if (sourceRef && day) {
      const row = db.prepare(`SELECT * FROM daily_todos WHERE day = ? AND source_ref = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(day, sourceRef)
      if (row) return mapDailyTodo(row)
    }
    if (matterId && day) {
      const row = origin
        ? db.prepare(`SELECT * FROM daily_todos WHERE day = ? AND matter_id = ? AND origin = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(day, matterId, origin)
        : db.prepare(`SELECT * FROM daily_todos WHERE day = ? AND matter_id = ? ${includeDeleted ? '' : 'AND deleted = 0'} ORDER BY updated_at DESC LIMIT 1`).get(day, matterId)
      if (row) return mapDailyTodo(row)
    }
    return null
  }

  function listDailyTodosByTemplateDay(templateId, day, { includeDeleted = true } = {}) {
    if (!templateId || !day) return []
    const sql = `
      SELECT * FROM daily_todos
      WHERE template_id = ? AND day = ? ${includeDeleted ? '' : 'AND deleted = 0'}
      ORDER BY sort_order ASC, created_at ASC
    `
    return db.prepare(sql).all(templateId, day).map(mapDailyTodo)
  }

  function listTemplateTodosHistory(templateId, { sinceDay = null, limit = 100 } = {}) {
    if (!templateId) return []
    const safeLimit = Math.max(1, Math.min(300, Number(limit) || 100))
    if (sinceDay) {
      return db.prepare(`
        SELECT * FROM daily_todos
        WHERE template_id = ? AND day >= ? AND deleted = 0
        ORDER BY day DESC, sort_order ASC, created_at ASC
        LIMIT ?
      `).all(templateId, sinceDay, safeLimit).map(mapDailyTodo)
    }
    return db.prepare(`
      SELECT * FROM daily_todos
      WHERE template_id = ? AND deleted = 0
      ORDER BY day DESC, sort_order ASC, created_at ASC
      LIMIT ?
    `).all(templateId, safeLimit).map(mapDailyTodo)
  }

  function listDailyTodos({
    day = null,
    bucket = null,
    origin = null,
    includeDeleted = false,
    includeCrossDayInProgress = false,
    limit = 300,
  } = {}) {
    const where = []
    const params = []
    if (!includeDeleted) where.push('deleted = 0')
    if (day) {
      if (includeCrossDayInProgress) {
        where.push(`(day = ? OR (bucket = 'in_progress' AND status NOT IN ('done', 'cancelled')))`)
        params.push(day)
      } else {
        where.push('day = ?')
        params.push(day)
      }
    }
    if (bucket) { where.push('bucket = ?'); params.push(bucket) }
    if (origin) { where.push('origin = ?'); params.push(origin) }
    params.push(Math.max(1, Math.min(500, Number(limit) || 300)))
    const sql = `
      SELECT * FROM daily_todos
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY
        CASE bucket WHEN 'daily' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END ASC,
        pinned DESC,
        needs_attention DESC,
        priority DESC,
        sort_order ASC,
        updated_at DESC
      LIMIT ?
    `
    return db.prepare(sql).all(...params).map(mapDailyTodo)
  }

  function listCarryOverManualTodos(beforeDay) {
    if (!beforeDay) return []
    return db.prepare(`
      SELECT * FROM daily_todos
      WHERE day < ?
        AND deleted = 0
        AND origin = 'manual'
        AND bucket = 'daily'
        AND status IN ('open', 'waiting', 'snoozed')
      ORDER BY pinned DESC, priority DESC, sort_order ASC, created_at ASC
    `).all(beforeDay).map(mapDailyTodo)
  }

  function createDailyTodo(input = {}, { bumpRev = true } = {}) {
    const at = input.createdAt ?? iso()
    const todoId = input.todoId || `td_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const title = String(input.title ?? '').trim()
    if (!title) throw Object.assign(new Error('待办标题不能为空'), { code: 'INVALID_ARGUMENT', status: 400 })
    const bucket = ['daily', 'in_progress', 'done'].includes(input.bucket) ? input.bucket : 'daily'
    const origin = ['manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'ticket', 'session', 'external'].includes(input.origin) ? input.origin : 'manual'
    const status = ['open', 'in_progress', 'waiting', 'reviewable', 'blocked', 'failed', 'done', 'snoozed', 'cancelled'].includes(input.status)
      ? input.status
      : (bucket === 'done' ? 'done' : bucket === 'in_progress' ? 'in_progress' : 'open')
    const priority = Math.max(0, Math.min(3, Number.isFinite(Number(input.priority)) ? Number(input.priority) : 1))
    const callbackKey = input.callbackKey !== undefined
      ? (input.callbackKey || null)
      : ((bucket === 'in_progress' || origin === 'external' || origin === 'assistant_routine') ? `cbk_${randomUUID().replace(/-/g, '').slice(0, 12)}` : null)
    const progressPercent = input.progressPercent === null || input.progressPercent === undefined
      ? (status === 'done' ? 100 : null)
      : Math.max(0, Math.min(100, Math.round(Number(input.progressPercent))))
    const completedAt = input.completedAt ?? (bucket === 'done' || status === 'done' ? at : null)

    db.prepare(`
      INSERT INTO daily_todos(
        todo_id, day, bucket, origin, template_id, run_id, title, summary, priority, status,
        phase_text, progress_percent, todo_progress_json, needs_attention, wait_reason,
        matter_id, domain_id, ticket_id, session_id, workspace_path,
        callback_key, external_ref, source_ref, evidence_ids_json, metadata_json,
        pinned, snooze_until, user_locked, deleted,
        last_callback_at, last_synthesized_at, completed_at, sort_order, version, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    `).run(
      todoId,
      String(input.day || at.slice(0, 10)),
      bucket,
      origin,
      input.templateId || null,
      input.runId || null,
      title.slice(0, 200),
      String(input.summary ?? '').trim().slice(0, 800),
      priority,
      status,
      input.phaseText ? String(input.phaseText).slice(0, 160) : null,
      progressPercent,
      input.todoProgress ? JSON.stringify(input.todoProgress) : null,
      input.needsAttention ? 1 : 0,
      input.waitReason ? String(input.waitReason).slice(0, 80) : null,
      input.matterId || null,
      input.domainId || null,
      input.ticketId || null,
      input.sessionId || null,
      input.workspacePath || null,
      callbackKey,
      input.externalRef || null,
      input.sourceRef || null,
      JSON.stringify(Array.isArray(input.evidenceIds) ? input.evidenceIds : []),
      JSON.stringify(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      input.pinned ? 1 : 0,
      input.snoozeUntil || null,
      input.userLocked ? 1 : 0,
      input.deleted ? 1 : 0,
      input.lastCallbackAt || null,
      input.lastSynthesizedAt || null,
      completedAt,
      Number.isFinite(Number(input.sortOrder)) ? Number(input.sortOrder) : 0,
      at,
      input.updatedAt ?? at,
    )
    if (bumpRev) bumpRevision()
    return getDailyTodo(todoId)
  }

  function updateDailyTodo(todoId, patch = {}, { expectedVersion = null, bumpRev = true } = {}) {
    const cur = db.prepare('SELECT * FROM daily_todos WHERE todo_id = ?').get(todoId)
    if (!cur) return null
    if (Number.isInteger(expectedVersion) && Number(cur.version) !== expectedVersion) {
      throw Object.assign(new Error('待办版本已变更，请刷新后重试'), { code: 'TODO_VERSION_CONFLICT', status: 409 })
    }
    const at = patch.updatedAt ?? iso()
    const nextVersion = Number(cur.version) + 1
    const nextTitle = patch.title !== undefined ? String(patch.title ?? '').trim().slice(0, 200) : cur.title
    if (!nextTitle) throw Object.assign(new Error('待办标题不能为空'), { code: 'INVALID_ARGUMENT', status: 400 })
    const nextProgress = patch.progressPercent !== undefined
      ? (patch.progressPercent === null ? null : Math.max(0, Math.min(100, Math.round(Number(patch.progressPercent)))))
      : cur.progress_percent
    const nextMetadata = patch.metadata !== undefined
      ? JSON.stringify({ ...(parseJson(cur.metadata_json, {}) ?? {}), ...(patch.metadata ?? {}) })
      : cur.metadata_json

    db.prepare(`
      UPDATE daily_todos SET
        day = ?,
        bucket = ?,
        origin = ?,
        run_id = ?,
        title = ?,
        summary = ?,
        priority = ?,
        status = ?,
        phase_text = ?,
        progress_percent = ?,
        todo_progress_json = ?,
        needs_attention = ?,
        wait_reason = ?,
        matter_id = ?,
        domain_id = ?,
        ticket_id = ?,
        session_id = ?,
        workspace_path = ?,
        callback_key = ?,
        external_ref = ?,
        source_ref = ?,
        evidence_ids_json = ?,
        metadata_json = ?,
        pinned = ?,
        snooze_until = ?,
        user_locked = ?,
        deleted = ?,
        last_callback_at = ?,
        last_synthesized_at = ?,
        completed_at = ?,
        sort_order = ?,
        version = ?,
        updated_at = ?
      WHERE todo_id = ?
    `).run(
      patch.day !== undefined ? String(patch.day) : cur.day,
      patch.bucket !== undefined ? patch.bucket : cur.bucket,
      patch.origin !== undefined ? patch.origin : cur.origin,
      patch.runId !== undefined ? (patch.runId || null) : cur.run_id,
      nextTitle,
      patch.summary !== undefined ? String(patch.summary ?? '').trim().slice(0, 800) : cur.summary,
      patch.priority !== undefined ? Math.max(0, Math.min(3, Number(patch.priority) || 0)) : Number(cur.priority),
      patch.status !== undefined ? patch.status : cur.status,
      patch.phaseText !== undefined ? (patch.phaseText ? String(patch.phaseText).slice(0, 160) : null) : cur.phase_text,
      nextProgress,
      patch.todoProgress !== undefined ? (patch.todoProgress ? JSON.stringify(patch.todoProgress) : null) : cur.todo_progress_json,
      patch.needsAttention !== undefined ? (patch.needsAttention ? 1 : 0) : cur.needs_attention,
      patch.waitReason !== undefined ? (patch.waitReason ? String(patch.waitReason).slice(0, 80) : null) : cur.wait_reason,
      patch.matterId !== undefined ? (patch.matterId || null) : cur.matter_id,
      patch.domainId !== undefined ? (patch.domainId || null) : cur.domain_id,
      patch.ticketId !== undefined ? (patch.ticketId || null) : cur.ticket_id,
      patch.sessionId !== undefined ? (patch.sessionId || null) : cur.session_id,
      patch.workspacePath !== undefined ? (patch.workspacePath || null) : cur.workspace_path,
      patch.callbackKey !== undefined ? (patch.callbackKey || null) : cur.callback_key,
      patch.externalRef !== undefined ? (patch.externalRef || null) : cur.external_ref,
      patch.sourceRef !== undefined ? (patch.sourceRef || null) : cur.source_ref,
      patch.evidenceIds !== undefined ? JSON.stringify(Array.isArray(patch.evidenceIds) ? patch.evidenceIds : []) : cur.evidence_ids_json,
      nextMetadata,
      patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : cur.pinned,
      patch.snoozeUntil !== undefined ? (patch.snoozeUntil || null) : cur.snooze_until,
      patch.userLocked !== undefined ? (patch.userLocked ? 1 : 0) : cur.user_locked,
      patch.deleted !== undefined ? (patch.deleted ? 1 : 0) : cur.deleted,
      patch.lastCallbackAt !== undefined ? (patch.lastCallbackAt || null) : cur.last_callback_at,
      patch.lastSynthesizedAt !== undefined ? (patch.lastSynthesizedAt || null) : cur.last_synthesized_at,
      patch.completedAt !== undefined ? (patch.completedAt || null) : cur.completed_at,
      patch.sortOrder !== undefined ? Number(patch.sortOrder) : Number(cur.sort_order),
      nextVersion,
      at,
      todoId,
    )
    if (bumpRev) bumpRevision()
    return getDailyTodo(todoId)
  }

  function softDeleteDailyTodo(todoId) {
    return updateDailyTodo(todoId, { deleted: true, userLocked: true, status: 'cancelled' })
  }

  function mapDailyTodoCallback(row) {
    if (!row) return null
    return {
      callbackId: Number(row.callback_id),
      eventKey: row.event_key ?? null,
      todoId: row.todo_id,
      channel: row.channel,
      actor: row.actor,
      status: row.status ?? null,
      phaseText: row.phase_text ?? null,
      progressPercent: row.progress_percent === null || row.progress_percent === undefined ? null : Number(row.progress_percent),
      todoProgress: parseJson(row.todo_progress_json, null),
      summary: row.summary ?? null,
      needsAttention: row.needs_attention === null || row.needs_attention === undefined ? null : Boolean(row.needs_attention),
      waitReason: row.wait_reason ?? null,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
    }
  }

  function getDailyTodoCallbackByEventKey(eventKey) {
    if (!eventKey) return null
    return mapDailyTodoCallback(db.prepare('SELECT * FROM daily_todo_callbacks WHERE event_key = ?').get(eventKey))
  }

  function appendDailyTodoCallback(entry = {}) {
    if (entry.eventKey) {
      const existing = getDailyTodoCallbackByEventKey(entry.eventKey)
      if (existing) return { callback: existing, replayed: true }
    }
    const at = entry.createdAt ?? iso()
    const info = db.prepare(`
      INSERT INTO daily_todo_callbacks(
        event_key, todo_id, channel, actor, status, phase_text, progress_percent,
        todo_progress_json, summary, needs_attention, wait_reason, payload_json, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      entry.eventKey || null,
      entry.todoId,
      ['ticket', 'session', 'webhook', 'tool', 'system'].includes(entry.channel) ? entry.channel : 'webhook',
      String(entry.actor ?? 'external').slice(0, 80),
      entry.status ?? null,
      entry.phaseText ? String(entry.phaseText).slice(0, 160) : null,
      entry.progressPercent === null || entry.progressPercent === undefined ? null : Math.max(0, Math.min(100, Math.round(Number(entry.progressPercent)))),
      entry.todoProgress ? JSON.stringify(entry.todoProgress) : null,
      entry.summary ? String(entry.summary).slice(0, 600) : null,
      entry.needsAttention === null || entry.needsAttention === undefined ? null : (entry.needsAttention ? 1 : 0),
      entry.waitReason ? String(entry.waitReason).slice(0, 80) : null,
      JSON.stringify(entry.payload ?? {}),
      at,
    )
    const row = db.prepare('SELECT * FROM daily_todo_callbacks WHERE callback_id = ?').get(Number(info.lastInsertRowid))
    return { callback: mapDailyTodoCallback(row), replayed: false }
  }

  function listDailyTodoCallbacks(todoId, limit = 30) {
    return db.prepare('SELECT * FROM daily_todo_callbacks WHERE todo_id = ? ORDER BY callback_id DESC LIMIT ?')
      .all(todoId, Math.max(1, Math.min(100, Number(limit) || 30)))
      .map(mapDailyTodoCallback)
  }

  function mapDailyTodoRun(row) {
    if (!row) return null
    return {
      runId: row.run_id,
      day: row.day,
      hourSlot: row.hour_slot,
      triggerKind: row.trigger_kind,
      inputFingerprint: row.input_fingerprint ?? null,
      status: row.status,
      modelCalled: Boolean(row.model_called),
      modelInfo: parseJson(row.model_info_json, null),
      durationMs: Number(row.duration_ms ?? 0),
      addedCount: Number(row.added_count ?? 0),
      updatedCount: Number(row.updated_count ?? 0),
      preservedLockedCount: Number(row.preserved_locked_count ?? 0),
      preservedFreshCallbackCount: Number(row.preserved_fresh_callback_count ?? 0),
      summary: parseJson(row.summary_json, {}),
      errorMessage: row.error_message ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    }
  }

  function insertDailyTodoRun(run = {}) {
    const at = run.startedAt ?? iso()
    const runId = run.runId || `tdr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    db.prepare(`
      INSERT INTO daily_todo_runs(
        run_id, day, hour_slot, trigger_kind, input_fingerprint, status,
        model_called, model_info_json, duration_ms, added_count, updated_count,
        preserved_locked_count, preserved_fresh_callback_count, summary_json,
        error_message, started_at, finished_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      runId,
      String(run.day || at.slice(0, 10)),
      String(run.hourSlot || at.slice(0, 13)),
      String(run.triggerKind || 'hourly'),
      run.inputFingerprint ?? null,
      run.status ?? 'running',
      run.modelCalled ? 1 : 0,
      run.modelInfo ? JSON.stringify(run.modelInfo) : null,
      Number(run.durationMs ?? 0),
      Number(run.addedCount ?? 0),
      Number(run.updatedCount ?? 0),
      Number(run.preservedLockedCount ?? 0),
      Number(run.preservedFreshCallbackCount ?? 0),
      JSON.stringify(run.summary ?? {}),
      run.errorMessage ?? null,
      at,
      run.finishedAt ?? null,
    )
    return mapDailyTodoRun(db.prepare('SELECT * FROM daily_todo_runs WHERE run_id = ?').get(runId))
  }

  function updateDailyTodoRun(runId, patch = {}) {
    const cur = db.prepare('SELECT * FROM daily_todo_runs WHERE run_id = ?').get(runId)
    if (!cur) return null
    db.prepare(`
      UPDATE daily_todo_runs SET
        input_fingerprint = ?,
        status = ?,
        model_called = ?,
        model_info_json = ?,
        duration_ms = ?,
        added_count = ?,
        updated_count = ?,
        preserved_locked_count = ?,
        preserved_fresh_callback_count = ?,
        summary_json = ?,
        error_message = ?,
        finished_at = ?
      WHERE run_id = ?
    `).run(
      patch.inputFingerprint !== undefined ? patch.inputFingerprint : cur.input_fingerprint,
      patch.status !== undefined ? patch.status : cur.status,
      patch.modelCalled !== undefined ? (patch.modelCalled ? 1 : 0) : cur.model_called,
      patch.modelInfo !== undefined ? (patch.modelInfo ? JSON.stringify(patch.modelInfo) : null) : cur.model_info_json,
      patch.durationMs !== undefined ? Number(patch.durationMs) : Number(cur.duration_ms),
      patch.addedCount !== undefined ? Number(patch.addedCount) : Number(cur.added_count),
      patch.updatedCount !== undefined ? Number(patch.updatedCount) : Number(cur.updated_count),
      patch.preservedLockedCount !== undefined ? Number(patch.preservedLockedCount) : Number(cur.preserved_locked_count),
      patch.preservedFreshCallbackCount !== undefined ? Number(patch.preservedFreshCallbackCount) : Number(cur.preserved_fresh_callback_count),
      patch.summary !== undefined ? JSON.stringify(patch.summary) : cur.summary_json,
      patch.errorMessage !== undefined ? patch.errorMessage : cur.error_message,
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at,
      runId,
    )
    return mapDailyTodoRun(db.prepare('SELECT * FROM daily_todo_runs WHERE run_id = ?').get(runId))
  }

  function latestDailyTodoRun({ day = null, status = null } = {}) {
    const where = []
    const params = []
    if (day) { where.push('day = ?'); params.push(day) }
    if (Array.isArray(status) && status.length) {
      where.push(`status IN (${status.map(() => '?').join(',')})`)
      params.push(...status)
    } else if (status) {
      where.push('status = ?')
      params.push(status)
    }
    const sql = `SELECT * FROM daily_todo_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT 1`
    return mapDailyTodoRun(db.prepare(sql).get(...params))
  }

  function listDailyTodoRuns({ day = null, limit = 24 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 24))
    if (day) {
      return db.prepare('SELECT * FROM daily_todo_runs WHERE day = ? ORDER BY started_at DESC, rowid DESC LIMIT ?').all(day, safeLimit).map(mapDailyTodoRun)
    }
    return db.prepare('SELECT * FROM daily_todo_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(safeLimit).map(mapDailyTodoRun)
  }

  // ------------------------------------------------------------ Schema v14: 今日下一步按需下钻版本水印缓存（daily_todo_drilldown_cache）

  function mapDrilldownCache(row) {
    if (!row) return null
    return {
      targetKind: row.target_kind,
      targetId: row.target_id,
      sourceWatermark: row.source_watermark,
      status: row.status,
      summaryText: row.summary_text ?? '',
      detail: parseJson(row.detail_json, {}) ?? {},
      fetchedAt: row.fetched_at,
      expiresAt: row.expires_at,
      hitCount: Number(row.hit_count ?? 0),
      lastHitAt: row.last_hit_at ?? null,
    }
  }

  function getDrilldownCache(targetKind, targetId, { watermark = null, nowMs = now(), touchHit = false } = {}) {
    const kind = String(targetKind ?? '').trim()
    const id = String(targetId ?? '').trim()
    if (!kind || !id) return null
    const row = db.prepare(`
      SELECT * FROM daily_todo_drilldown_cache
      WHERE target_kind = ? AND target_id = ?
    `).get(kind, id)
    if (!row) return null
    const nowIso = new Date(nowMs).toISOString()
    if (row.expires_at && String(row.expires_at) <= nowIso) return null
    if (watermark !== null && watermark !== undefined && String(row.source_watermark) !== String(watermark)) {
      return null
    }
    if (touchHit) {
      db.prepare(`
        UPDATE daily_todo_drilldown_cache
        SET hit_count = hit_count + 1, last_hit_at = ?
        WHERE target_kind = ? AND target_id = ?
      `).run(nowIso, kind, id)
      const updated = db.prepare(`
        SELECT * FROM daily_todo_drilldown_cache
        WHERE target_kind = ? AND target_id = ?
      `).get(kind, id)
      return mapDrilldownCache(updated)
    }
    return mapDrilldownCache(row)
  }

  function listDrilldownCache({ targetKind = null, nowMs = now(), includeExpired = false, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100))
    const where = []
    const params = []
    if (targetKind) {
      where.push('target_kind = ?')
      params.push(String(targetKind))
    }
    if (!includeExpired) {
      where.push('expires_at > ?')
      params.push(new Date(nowMs).toISOString())
    }
    const sql = `
      SELECT * FROM daily_todo_drilldown_cache
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY fetched_at DESC
      LIMIT ?
    `
    return db.prepare(sql).all(...params, safeLimit).map(mapDrilldownCache)
  }

  function upsertDrilldownCache({
    targetKind,
    targetId,
    sourceWatermark,
    status = 'ok',
    summaryText = '',
    detail = {},
    ttlMs = 24 * 3_600_000,
    nowMs = now(),
  } = {}) {
    const kind = String(targetKind ?? '').trim()
    const id = String(targetId ?? '').trim()
    const wm = String(sourceWatermark ?? '').trim()
    if (!kind || !id || !wm) throw new Error('upsertDrilldownCache requires targetKind, targetId and sourceWatermark')
    const safeStatus = ['ok', 'exhausted', 'unavailable'].includes(status) ? status : 'ok'
    const fetchedAt = new Date(nowMs).toISOString()
    const safeTtlMs = Math.max(60_000, Math.min(7 * 86_400_000, Number(ttlMs) || 24 * 3_600_000))
    const expiresAt = new Date(nowMs + safeTtlMs).toISOString()
    db.prepare(`
      INSERT INTO daily_todo_drilldown_cache(
        target_kind, target_id, source_watermark, status, summary_text, detail_json,
        fetched_at, expires_at, hit_count, last_hit_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
      ON CONFLICT(target_kind, target_id) DO UPDATE SET
        source_watermark = excluded.source_watermark,
        status = excluded.status,
        summary_text = excluded.summary_text,
        detail_json = excluded.detail_json,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at,
        hit_count = 0,
        last_hit_at = NULL
    `).run(
      kind,
      id,
      wm,
      safeStatus,
      String(summaryText ?? ''),
      JSON.stringify(detail && typeof detail === 'object' ? detail : {}),
      fetchedAt,
      expiresAt,
    )
    return getDrilldownCache(kind, id, { nowMs, touchHit: false })
  }

  function pruneExpiredDrilldownCache({ nowMs = now() } = {}) {
    const nowIso = new Date(nowMs).toISOString()
    const res = db.prepare('DELETE FROM daily_todo_drilldown_cache WHERE expires_at <= ?').run(nowIso)
    return { deleted: Number(res.changes ?? 0) }
  }

  // ------------------------------------------------------------ Schema v10: 动态计划生成 & 助理每日代办运行台账（daily_routine_runs）

  function mapDailyRoutineRun(row) {
    if (!row) return null
    return {
      runId: row.run_id,
      templateId: row.template_id,
      owner: row.owner,
      day: row.day,
      status: row.status,
      sessionId: row.session_id ?? null,
      todoId: row.todo_id ?? null,
      hasNewFindings: Boolean(row.has_new_findings),
      headline: row.headline ?? '',
      reportMarkdown: row.report_markdown ?? '',
      items: parseJson(row.items_json, []) ?? [],
      errorMessage: row.error_message ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    }
  }

  function insertDailyRoutineRun(run = {}) {
    const at = run.startedAt ?? iso()
    const runId = run.runId || `drr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const owner = run.owner === 'assistant' ? 'assistant' : 'user'
    const status = ['running', 'completed', 'failed', 'skipped', 'cancelled'].includes(run.status) ? run.status : 'running'
    db.prepare(`
      INSERT INTO daily_routine_runs(
        run_id, template_id, owner, day, status, session_id, todo_id,
        has_new_findings, headline, report_markdown, items_json,
        error_message, started_at, finished_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      runId,
      String(run.templateId),
      owner,
      String(run.day || at.slice(0, 10)),
      status,
      run.sessionId || null,
      run.todoId || null,
      run.hasNewFindings ? 1 : 0,
      String(run.headline ?? '').trim().slice(0, 400),
      String(run.reportMarkdown ?? '').slice(0, 50_000),
      JSON.stringify(Array.isArray(run.items) ? run.items : []),
      run.errorMessage ? String(run.errorMessage).slice(0, 600) : null,
      at,
      run.finishedAt ?? null,
    )
    return mapDailyRoutineRun(db.prepare('SELECT * FROM daily_routine_runs WHERE run_id = ?').get(runId))
  }

  function updateDailyRoutineRun(runId, patch = {}) {
    const cur = db.prepare('SELECT * FROM daily_routine_runs WHERE run_id = ?').get(runId)
    if (!cur) return null
    db.prepare(`
      UPDATE daily_routine_runs SET
        status = ?,
        session_id = ?,
        todo_id = ?,
        has_new_findings = ?,
        headline = ?,
        report_markdown = ?,
        items_json = ?,
        error_message = ?,
        finished_at = ?
      WHERE run_id = ?
    `).run(
      patch.status !== undefined && ['running', 'completed', 'failed', 'skipped', 'cancelled'].includes(patch.status) ? patch.status : cur.status,
      patch.sessionId !== undefined ? (patch.sessionId || null) : cur.session_id,
      patch.todoId !== undefined ? (patch.todoId || null) : cur.todo_id,
      patch.hasNewFindings !== undefined ? (patch.hasNewFindings ? 1 : 0) : cur.has_new_findings,
      patch.headline !== undefined ? String(patch.headline ?? '').trim().slice(0, 400) : cur.headline,
      patch.reportMarkdown !== undefined ? String(patch.reportMarkdown ?? '').slice(0, 50_000) : cur.report_markdown,
      patch.items !== undefined ? JSON.stringify(Array.isArray(patch.items) ? patch.items : []) : cur.items_json,
      patch.errorMessage !== undefined ? (patch.errorMessage ? String(patch.errorMessage).slice(0, 600) : null) : cur.error_message,
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at,
      runId,
    )
    return mapDailyRoutineRun(db.prepare('SELECT * FROM daily_routine_runs WHERE run_id = ?').get(runId))
  }

  function getDailyRoutineRun(runId) {
    if (!runId) return null
    return mapDailyRoutineRun(db.prepare('SELECT * FROM daily_routine_runs WHERE run_id = ?').get(runId))
  }

  function latestDailyRoutineRun({ templateId = null, owner = null, day = null, status = null } = {}) {
    const where = []
    const params = []
    if (templateId) { where.push('template_id = ?'); params.push(templateId) }
    if (owner) { where.push('owner = ?'); params.push(owner) }
    if (day) { where.push('day = ?'); params.push(day) }
    if (Array.isArray(status) && status.length) {
      where.push(`status IN (${status.map(() => '?').join(',')})`)
      params.push(...status)
    } else if (status) {
      where.push('status = ?')
      params.push(status)
    }
    const sql = `SELECT * FROM daily_routine_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT 1`
    return mapDailyRoutineRun(db.prepare(sql).get(...params))
  }

  function listDailyRoutineRuns({ templateId = null, owner = null, day = null, status = null, limit = 30 } = {}) {
    const where = []
    const params = []
    if (templateId) { where.push('template_id = ?'); params.push(templateId) }
    if (owner) { where.push('owner = ?'); params.push(owner) }
    if (day) { where.push('day = ?'); params.push(day) }
    if (Array.isArray(status) && status.length) {
      where.push(`status IN (${status.map(() => '?').join(',')})`)
      params.push(...status)
    } else if (status) {
      where.push('status = ?')
      params.push(status)
    }
    params.push(Math.max(1, Math.min(200, Number(limit) || 30)))
    const sql = `SELECT * FROM daily_routine_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT ?`
    return db.prepare(sql).all(...params).map(mapDailyRoutineRun)
  }

  function isRoutineSessionId(sessionId) {
    if (!sessionId) return false
    return Boolean(db.prepare('SELECT 1 FROM daily_routine_runs WHERE session_id = ? LIMIT 1').get(String(sessionId)))
  }

  function listRoutineSessionIds(limit = 500) {
    return db.prepare('SELECT DISTINCT session_id FROM daily_routine_runs WHERE session_id IS NOT NULL ORDER BY started_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(2000, Number(limit) || 500)))
      .map((r) => String(r.session_id))
  }

  // ------------------------------------------------------------ Schema v12: 四层资源拓扑与云算力自保护沙箱注册表

  function mapInfraComputeUnit(row) {
    if (!row) return null
    return {
      id: row.unit_id,
      unitId: row.unit_id,
      name: row.name,
      kind: row.kind,
      trustTier: row.trust_tier,
      sandboxProfile: row.sandbox_profile,
      status: row.status,
      availability: row.availability,
      role: row.role || '',
      notes: row.notes || '',
      specs: parseJson(row.specs_json, {}),
      capabilities: parseJson(row.capabilities_json, []),
      lastProbe: row.last_probe_json ? parseJson(row.last_probe_json, null) : null,
      metadata: parseJson(row.metadata_json, {}),
      version: Number(row.version ?? 1),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function mapInfraStorageUnit(row) {
    if (!row) return null
    const metadata = parseJson(row.metadata_json, {})
    return {
      id: row.unit_id,
      unitId: row.unit_id,
      name: row.name,
      kind: row.kind,
      trustTier: row.trust_tier,
      status: row.status,
      capacityGB: row.capacity_gb === null || row.capacity_gb === undefined ? null : Number(row.capacity_gb),
      capacityTB: metadata?.capacityTB !== undefined ? Number(metadata.capacityTB) : null,
      usedGB: row.used_gb === null || row.used_gb === undefined ? null : Number(row.used_gb),
      availGB: row.avail_gb === null || row.avail_gb === undefined ? null : Number(row.avail_gb),
      connector: row.connector || '',
      role: row.role || '',
      zones: parseJson(row.zones_json, []),
      currentFootprint: parseJson(row.footprint_json, {}),
      metadata,
      version: Number(row.version ?? 1),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function mapInfraTaskMapping(row) {
    if (!row) return null
    return {
      taskId: row.task_id,
      name: row.name,
      schedule: row.schedule || '',
      executionMode: row.execution_mode || 'deterministic_0llm',
      preferredCompute: row.preferred_compute || 'cu:local-mac',
      currentCompute: row.current_compute || 'cu:local-mac',
      fallbackCompute: row.fallback_compute || 'cu:local-mac',
      sandboxProfile: row.sandbox_profile || 'v1',
      sandboxZone: row.sandbox_zone || '',
      trustBoundary: row.trust_boundary || '',
      computeReason: row.compute_reason || '',
      dataPolicy: parseJson(row.data_policy_json, {}),
      templateId: row.template_id ?? null,
      matterId: row.matter_id ?? null,
      localScheduleId: row.local_schedule_id ?? null,
      lastIncident: row.last_incident_json ? parseJson(row.last_incident_json, null) : null,
      status: row.status || 'planned',
      metadata: parseJson(row.metadata_json, {}),
      version: Number(row.version ?? 1),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function mapSandboxProfile(row) {
    if (!row) return null
    return {
      version: row.version,
      name: row.name,
      status: row.status,
      isActive: Boolean(row.is_active),
      defenseRings: parseJson(row.defense_rings_json, {}),
      additions: parseJson(row.additions_json, []),
      rules: parseJson(row.rules_json, {}),
      changelog: row.changelog || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function mapSandboxQuarantine(row) {
    if (!row) return null
    return {
      quarantineId: row.quarantine_id,
      taskId: row.task_id,
      computeUnitId: row.compute_unit_id ?? null,
      sandboxVersion: row.sandbox_version || 'v1',
      sourcePath: row.source_path ?? null,
      envelopeSha256: row.envelope_sha256 || '',
      riskLevel: row.risk_level || 'high',
      violations: parseJson(row.violations_json, []),
      rawPreview: row.raw_preview || '',
      rawEnvelope: parseJson(row.raw_envelope_json, {}),
      status: row.status || 'quarantined',
      resolutionNote: row.resolution_note ?? null,
      detectedAt: row.detected_at,
      resolvedAt: row.resolved_at ?? null,
    }
  }

  function mapSandboxAuditRun(row) {
    if (!row) return null
    return {
      auditId: row.audit_id,
      auditKind: row.audit_kind,
      sandboxVersion: row.sandbox_version || 'v1',
      taskId: row.task_id ?? null,
      status: row.status,
      totalChecks: Number(row.total_checks ?? 0),
      passedChecks: Number(row.passed_checks ?? 0),
      failedChecks: Number(row.failed_checks ?? 0),
      redTeamLeaks: Number(row.red_team_leaks ?? 0),
      summary: row.summary || '',
      checks: parseJson(row.checks_json, []),
      metadata: parseJson(row.metadata_json, {}),
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    }
  }

  function listInfraComputeUnits({ kind = null, trustTier = null, status = null } = {}) {
    const where = []
    const params = []
    if (kind) { where.push('kind = ?'); params.push(String(kind)) }
    if (trustTier) { where.push('trust_tier = ?'); params.push(String(trustTier)) }
    if (status) { where.push('status = ?'); params.push(String(status)) }
    const sql = `SELECT * FROM infra_compute_units ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE WHEN trust_tier = 'trusted_local_brain' THEN 0 ELSE 1 END, unit_id ASC`
    return db.prepare(sql).all(...params).map(mapInfraComputeUnit)
  }

  function getInfraComputeUnit(unitId) {
    if (!unitId) return null
    return mapInfraComputeUnit(db.prepare('SELECT * FROM infra_compute_units WHERE unit_id = ?').get(String(unitId)))
  }

  function upsertInfraComputeUnit(input = {}, { skipRevisionBump = false } = {}) {
    const unitId = String(input.unitId ?? input.id ?? '').trim()
    if (!unitId) throw new MemoryRuleError('invalid_compute_unit', '算力单元 id 必填')
    const cur = db.prepare('SELECT * FROM infra_compute_units WHERE unit_id = ?').get(unitId)
    const ts = iso()
    const existing = cur ? mapInfraComputeUnit(cur) : null
    const name = String(input.name ?? existing?.name ?? unitId).trim()
    const kind = String(input.kind ?? existing?.kind ?? 'cloud_ci_cron').trim()
    const trustTier = String(input.trustTier ?? existing?.trustTier ?? 'untrusted_ephemeral_cloud').trim()
    const sandboxProfile = String(input.sandboxProfile ?? existing?.sandboxProfile ?? 'v1').trim()
    const status = String(input.status ?? existing?.status ?? 'unknown').trim()
    const availability = String(input.availability ?? existing?.availability ?? 'unknown').trim()
    const role = String(input.role ?? existing?.role ?? '').trim()
    const notes = String(input.notes ?? existing?.notes ?? '').trim()
    const specs = input.specs !== undefined ? (input.specs && typeof input.specs === 'object' ? input.specs : {}) : (existing?.specs ?? {})
    const capabilities = input.capabilities !== undefined
      ? (Array.isArray(input.capabilities) ? input.capabilities.map((v) => String(v)) : [])
      : (existing?.capabilities ?? [])
    const lastProbe = input.lastProbe !== undefined ? input.lastProbe : (existing?.lastProbe ?? null)
    const metadata = input.metadata !== undefined
      ? { ...(existing?.metadata ?? {}), ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}) }
      : (existing?.metadata ?? {})

    if (cur) {
      db.prepare(`
        UPDATE infra_compute_units SET
          name = ?, kind = ?, trust_tier = ?, sandbox_profile = ?, status = ?,
          availability = ?, role = ?, notes = ?, specs_json = ?, capabilities_json = ?,
          last_probe_json = ?, metadata_json = ?, version = version + 1, updated_at = ?
        WHERE unit_id = ?
      `).run(
        name, kind, trustTier, sandboxProfile, status,
        availability, role, notes, JSON.stringify(specs), JSON.stringify(capabilities),
        lastProbe ? JSON.stringify(lastProbe) : null, JSON.stringify(metadata), ts, unitId,
      )
    } else {
      db.prepare(`
        INSERT INTO infra_compute_units(
          unit_id, name, kind, trust_tier, sandbox_profile, status,
          availability, role, notes, specs_json, capabilities_json,
          last_probe_json, metadata_json, version, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
      `).run(
        unitId, name, kind, trustTier, sandboxProfile, status,
        availability, role, notes, JSON.stringify(specs), JSON.stringify(capabilities),
        lastProbe ? JSON.stringify(lastProbe) : null, JSON.stringify(metadata), ts, ts,
      )
    }
    if (!skipRevisionBump) bumpRevision()
    return getInfraComputeUnit(unitId)
  }

  function deleteInfraComputeUnit(unitId) {
    const res = db.prepare('DELETE FROM infra_compute_units WHERE unit_id = ?').run(String(unitId))
    if (res.changes > 0) bumpRevision()
    return { deleted: res.changes > 0, unitId: String(unitId) }
  }

  function listInfraStorageUnits({ kind = null, status = null } = {}) {
    const where = []
    const params = []
    if (kind) { where.push('kind = ?'); params.push(String(kind)) }
    if (status) { where.push('status = ?'); params.push(String(status)) }
    const sql = `SELECT * FROM infra_storage_units ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE WHEN kind = 'local_fs' THEN 0 WHEN kind = 'cloud_drive' THEN 1 ELSE 2 END, unit_id ASC`
    return db.prepare(sql).all(...params).map(mapInfraStorageUnit)
  }

  function getInfraStorageUnit(unitId) {
    if (!unitId) return null
    return mapInfraStorageUnit(db.prepare('SELECT * FROM infra_storage_units WHERE unit_id = ?').get(String(unitId)))
  }

  function upsertInfraStorageUnit(input = {}, { skipRevisionBump = false } = {}) {
    const unitId = String(input.unitId ?? input.id ?? '').trim()
    if (!unitId) throw new MemoryRuleError('invalid_storage_unit', '存储单元 id 必填')
    const cur = db.prepare('SELECT * FROM infra_storage_units WHERE unit_id = ?').get(unitId)
    const ts = iso()
    const existing = cur ? mapInfraStorageUnit(cur) : null
    const name = String(input.name ?? existing?.name ?? unitId).trim()
    const kind = String(input.kind ?? existing?.kind ?? 'cloud_drive').trim()
    const trustTier = String(input.trustTier ?? existing?.trustTier ?? 'partitioned_encrypted_cloud').trim()
    const status = String(input.status ?? existing?.status ?? 'unknown').trim()
    const capacityTB = input.capacityTB !== undefined && input.capacityTB !== null ? Number(input.capacityTB) : existing?.capacityTB
    const capacityGB = input.capacityGB !== undefined && input.capacityGB !== null
      ? Number(input.capacityGB)
      : (capacityTB !== null && capacityTB !== undefined && Number.isFinite(capacityTB) ? capacityTB * 1024 : (existing?.capacityGB ?? null))
    const usedGB = input.usedGB !== undefined ? (input.usedGB === null ? null : Number(input.usedGB)) : (existing?.usedGB ?? null)
    const availGB = input.availGB !== undefined ? (input.availGB === null ? null : Number(input.availGB)) : (existing?.availGB ?? null)
    const connector = String(input.connector ?? existing?.connector ?? '').trim()
    const role = String(input.role ?? existing?.role ?? '').trim()
    const zones = input.zones !== undefined ? (Array.isArray(input.zones) ? input.zones : []) : (existing?.zones ?? [])
    const footprint = input.currentFootprint !== undefined
      ? (input.currentFootprint && typeof input.currentFootprint === 'object' ? input.currentFootprint : {})
      : (existing?.currentFootprint ?? {})
    const extraMeta = {}
    if (capacityTB !== null && capacityTB !== undefined && Number.isFinite(capacityTB)) extraMeta.capacityTB = capacityTB
    if (input.driveUsedGB !== undefined) extraMeta.driveUsedGB = input.driveUsedGB
    if (input.verifiedViaBrowserAt !== undefined) extraMeta.verifiedViaBrowserAt = input.verifiedViaBrowserAt
    const metadata = {
      ...(existing?.metadata ?? {}),
      ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      ...extraMeta,
    }

    if (cur) {
      db.prepare(`
        UPDATE infra_storage_units SET
          name = ?, kind = ?, trust_tier = ?, status = ?,
          capacity_gb = ?, used_gb = ?, avail_gb = ?,
          connector = ?, role = ?, zones_json = ?, footprint_json = ?,
          metadata_json = ?, version = version + 1, updated_at = ?
        WHERE unit_id = ?
      `).run(
        name, kind, trustTier, status,
        capacityGB, usedGB, availGB,
        connector, role, JSON.stringify(zones), JSON.stringify(footprint),
        JSON.stringify(metadata), ts, unitId,
      )
    } else {
      db.prepare(`
        INSERT INTO infra_storage_units(
          unit_id, name, kind, trust_tier, status,
          capacity_gb, used_gb, avail_gb,
          connector, role, zones_json, footprint_json,
          metadata_json, version, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
      `).run(
        unitId, name, kind, trustTier, status,
        capacityGB, usedGB, availGB,
        connector, role, JSON.stringify(zones), JSON.stringify(footprint),
        JSON.stringify(metadata), ts, ts,
      )
    }
    if (!skipRevisionBump) bumpRevision()
    return getInfraStorageUnit(unitId)
  }

  function deleteInfraStorageUnit(unitId) {
    const res = db.prepare('DELETE FROM infra_storage_units WHERE unit_id = ?').run(String(unitId))
    if (res.changes > 0) bumpRevision()
    return { deleted: res.changes > 0, unitId: String(unitId) }
  }

  function listInfraTaskMappings({ currentCompute = null, status = null } = {}) {
    const where = []
    const params = []
    if (currentCompute) { where.push('current_compute = ?'); params.push(String(currentCompute)) }
    if (status) { where.push('status = ?'); params.push(String(status)) }
    const sql = `SELECT * FROM infra_task_mappings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY task_id ASC`
    return db.prepare(sql).all(...params).map(mapInfraTaskMapping)
  }

  function getInfraTaskMapping(taskId) {
    if (!taskId) return null
    return mapInfraTaskMapping(db.prepare('SELECT * FROM infra_task_mappings WHERE task_id = ?').get(String(taskId)))
  }

  function upsertInfraTaskMapping(input = {}, { skipRevisionBump = false } = {}) {
    const taskId = String(input.taskId ?? input.id ?? '').trim()
    if (!taskId) throw new MemoryRuleError('invalid_task_mapping', '任务映射 taskId 必填')
    const cur = db.prepare('SELECT * FROM infra_task_mappings WHERE task_id = ?').get(taskId)
    const ts = iso()
    const existing = cur ? mapInfraTaskMapping(cur) : null
    const name = String(input.name ?? existing?.name ?? taskId).trim()
    const schedule = String(input.schedule ?? existing?.schedule ?? '').trim()
    const executionMode = String(input.executionMode ?? existing?.executionMode ?? 'deterministic_0llm').trim()
    const preferredCompute = String(input.preferredCompute ?? existing?.preferredCompute ?? 'cu:local-mac').trim()
    const currentCompute = String(input.currentCompute ?? existing?.currentCompute ?? 'cu:local-mac').trim()
    const fallbackCompute = String(input.fallbackCompute ?? existing?.fallbackCompute ?? 'cu:local-mac').trim()
    const sandboxProfile = String(input.sandboxProfile ?? existing?.sandboxProfile ?? 'v1').trim()
    const sandboxZone = String(input.sandboxZone ?? existing?.sandboxZone ?? '').trim()
    const trustBoundary = String(input.trustBoundary ?? existing?.trustBoundary ?? '').trim()
    const computeReason = String(input.computeReason ?? existing?.computeReason ?? '').trim()
    const dataPolicy = input.dataPolicy !== undefined
      ? (input.dataPolicy && typeof input.dataPolicy === 'object' ? input.dataPolicy : {})
      : (existing?.dataPolicy ?? {})
    const templateId = input.templateId !== undefined ? (input.templateId ? String(input.templateId) : null) : (existing?.templateId ?? null)
    const matterId = input.matterId !== undefined ? (input.matterId ? String(input.matterId) : null) : (existing?.matterId ?? null)
    const localScheduleId = input.localScheduleId !== undefined
      ? (input.localScheduleId ? String(input.localScheduleId) : null)
      : (existing?.localScheduleId ?? null)
    const lastIncident = input.lastIncident !== undefined ? input.lastIncident : (existing?.lastIncident ?? null)
    const status = String(input.status ?? existing?.status ?? 'planned').trim()
    const metadata = input.metadata !== undefined
      ? { ...(existing?.metadata ?? {}), ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}) }
      : (existing?.metadata ?? {})

    if (cur) {
      db.prepare(`
        UPDATE infra_task_mappings SET
          name = ?, schedule = ?, execution_mode = ?,
          preferred_compute = ?, current_compute = ?, fallback_compute = ?,
          sandbox_profile = ?, sandbox_zone = ?, trust_boundary = ?,
          compute_reason = ?, data_policy_json = ?, template_id = ?, matter_id = ?,
          local_schedule_id = ?, last_incident_json = ?, status = ?, metadata_json = ?,
          version = version + 1, updated_at = ?
        WHERE task_id = ?
      `).run(
        name, schedule, executionMode,
        preferredCompute, currentCompute, fallbackCompute,
        sandboxProfile, sandboxZone, trustBoundary,
        computeReason, JSON.stringify(dataPolicy), templateId, matterId,
        localScheduleId, lastIncident ? JSON.stringify(lastIncident) : null, status, JSON.stringify(metadata),
        ts, taskId,
      )
    } else {
      db.prepare(`
        INSERT INTO infra_task_mappings(
          task_id, name, schedule, execution_mode,
          preferred_compute, current_compute, fallback_compute,
          sandbox_profile, sandbox_zone, trust_boundary,
          compute_reason, data_policy_json, template_id, matter_id,
          local_schedule_id, last_incident_json, status, metadata_json,
          version, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
      `).run(
        taskId, name, schedule, executionMode,
        preferredCompute, currentCompute, fallbackCompute,
        sandboxProfile, sandboxZone, trustBoundary,
        computeReason, JSON.stringify(dataPolicy), templateId, matterId,
        localScheduleId, lastIncident ? JSON.stringify(lastIncident) : null, status, JSON.stringify(metadata),
        ts, ts,
      )
    }
    if (!skipRevisionBump) bumpRevision()
    return getInfraTaskMapping(taskId)
  }

  function deleteInfraTaskMapping(taskId) {
    const res = db.prepare('DELETE FROM infra_task_mappings WHERE task_id = ?').run(String(taskId))
    if (res.changes > 0) bumpRevision()
    return { deleted: res.changes > 0, taskId: String(taskId) }
  }

  function listSandboxProfiles() {
    return db.prepare('SELECT * FROM sandbox_profiles ORDER BY version ASC').all().map(mapSandboxProfile)
  }

  function getSandboxProfile(version) {
    if (!version) return null
    return mapSandboxProfile(db.prepare('SELECT * FROM sandbox_profiles WHERE version = ?').get(String(version)))
  }

  function getActiveSandboxProfile() {
    const active = db.prepare('SELECT * FROM sandbox_profiles WHERE is_active = 1 LIMIT 1').get()
    if (active) return mapSandboxProfile(active)
    const fallback = db.prepare('SELECT * FROM sandbox_profiles ORDER BY version ASC LIMIT 1').get()
    return mapSandboxProfile(fallback)
  }

  function upsertSandboxProfile(input = {}, { skipRevisionBump = false } = {}) {
    const version = String(input.version ?? '').trim()
    if (!version) throw new MemoryRuleError('invalid_sandbox_profile', '沙箱规范 version 必填')
    return withImmediateTx(() => {
      const cur = db.prepare('SELECT * FROM sandbox_profiles WHERE version = ?').get(version)
      const ts = iso()
      const existing = cur ? mapSandboxProfile(cur) : null
      const name = String(input.name ?? existing?.name ?? `Sandbox ${version}`).trim()
      const status = String(input.status ?? existing?.status ?? 'planned').trim()
      const isActive = input.isActive !== undefined ? (input.isActive ? 1 : 0) : (existing?.isActive ? 1 : 0)
      const defenseRings = input.defenseRings !== undefined
        ? (input.defenseRings && typeof input.defenseRings === 'object' ? input.defenseRings : {})
        : (existing?.defenseRings ?? {})
      const additions = input.additions !== undefined
        ? (Array.isArray(input.additions) ? input.additions : [])
        : (existing?.additions ?? [])
      const rules = input.rules !== undefined
        ? (input.rules && typeof input.rules === 'object' ? input.rules : {})
        : (existing?.rules ?? {})
      const changelog = String(input.changelog ?? existing?.changelog ?? '').trim()

      if (isActive) {
        db.prepare('UPDATE sandbox_profiles SET is_active = 0 WHERE version != ?').run(version)
      }
      if (cur) {
        db.prepare(`
          UPDATE sandbox_profiles SET
            name = ?, status = ?, is_active = ?,
            defense_rings_json = ?, additions_json = ?, rules_json = ?,
            changelog = ?, updated_at = ?
          WHERE version = ?
        `).run(name, status, isActive, JSON.stringify(defenseRings), JSON.stringify(additions), JSON.stringify(rules), changelog, ts, version)
      } else {
        db.prepare(`
          INSERT INTO sandbox_profiles(
            version, name, status, is_active,
            defense_rings_json, additions_json, rules_json,
            changelog, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(version, name, status, isActive, JSON.stringify(defenseRings), JSON.stringify(additions), JSON.stringify(rules), changelog, ts, ts)
      }
      if (!skipRevisionBump) bumpRevision()
      return getSandboxProfile(version)
    })
  }

  function setActiveSandboxProfile(version) {
    const ver = String(version ?? '').trim()
    const target = getSandboxProfile(ver)
    if (!target) throw new MemoryRuleError('sandbox_profile_not_found', `未找到沙箱规范版本 ${ver}`)
    return withImmediateTx(() => {
      const ts = iso()
      db.prepare('UPDATE sandbox_profiles SET is_active = 0').run()
      db.prepare(`UPDATE sandbox_profiles SET is_active = 1, status = CASE WHEN status IN ('planned', 'implementing') THEN 'active' ELSE status END, updated_at = ? WHERE version = ?`).run(ts, ver)
      bumpRevision()
      return getSandboxProfile(ver)
    })
  }

  function insertSandboxQuarantine(entry = {}) {
    const quarantineId = String(entry.quarantineId || `sq_${randomUUID().replace(/-/g, '').slice(0, 14)}`)
    const taskId = String(entry.taskId || 'unknown').trim()
    const riskLevel = ['low', 'medium', 'high', 'critical'].includes(entry.riskLevel) ? entry.riskLevel : 'high'
    const detectedAt = String(entry.detectedAt || iso())
    const rawStr = typeof entry.rawEnvelope === 'string'
      ? entry.rawEnvelope
      : JSON.stringify(entry.rawEnvelope ?? {})
    const cappedRaw = rawStr.length > 65_536 ? JSON.stringify({ truncated: true, preview: rawStr.slice(0, 64_000) }) : rawStr
    const rawPreview = String(entry.rawPreview ?? rawStr.slice(0, 1024)).slice(0, 16_384)
    db.prepare(`
      INSERT INTO sandbox_quarantine(
        quarantine_id, task_id, compute_unit_id, sandbox_version, source_path,
        envelope_sha256, risk_level, violations_json, raw_preview, raw_envelope_json,
        status, resolution_note, detected_at, resolved_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      quarantineId,
      taskId,
      entry.computeUnitId ? String(entry.computeUnitId) : null,
      String(entry.sandboxVersion || 'v1'),
      entry.sourcePath ? String(entry.sourcePath) : null,
      String(entry.envelopeSha256 || ''),
      riskLevel,
      JSON.stringify(Array.isArray(entry.violations) ? entry.violations : []),
      rawPreview,
      cappedRaw,
      'quarantined',
      null,
      detectedAt,
      null,
    )
    bumpRevision()
    return getSandboxQuarantine(quarantineId)
  }

  function getSandboxQuarantine(quarantineId) {
    if (!quarantineId) return null
    return mapSandboxQuarantine(db.prepare('SELECT * FROM sandbox_quarantine WHERE quarantine_id = ?').get(String(quarantineId)))
  }

  function listSandboxQuarantine({ status = null, taskId = null, limit = 50 } = {}) {
    const where = []
    const params = []
    if (status) { where.push('status = ?'); params.push(String(status)) }
    if (taskId) { where.push('task_id = ?'); params.push(String(taskId)) }
    params.push(Math.max(1, Math.min(200, Number(limit) || 50)))
    const sql = `SELECT * FROM sandbox_quarantine ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY detected_at DESC, rowid DESC LIMIT ?`
    return db.prepare(sql).all(...params).map(mapSandboxQuarantine)
  }

  function countSandboxQuarantine({ status = 'quarantined' } = {}) {
    const row = status
      ? db.prepare('SELECT COUNT(*) AS cnt FROM sandbox_quarantine WHERE status = ?').get(String(status))
      : db.prepare('SELECT COUNT(*) AS cnt FROM sandbox_quarantine').get()
    return Number(row?.cnt ?? 0)
  }

  function resolveSandboxQuarantine(quarantineId, { status = 'reviewed_dismissed', resolutionNote = '' } = {}) {
    const validStatuses = ['quarantined', 'reviewed_dismissed', 'reviewed_confirmed_attack', 'reprocessed']
    const nextStatus = validStatuses.includes(status) ? status : 'reviewed_dismissed'
    const cur = db.prepare('SELECT 1 FROM sandbox_quarantine WHERE quarantine_id = ?').get(String(quarantineId))
    if (!cur) throw new MemoryRuleError('quarantine_not_found', `隔离记录 ${quarantineId} 不存在`)
    const ts = iso()
    db.prepare(`
      UPDATE sandbox_quarantine
      SET status = ?, resolution_note = ?, resolved_at = ?
      WHERE quarantine_id = ?
    `).run(nextStatus, String(resolutionNote || '').slice(0, 1000), nextStatus === 'quarantined' ? null : ts, String(quarantineId))
    bumpRevision()
    return getSandboxQuarantine(quarantineId)
  }

  function insertSandboxAuditRun(run = {}) {
    const auditId = String(run.auditId || `sa_${randomUUID().replace(/-/g, '').slice(0, 14)}`)
    const validKinds = ['self_check', 'red_team', 'envelope_ingest', 'sync_check', 'profile_upgrade']
    const auditKind = validKinds.includes(run.auditKind) ? run.auditKind : 'self_check'
    const validStatuses = ['passed', 'warning', 'failed', 'blocked']
    const status = validStatuses.includes(run.status) ? run.status : 'passed'
    const startedAt = String(run.startedAt || iso())
    const finishedAt = run.finishedAt === undefined ? startedAt : (run.finishedAt ? String(run.finishedAt) : null)
    db.prepare(`
      INSERT INTO sandbox_audit_runs(
        audit_id, audit_kind, sandbox_version, task_id, status,
        total_checks, passed_checks, failed_checks, red_team_leaks,
        summary, checks_json, metadata_json, started_at, finished_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      auditId,
      auditKind,
      String(run.sandboxVersion || 'v1'),
      run.taskId ? String(run.taskId) : null,
      status,
      Number(run.totalChecks ?? 0),
      Number(run.passedChecks ?? 0),
      Number(run.failedChecks ?? 0),
      Number(run.redTeamLeaks ?? 0),
      String(run.summary || '').slice(0, 2000),
      JSON.stringify(Array.isArray(run.checks) ? run.checks : []),
      JSON.stringify(run.metadata && typeof run.metadata === 'object' ? run.metadata : {}),
      startedAt,
      finishedAt,
    )
    bumpRevision()
    return getSandboxAuditRun(auditId)
  }

  function getSandboxAuditRun(auditId) {
    if (!auditId) return null
    return mapSandboxAuditRun(db.prepare('SELECT * FROM sandbox_audit_runs WHERE audit_id = ?').get(String(auditId)))
  }

  function latestSandboxAuditRun({ auditKind = null, taskId = null } = {}) {
    const where = []
    const params = []
    if (auditKind) { where.push('audit_kind = ?'); params.push(String(auditKind)) }
    if (taskId) { where.push('task_id = ?'); params.push(String(taskId)) }
    const sql = `SELECT * FROM sandbox_audit_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT 1`
    return mapSandboxAuditRun(db.prepare(sql).get(...params))
  }

  function listSandboxAuditRuns({ auditKind = null, taskId = null, status = null, limit = 30 } = {}) {
    const where = []
    const params = []
    if (auditKind) { where.push('audit_kind = ?'); params.push(String(auditKind)) }
    if (taskId) { where.push('task_id = ?'); params.push(String(taskId)) }
    if (status) { where.push('status = ?'); params.push(String(status)) }
    params.push(Math.max(1, Math.min(200, Number(limit) || 30)))
    const sql = `SELECT * FROM sandbox_audit_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT ?`
    return db.prepare(sql).all(...params).map(mapSandboxAuditRun)
  }

  /**
   * 从 infra-topology.json 结构无损导入四层资源与沙箱规范。
   * 默认 overwrite=false：绝不覆盖 SQLite 中已存在的记录（保留人工或运行时修改）。
   */
  function importInfraTopologyData(topology = {}, { overwrite = false } = {}) {
    if (!topology || typeof topology !== 'object') {
      return { imported: { computeUnits: 0, storageUnits: 0, taskMappings: 0, sandboxProfiles: 0 }, skipped: { computeUnits: 0, storageUnits: 0, taskMappings: 0, sandboxProfiles: 0 } }
    }
    return withImmediateTx(() => {
      const imported = { computeUnits: 0, storageUnits: 0, taskMappings: 0, sandboxProfiles: 0 }
      const skipped = { computeUnits: 0, storageUnits: 0, taskMappings: 0, sandboxProfiles: 0 }

      if (topology.directives || topology.architecture || topology.schemaVersion) {
        const curMeta = getMeta('infra_topology_meta', null)
        if (!curMeta || overwrite) {
          setMeta('infra_topology_meta', {
            schemaVersion: topology.schemaVersion ?? 2,
            directives: topology.directives ?? {},
            architecture: topology.architecture ?? {},
          })
        }
      }

      const activeVer = String(topology.sandboxProfiles?.activeVersion ?? 'v1').trim()
      const profiles = Array.isArray(topology.sandboxProfiles?.profiles) ? topology.sandboxProfiles.profiles : []
      const hasAnyActive = Boolean(db.prepare('SELECT 1 FROM sandbox_profiles WHERE is_active = 1 LIMIT 1').get())
      for (const p of profiles) {
        const ver = String(p?.version ?? '').trim()
        if (!ver) continue
        if (!overwrite && getSandboxProfile(ver)) {
          skipped.sandboxProfiles += 1
          continue
        }
        upsertSandboxProfile({
          ...p,
          isActive: !hasAnyActive && ver === activeVer,
        }, { skipRevisionBump: true })
        imported.sandboxProfiles += 1
      }

      for (const cu of (Array.isArray(topology.computeUnits) ? topology.computeUnits : [])) {
        const id = String(cu?.id ?? cu?.unitId ?? '').trim()
        if (!id) continue
        if (!overwrite && getInfraComputeUnit(id)) {
          skipped.computeUnits += 1
          continue
        }
        upsertInfraComputeUnit(cu, { skipRevisionBump: true })
        imported.computeUnits += 1
      }

      for (const st of (Array.isArray(topology.storageUnits) ? topology.storageUnits : [])) {
        const id = String(st?.id ?? st?.unitId ?? '').trim()
        if (!id) continue
        if (!overwrite && getInfraStorageUnit(id)) {
          skipped.storageUnits += 1
          continue
        }
        upsertInfraStorageUnit(st, { skipRevisionBump: true })
        imported.storageUnits += 1
      }

      for (const tm of (Array.isArray(topology.taskMappings) ? topology.taskMappings : [])) {
        const id = String(tm?.taskId ?? tm?.id ?? '').trim()
        if (!id) continue
        if (!overwrite && getInfraTaskMapping(id)) {
          skipped.taskMappings += 1
          continue
        }
        upsertInfraTaskMapping(tm, { skipRevisionBump: true })
        imported.taskMappings += 1
      }

      const totalImported = imported.computeUnits + imported.storageUnits + imported.taskMappings + imported.sandboxProfiles
      if (totalImported > 0) bumpRevision()
      return { imported, skipped }
    })
  }

  /** 将 SQLite 当前四层拓扑与沙箱注册表导出为与 infra-topology.json 完全对齐的无损 JSON 对象。 */
  function exportInfraTopologyData() {
    const meta = getMeta('infra_topology_meta', {}) ?? {}
    const profiles = listSandboxProfiles()
    const active = profiles.find((p) => p.isActive) ?? profiles[0] ?? null
    return {
      schemaVersion: meta.schemaVersion ?? 2,
      updatedAt: iso(),
      ...(meta.directives ? { directives: meta.directives } : {}),
      ...(meta.architecture ? { architecture: meta.architecture } : {}),
      sandboxProfiles: {
        activeVersion: active?.version ?? 'v1',
        profiles: profiles.map((p) => ({
          version: p.version,
          name: p.name,
          status: p.status,
          ...(Object.keys(p.defenseRings ?? {}).length ? { defenseRings: p.defenseRings } : {}),
          ...(Array.isArray(p.additions) && p.additions.length ? { additions: p.additions } : {}),
          ...(Object.keys(p.rules ?? {}).length ? { rules: p.rules } : {}),
          ...(p.changelog ? { changelog: p.changelog } : {}),
        })),
      },
      computeUnits: listInfraComputeUnits().map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        trustTier: c.trustTier,
        sandboxProfile: c.sandboxProfile,
        status: c.status,
        ...(Object.keys(c.specs ?? {}).length ? { specs: c.specs } : {}),
        capabilities: c.capabilities,
        availability: c.availability,
        ...(c.lastProbe ? { lastProbe: c.lastProbe } : {}),
        ...(c.role ? { role: c.role } : {}),
        ...(c.notes ? { notes: c.notes } : {}),
        ...(Object.keys(c.metadata ?? {}).length ? { metadata: c.metadata } : {}),
      })),
      storageUnits: listInfraStorageUnits().map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        trustTier: s.trustTier,
        status: s.status,
        ...(s.metadata?.verifiedViaBrowserAt ? { verifiedViaBrowserAt: s.metadata.verifiedViaBrowserAt } : {}),
        ...(s.capacityTB !== null && s.capacityTB !== undefined ? { capacityTB: s.capacityTB } : {}),
        ...(s.capacityGB !== null && s.capacityGB !== undefined && (s.capacityTB === null || s.capacityTB === undefined) ? { capacityGB: s.capacityGB } : {}),
        ...(s.usedGB !== null && s.usedGB !== undefined ? { usedGB: s.usedGB } : {}),
        ...(s.availGB !== null && s.availGB !== undefined ? { availGB: s.availGB } : {}),
        ...(s.metadata?.driveUsedGB !== undefined ? { driveUsedGB: s.metadata.driveUsedGB } : {}),
        ...(s.connector ? { connector: s.connector } : {}),
        ...(Object.keys(s.currentFootprint ?? {}).length ? { currentFootprint: s.currentFootprint } : {}),
        ...(Array.isArray(s.zones) && s.zones.length ? { zones: s.zones } : {}),
        ...(s.role ? { role: s.role } : {}),
      })),
      taskMappings: listInfraTaskMappings().map((t) => ({
        taskId: t.taskId,
        name: t.name,
        schedule: t.schedule,
        executionMode: t.executionMode,
        preferredCompute: t.preferredCompute,
        currentCompute: t.currentCompute,
        fallbackCompute: t.fallbackCompute,
        sandboxProfile: t.sandboxProfile,
        sandboxZone: t.sandboxZone,
        trustBoundary: t.trustBoundary,
        ...(t.localScheduleId ? { localScheduleId: t.localScheduleId } : {}),
        ...(t.templateId ? { templateId: t.templateId } : {}),
        ...(t.matterId ? { matterId: t.matterId } : {}),
        ...(t.lastIncident ? { lastIncident: t.lastIncident } : {}),
        computeReason: t.computeReason,
        dataPolicy: t.dataPolicy,
        status: t.status,
      })),
    }
  }

  /** 在 WAL 模式下执行在线一致性热备（VACUUM INTO），用于加密云端快照备份。 */
  function vacuumBackupTo(targetPath) {
    const clean = String(targetPath ?? '').trim()
    if (!clean || clean.includes('\0')) throw new MemoryRuleError('invalid_backup_path', '备份目标路径无效')
    mkdirSync(dirname(clean), { recursive: true })
    const escaped = clean.replace(/'/g, "''")
    db.exec(`VACUUM INTO '${escaped}'`)
    return { ok: true, path: clean, createdAt: iso() }
  }

  /**
   * 导出跨设备加密同步包：严格只包含「记忆（L2/L3 + 纪要摘要 + 声纹）」与「当日/近期总结待办 + 计划 + 反馈 + 个人节奏」，
   * 严禁包含本机路径（workspacePaths / assistantWorkspacePath / sample_audio_path）、本机会话绑定、10万+原始 L1 切片或密钥。
   */
  function exportMemoryAndTodosSyncBundle({ recentTodoDays = 14 } = {}) {
    const curMs = now()
    const cutoffDay = new Date(curMs - Math.max(1, Number(recentTodoDays) || 14) * 86_400_000).toISOString().slice(0, 10)
    const curSettings = settings()

    const memory = {
      mem_domains: db.prepare('SELECT * FROM mem_domains ORDER BY domain_id ASC').all(),
      mem_matters: db.prepare('SELECT * FROM mem_matters ORDER BY matter_id ASC').all(),
      mem_people: db.prepare('SELECT * FROM mem_people ORDER BY person_id ASC').all(),
      mem_claims: db.prepare('SELECT * FROM mem_claims ORDER BY claim_id ASC').all(),
      mem_relations: db.prepare('SELECT * FROM mem_relations ORDER BY relation_id ASC').all(),
      mem_proposals: db.prepare('SELECT * FROM mem_proposals ORDER BY created_at DESC LIMIT 200').all()
        .sort((a, b) => String(a.proposal_id).localeCompare(String(b.proposal_id))),
      episodes: db.prepare('SELECT * FROM episodes ORDER BY episode_id ASC').all(),
      attention_snapshots: db.prepare('SELECT * FROM attention_snapshots ORDER BY created_at DESC LIMIT 3').all()
        .sort((a, b) => String(a.snapshot_id).localeCompare(String(b.snapshot_id))),
      matter_presentations: db.prepare('SELECT * FROM matter_presentations ORDER BY matter_id ASC').all(),
      briefs: db.prepare('SELECT * FROM briefs ORDER BY created_at DESC LIMIT 30').all()
        .sort((a, b) => String(a.id).localeCompare(String(b.id))),
      voiceprint_profiles: db.prepare('SELECT * FROM voiceprint_profiles ORDER BY profile_id ASC').all()
        .map((row) => ({ ...row, sample_audio_path: null })),
    }

    const todos = {
      daily_todo_templates: db.prepare('SELECT * FROM daily_todo_templates ORDER BY template_id ASC').all()
        .map((row) => ({ ...row, workspace_path: null })),
      daily_todos: db.prepare(`
        SELECT * FROM daily_todos
        WHERE origin IN ('manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'external')
          AND (day >= ? OR bucket IN ('daily', 'in_progress'))
        ORDER BY todo_id ASC
      `).all(cutoffDay).map((row) => ({
        ...row,
        ticket_id: null,
        session_id: null,
        workspace_path: null,
      })),
      daily_routine_runs: db.prepare('SELECT * FROM daily_routine_runs ORDER BY started_at DESC LIMIT 50').all()
        .map((row) => ({ ...row, session_id: null }))
        .sort((a, b) => String(a.run_id).localeCompare(String(b.run_id))),
      meta: {
        daily_todo_next_step_plan_v1: getMeta('daily_todo_next_step_plan_v1', null),
        daily_todo_feedback_v1: getMeta('daily_todo_feedback_v1', []),
      },
      sharedLifeContext: {
        value: String(curSettings.dailyTodo?.lifeContext ?? ''),
        updatedAt: String(getMeta('life_context_updated_at', '') ?? ''),
      },
    }

    return {
      schemaVersion: 1,
      memory,
      todos,
    }
  }

  /**
   * 幂等、无冲突地将对端设备的「记忆 + 当日总结待办」增量包合并至本地 SQLite（LWW + 软删除墓碑 + 唯一约束保护）。
   * 绝不触碰本地 workspacePaths / assistantWorkspacePath / sessionId / 硬件开关或密钥。
   */
  function mergeMemoryAndTodosSyncBundle(bundle = {}) {
    if (!bundle || typeof bundle !== 'object') {
      return { changed: 0, memoryApplied: 0, todosApplied: 0 }
    }
    const peerNewer = (peerTs, localTs, peerVer = 0, localVer = 0) => {
      const p = String(peerTs ?? '')
      const l = String(localTs ?? '')
      if (p !== l) return p > l
      return Number(peerVer || 0) > Number(localVer || 0)
    }

    let memoryApplied = 0
    let todosApplied = 0

    // SQLite 规定 PRAGMA foreign_keys 仅在事务外生效（BEGIN IMMEDIATE 内部执行会静默忽略）
    db.exec('PRAGMA foreign_keys = OFF')
    try {
      withImmediateTx(() => {
        const mem = bundle.memory && typeof bundle.memory === 'object' ? bundle.memory : null
        if (mem) {
          // 1) mem_domains (PK: domain_id, UNIQUE: name)
          const getDomainById = db.prepare('SELECT domain_id, name, updated_at, version FROM mem_domains WHERE domain_id = ?')
          const getDomainByName = db.prepare('SELECT domain_id, name, updated_at, version FROM mem_domains WHERE name = ?')
          const insDomain = db.prepare(`
            INSERT INTO mem_domains(domain_id, name, definition, aliases_json, status, user_overrides_json, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)
          `)
          const updDomain = db.prepare(`
            UPDATE mem_domains SET name=?, definition=?, aliases_json=?, status=?, user_overrides_json=?, version=?, updated_at=?
            WHERE domain_id=?
          `)
          for (const r of Array.isArray(mem.mem_domains) ? mem.mem_domains : []) {
            if (!r?.domain_id || !r?.name) continue
            const ex = getDomainById.get(r.domain_id) ?? getDomainByName.get(r.name)
            if (!ex) {
              insDomain.run(r.domain_id, r.name, r.definition ?? '', r.aliases_json ?? '[]', r.status ?? 'active', r.user_overrides_json ?? '{}', Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)) {
              const nameOwner = getDomainByName.get(r.name)
              const safeName = nameOwner && nameOwner.domain_id !== ex.domain_id ? ex.name : r.name
              updDomain.run(safeName, r.definition ?? '', r.aliases_json ?? '[]', r.status ?? 'active', r.user_overrides_json ?? '{}', Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(), ex.domain_id)
              memoryApplied += 1
            }
          }

          // 2) mem_matters (PK: matter_id, UNIQUE: identity_key)
          const getMatterById = db.prepare('SELECT matter_id, identity_key, updated_at, version FROM mem_matters WHERE matter_id = ?')
          const getMatterByKey = db.prepare('SELECT matter_id, identity_key, updated_at, version FROM mem_matters WHERE identity_key = ?')
          const insMatter = db.prepare(`
            INSERT INTO mem_matters(matter_id, domain_id, identity_attrs_json, identity_key, title, summary, lifecycle_status, snooze_until, user_overrides_json, synthesis_dirty, presentation_dirty, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updMatter = db.prepare(`
            UPDATE mem_matters SET domain_id=?, identity_attrs_json=?, title=?, summary=?, lifecycle_status=?, snooze_until=?, user_overrides_json=?, synthesis_dirty=?, presentation_dirty=?, version=?, updated_at=?
            WHERE matter_id=?
          `)
          for (const r of Array.isArray(mem.mem_matters) ? mem.mem_matters : []) {
            if (!r?.matter_id || !r?.identity_key) continue
            const ex = getMatterById.get(r.matter_id) ?? getMatterByKey.get(r.identity_key)
            if (!ex) {
              insMatter.run(r.matter_id, r.domain_id ?? null, r.identity_attrs_json ?? '{}', r.identity_key, r.title ?? '', r.summary ?? '', r.lifecycle_status ?? 'active', r.snooze_until ?? null, r.user_overrides_json ?? '{}', Number(r.synthesis_dirty ?? 0), Number(r.presentation_dirty ?? 0), Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)) {
              updMatter.run(r.domain_id ?? null, r.identity_attrs_json ?? '{}', r.title ?? '', r.summary ?? '', r.lifecycle_status ?? 'active', r.snooze_until ?? null, r.user_overrides_json ?? '{}', Number(r.synthesis_dirty ?? 0), Number(r.presentation_dirty ?? 0), Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(), ex.matter_id)
              memoryApplied += 1
            }
          }

          // 3) mem_people
          const getPerson = db.prepare('SELECT person_id, updated_at, version FROM mem_people WHERE person_id = ?')
          const insPerson = db.prepare(`
            INSERT INTO mem_people(person_id, source_scope, label, aliases_json, status, user_overrides_json, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)
          `)
          const updPerson = db.prepare(`
            UPDATE mem_people SET source_scope=?, label=?, aliases_json=?, status=?, user_overrides_json=?, version=?, updated_at=?
            WHERE person_id=?
          `)
          for (const r of Array.isArray(mem.mem_people) ? mem.mem_people : []) {
            if (!r?.person_id) continue
            const ex = getPerson.get(r.person_id)
            if (!ex) {
              insPerson.run(r.person_id, r.source_scope ?? '', r.label ?? '', r.aliases_json ?? '[]', r.status ?? 'candidate', r.user_overrides_json ?? '{}', Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)) {
              updPerson.run(r.source_scope ?? '', r.label ?? '', r.aliases_json ?? '[]', r.status ?? 'candidate', r.user_overrides_json ?? '{}', Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(), ex.person_id)
              memoryApplied += 1
            }
          }

          // 4) mem_claims
          const getClaim = db.prepare('SELECT claim_id, updated_at, version FROM mem_claims WHERE claim_id = ?')
          const insClaim = db.prepare(`
            INSERT INTO mem_claims(claim_id, subject_kind, subject_id, domain_id, attribute, claim_kind, value_json, condition_json, condition_text, scope_level, status, supersedes, derived_from_json, observed_at, valid_from, valid_to, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updClaim = db.prepare(`
            UPDATE mem_claims SET subject_kind=?, subject_id=?, domain_id=?, attribute=?, claim_kind=?, value_json=?, condition_json=?, condition_text=?, scope_level=?, status=?, supersedes=?, derived_from_json=?, observed_at=?, valid_from=?, valid_to=?, version=?, updated_at=?
            WHERE claim_id=?
          `)
          for (const r of Array.isArray(mem.mem_claims) ? mem.mem_claims : []) {
            if (!r?.claim_id) continue
            const ex = getClaim.get(r.claim_id)
            if (!ex) {
              insClaim.run(r.claim_id, r.subject_kind, r.subject_id, r.domain_id ?? null, r.attribute, r.claim_kind, r.value_json ?? 'null', r.condition_json ?? null, r.condition_text ?? null, r.scope_level ?? 'subject', r.status ?? 'unverified', r.supersedes ?? null, r.derived_from_json ?? '[]', r.observed_at || iso(), r.valid_from ?? null, r.valid_to ?? null, Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)) {
              updClaim.run(r.subject_kind, r.subject_id, r.domain_id ?? null, r.attribute, r.claim_kind, r.value_json ?? 'null', r.condition_json ?? null, r.condition_text ?? null, r.scope_level ?? 'subject', r.status ?? 'unverified', r.supersedes ?? null, r.derived_from_json ?? '[]', r.observed_at || iso(), r.valid_from ?? null, r.valid_to ?? null, Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(), ex.claim_id)
              memoryApplied += 1
            }
          }

          // 5) mem_relations
          const getRel = db.prepare('SELECT relation_id, updated_at, version FROM mem_relations WHERE relation_id = ?')
          const insRel = db.prepare(`
            INSERT INTO mem_relations(relation_id, from_kind, from_id, to_kind, to_id, relation_kind, condition_json, condition_text, outcome, support_ids_json, counter_ids_json, status, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updRel = db.prepare(`
            UPDATE mem_relations SET from_kind=?, from_id=?, to_kind=?, to_id=?, relation_kind=?, condition_json=?, condition_text=?, outcome=?, support_ids_json=?, counter_ids_json=?, status=?, version=?, updated_at=?
            WHERE relation_id=?
          `)
          for (const r of Array.isArray(mem.mem_relations) ? mem.mem_relations : []) {
            if (!r?.relation_id) continue
            const ex = getRel.get(r.relation_id)
            if (!ex) {
              insRel.run(r.relation_id, r.from_kind, r.from_id, r.to_kind, r.to_id, r.relation_kind, r.condition_json ?? null, r.condition_text ?? null, r.outcome ?? null, r.support_ids_json ?? '[]', r.counter_ids_json ?? '[]', r.status ?? 'active', Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)) {
              updRel.run(r.from_kind, r.from_id, r.to_kind, r.to_id, r.relation_kind, r.condition_json ?? null, r.condition_text ?? null, r.outcome ?? null, r.support_ids_json ?? '[]', r.counter_ids_json ?? '[]', r.status ?? 'active', Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(), ex.relation_id)
              memoryApplied += 1
            }
          }

          // 6) mem_proposals
          const getProp = db.prepare('SELECT proposal_id, status, decided_at, created_at FROM mem_proposals WHERE proposal_id = ?')
          const insProp = db.prepare(`
            INSERT INTO mem_proposals(proposal_id, session_id, call_id, title, rationale, changes_json, status, applied_change_ids_json, batch_id, created_at, decided_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updProp = db.prepare(`
            UPDATE mem_proposals SET title=?, rationale=?, changes_json=?, status=?, applied_change_ids_json=?, batch_id=?, decided_at=?
            WHERE proposal_id=?
          `)
          for (const r of Array.isArray(mem.mem_proposals) ? mem.mem_proposals : []) {
            if (!r?.proposal_id) continue
            const ex = getProp.get(r.proposal_id)
            if (!ex) {
              insProp.run(r.proposal_id, r.session_id ?? 'synced', r.call_id ?? null, r.title ?? '', r.rationale ?? '', r.changes_json ?? '[]', r.status ?? 'pending', r.applied_change_ids_json ?? '[]', r.batch_id ?? null, r.created_at || iso(), r.decided_at ?? null)
              memoryApplied += 1
            } else if (peerNewer(r.decided_at || r.created_at, ex.decided_at || ex.created_at) || (ex.status === 'pending' && r.status && r.status !== 'pending')) {
              updProp.run(r.title ?? '', r.rationale ?? '', r.changes_json ?? '[]', r.status ?? ex.status, r.applied_change_ids_json ?? '[]', r.batch_id ?? null, r.decided_at ?? null, ex.proposal_id)
              memoryApplied += 1
            }
          }

          // 7) episodes (PK: episode_id, UNIQUE(source_id, source_version, from_seq, to_seq))
          const getEpById = db.prepare('SELECT episode_id, updated_at, status FROM episodes WHERE episode_id = ?')
          const getEpBySeq = db.prepare('SELECT episode_id, updated_at, status FROM episodes WHERE source_id = ? AND source_version = ? AND from_seq = ? AND to_seq = ?')
          const insEp = db.prepare(`
            INSERT INTO episodes(episode_id, source_id, source_version, from_seq, to_seq, episode_kind, status, title, summary, content_hash, started_at, ended_at, metadata_json, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updEp = db.prepare(`
            UPDATE episodes SET episode_kind=?, status=?, title=?, summary=?, content_hash=?, started_at=?, ended_at=?, metadata_json=?, updated_at=?
            WHERE episode_id=?
          `)
          for (const r of Array.isArray(mem.episodes) ? mem.episodes : []) {
            if (!r?.episode_id || !r?.source_id) continue
            const ex = getEpById.get(r.episode_id) ?? getEpBySeq.get(r.source_id, Number(r.source_version) || 1, Number(r.from_seq) || 0, Number(r.to_seq) || 0)
            if (!ex) {
              insEp.run(r.episode_id, r.source_id, Number(r.source_version) || 1, Number(r.from_seq) || 0, Number(r.to_seq) || 0, r.episode_kind ?? 'work_session', r.status ?? 'settled', r.title ?? null, r.summary ?? null, r.content_hash ?? '', r.started_at ?? null, r.ended_at ?? null, r.metadata_json ?? '{}', r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at) || (ex.status !== 'digested' && r.status === 'digested')) {
              updEp.run(r.episode_kind ?? 'work_session', r.status ?? ex.status, r.title ?? null, r.summary ?? null, r.content_hash ?? '', r.started_at ?? null, r.ended_at ?? null, r.metadata_json ?? '{}', r.updated_at || iso(), ex.episode_id)
              memoryApplied += 1
            }
          }

          // 8) attention_snapshots, matter_presentations, briefs
          const getSnap = db.prepare('SELECT snapshot_id FROM attention_snapshots WHERE snapshot_id = ?')
          const insSnap = db.prepare('INSERT INTO attention_snapshots(snapshot_id, input_fingerprint, payload_json, excluded_summary_json, created_at) VALUES (?,?,?,?,?)')
          for (const r of Array.isArray(mem.attention_snapshots) ? mem.attention_snapshots : []) {
            if (!r?.snapshot_id || getSnap.get(r.snapshot_id)) continue
            insSnap.run(r.snapshot_id, r.input_fingerprint ?? '', r.payload_json ?? '{}', r.excluded_summary_json ?? '[]', r.created_at || iso())
            memoryApplied += 1
          }

          const getPres = db.prepare('SELECT matter_id, created_at FROM matter_presentations WHERE matter_id = ?')
          const upsertPres = db.prepare(`
            INSERT INTO matter_presentations(matter_id, fingerprint, payload_json, created_at) VALUES (?,?,?,?)
            ON CONFLICT(matter_id) DO UPDATE SET fingerprint=excluded.fingerprint, payload_json=excluded.payload_json, created_at=excluded.created_at
          `)
          for (const r of Array.isArray(mem.matter_presentations) ? mem.matter_presentations : []) {
            if (!r?.matter_id) continue
            const ex = getPres.get(r.matter_id)
            if (!ex || peerNewer(r.created_at, ex.created_at)) {
              upsertPres.run(r.matter_id, r.fingerprint ?? '', r.payload_json ?? '{}', r.created_at || iso())
              memoryApplied += 1
            }
          }

          const getBrief = db.prepare('SELECT id FROM briefs WHERE id = ?')
          const insBrief = db.prepare('INSERT INTO briefs(id, slot, day, mode, input_hash, content, payload_json, created_at) VALUES (?,?,?,?,?,?,?,?)')
          for (const r of Array.isArray(mem.briefs) ? mem.briefs : []) {
            if (!r?.id || getBrief.get(r.id)) continue
            insBrief.run(r.id, r.slot ?? 'daily', r.day ?? '', r.mode ?? 'brief', r.input_hash ?? '', r.content ?? '', r.payload_json ?? '{}', r.created_at || iso())
            memoryApplied += 1
          }

          // 9) voiceprint_profiles（绝不覆盖本机 sample_audio_path）
          const getVp = db.prepare('SELECT profile_id, updated_at, sample_audio_path FROM voiceprint_profiles WHERE profile_id = ?')
          const insVp = db.prepare(`
            INSERT INTO voiceprint_profiles(profile_id, is_owner, person_id, display_name, relation_to_owner, status, embedding_engine, centroid_json, sample_count, sample_audio_path, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updVp = db.prepare(`
            UPDATE voiceprint_profiles SET is_owner=?, person_id=?, display_name=?, relation_to_owner=?, status=?, embedding_engine=?, centroid_json=?, sample_count=?, updated_at=?
            WHERE profile_id=?
          `)
          for (const r of Array.isArray(mem.voiceprint_profiles) ? mem.voiceprint_profiles : []) {
            if (!r?.profile_id) continue
            const ex = getVp.get(r.profile_id)
            if (!ex) {
              insVp.run(r.profile_id, Number(r.is_owner ?? 0), r.person_id ?? null, r.display_name ?? '', r.relation_to_owner ?? '', r.status ?? 'active', r.embedding_engine ?? 'unknown', r.centroid_json ?? '[]', Number(r.sample_count) || 1, null, r.created_at || iso(), r.updated_at || iso())
              memoryApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at)) {
              updVp.run(Number(r.is_owner ?? 0), r.person_id ?? null, r.display_name ?? '', r.relation_to_owner ?? '', r.status ?? 'active', r.embedding_engine ?? 'unknown', r.centroid_json ?? '[]', Number(r.sample_count) || 1, r.updated_at || iso(), ex.profile_id)
              memoryApplied += 1
            }
          }
        }

        const td = bundle.todos && typeof bundle.todos === 'object' ? bundle.todos : null
        if (td) {
          // 1) daily_todo_templates（保留本地 workspace_path）
          const getTpl = db.prepare('SELECT template_id, updated_at, workspace_path FROM daily_todo_templates WHERE template_id = ?')
          const insTpl = db.prepare(`
            INSERT INTO daily_todo_templates(template_id, owner, generation_mode, title, notes, plan_spec_json, execution_prompt, schedule_time, schedule_days_json, notify_policy, priority, domain_id, matter_id, workspace_path, enabled, sort_order, last_run_day, last_run_at, last_run_status, last_summary, seen_keys_json, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updTpl = db.prepare(`
            UPDATE daily_todo_templates SET owner=?, generation_mode=?, title=?, notes=?, plan_spec_json=?, execution_prompt=?, schedule_time=?, schedule_days_json=?, notify_policy=?, priority=?, domain_id=?, matter_id=?, enabled=?, sort_order=?, last_run_day=?, last_run_at=?, last_run_status=?, last_summary=?, seen_keys_json=?, updated_at=?
            WHERE template_id=?
          `)
          for (const r of Array.isArray(td.daily_todo_templates) ? td.daily_todo_templates : []) {
            if (!r?.template_id) continue
            const ex = getTpl.get(r.template_id)
            if (!ex) {
              insTpl.run(r.template_id, r.owner ?? 'user', r.generation_mode ?? 'static', r.title ?? '', r.notes ?? '', r.plan_spec_json ?? '{}', r.execution_prompt ?? '', r.schedule_time ?? '09:00', r.schedule_days_json ?? '["mon","tue","wed","thu","fri","sat","sun"]', r.notify_policy ?? 'always', Number(r.priority ?? 1), r.domain_id ?? null, r.matter_id ?? null, null, Number(r.enabled ?? 1), Number(r.sort_order ?? 0), r.last_run_day ?? null, r.last_run_at ?? null, r.last_run_status ?? null, r.last_summary ?? '', r.seen_keys_json ?? '[]', r.created_at || iso(), r.updated_at || iso())
              todosApplied += 1
            } else if (peerNewer(r.updated_at, ex.updated_at)) {
              updTpl.run(r.owner ?? 'user', r.generation_mode ?? 'static', r.title ?? '', r.notes ?? '', r.plan_spec_json ?? '{}', r.execution_prompt ?? '', r.schedule_time ?? '09:00', r.schedule_days_json ?? '["mon","tue","wed","thu","fri","sat","sun"]', r.notify_policy ?? 'always', Number(r.priority ?? 1), r.domain_id ?? null, r.matter_id ?? null, Number(r.enabled ?? 1), Number(r.sort_order ?? 0), r.last_run_day ?? null, r.last_run_at ?? null, r.last_run_status ?? null, r.last_summary ?? '', r.seen_keys_json ?? '[]', r.updated_at || iso(), ex.template_id)
              todosApplied += 1
            }
          }

          // 2) daily_todos（当日总结/手动/计划/例行/助理代办；保留软删除墓碑与本地链接字段）
          const getTodoById = db.prepare('SELECT todo_id, updated_at, version, deleted, status FROM daily_todos WHERE todo_id = ?')
          const getRecurringByDayTpl = db.prepare("SELECT todo_id, updated_at, version, deleted, status FROM daily_todos WHERE day = ? AND template_id = ? AND origin = 'recurring'")
          const insTodo = db.prepare(`
            INSERT INTO daily_todos(todo_id, day, bucket, origin, template_id, run_id, title, summary, priority, status, phase_text, progress_percent, todo_progress_json, needs_attention, wait_reason, matter_id, domain_id, ticket_id, session_id, workspace_path, callback_key, external_ref, source_ref, evidence_ids_json, metadata_json, pinned, snooze_until, user_locked, deleted, last_callback_at, last_synthesized_at, completed_at, sort_order, version, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updTodo = db.prepare(`
            UPDATE daily_todos SET day=?, bucket=?, origin=?, template_id=?, run_id=?, title=?, summary=?, priority=?, status=?, phase_text=?, progress_percent=?, todo_progress_json=?, needs_attention=?, wait_reason=?, matter_id=?, domain_id=?, callback_key=?, external_ref=?, source_ref=?, evidence_ids_json=?, metadata_json=?, pinned=?, snooze_until=?, user_locked=?, deleted=?, last_callback_at=?, last_synthesized_at=?, completed_at=?, sort_order=?, version=?, updated_at=?
            WHERE todo_id=?
          `)
          const allowedOrigins = new Set(['manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'external'])
          for (const r of Array.isArray(td.daily_todos) ? td.daily_todos : []) {
            if (!r?.todo_id || !allowedOrigins.has(r.origin)) continue
            const ex = getTodoById.get(r.todo_id)
              ?? (r.origin === 'recurring' && r.template_id ? getRecurringByDayTpl.get(r.day, r.template_id) : null)
            if (!ex) {
              insTodo.run(
                r.todo_id, r.day, r.bucket ?? 'daily', r.origin, r.template_id ?? null, r.run_id ?? null,
                r.title ?? '', r.summary ?? '', Number(r.priority ?? 1), r.status ?? 'open',
                r.phase_text ?? null, r.progress_percent ?? null, r.todo_progress_json ?? null,
                Number(r.needs_attention ?? 0), r.wait_reason ?? null, r.matter_id ?? null, r.domain_id ?? null,
                null, null, null,
                r.callback_key ?? null, r.external_ref ?? null, r.source_ref ?? null,
                r.evidence_ids_json ?? '[]', r.metadata_json ?? '{}', Number(r.pinned ?? 0),
                r.snooze_until ?? null, Number(r.user_locked ?? 0), Number(r.deleted ?? 0),
                r.last_callback_at ?? null, r.last_synthesized_at ?? null, r.completed_at ?? null,
                Number(r.sort_order ?? 0), Number(r.version) || 1, r.created_at || iso(), r.updated_at || iso(),
              )
              todosApplied += 1
            } else {
              const peerWins = peerNewer(r.updated_at, ex.updated_at, r.version, ex.version)
                || (String(r.updated_at ?? '') === String(ex.updated_at ?? '') && Number(r.deleted ?? 0) > Number(ex.deleted ?? 0))
              if (peerWins) {
                updTodo.run(
                  r.day, r.bucket ?? 'daily', r.origin, r.template_id ?? null, r.run_id ?? null,
                  r.title ?? '', r.summary ?? '', Number(r.priority ?? 1), r.status ?? 'open',
                  r.phase_text ?? null, r.progress_percent ?? null, r.todo_progress_json ?? null,
                  Number(r.needs_attention ?? 0), r.wait_reason ?? null, r.matter_id ?? null, r.domain_id ?? null,
                  r.callback_key ?? null, r.external_ref ?? null, r.source_ref ?? null,
                  r.evidence_ids_json ?? '[]', r.metadata_json ?? '{}', Number(r.pinned ?? 0),
                  r.snooze_until ?? null, Number(r.user_locked ?? 0), Number(r.deleted ?? 0),
                  r.last_callback_at ?? null, r.last_synthesized_at ?? null, r.completed_at ?? null,
                  Number(r.sort_order ?? 0), Math.max(Number(r.version) || 1, Number(ex.version) || 1), r.updated_at || iso(),
                  ex.todo_id,
                )
                todosApplied += 1
              }
            }
          }

          // 3) daily_routine_runs
          const getRun = db.prepare('SELECT run_id, finished_at, started_at, status FROM daily_routine_runs WHERE run_id = ?')
          const insRun = db.prepare(`
            INSERT INTO daily_routine_runs(run_id, template_id, owner, day, status, session_id, todo_id, has_new_findings, headline, report_markdown, items_json, error_message, started_at, finished_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const updRun = db.prepare(`
            UPDATE daily_routine_runs SET status=?, todo_id=?, has_new_findings=?, headline=?, report_markdown=?, items_json=?, error_message=?, finished_at=?
            WHERE run_id=?
          `)
          for (const r of Array.isArray(td.daily_routine_runs) ? td.daily_routine_runs : []) {
            if (!r?.run_id || !r?.template_id) continue
            const ex = getRun.get(r.run_id)
            if (!ex) {
              insRun.run(r.run_id, r.template_id, r.owner ?? 'assistant', r.day ?? '', r.status ?? 'completed', null, r.todo_id ?? null, Number(r.has_new_findings ?? 0), r.headline ?? '', r.report_markdown ?? '', r.items_json ?? '[]', r.error_message ?? null, r.started_at || iso(), r.finished_at ?? null)
              todosApplied += 1
            } else if (peerNewer(r.finished_at || r.started_at, ex.finished_at || ex.started_at)) {
              updRun.run(r.status ?? ex.status, r.todo_id ?? null, Number(r.has_new_findings ?? 0), r.headline ?? '', r.report_markdown ?? '', r.items_json ?? '[]', r.error_message ?? null, r.finished_at ?? null, ex.run_id)
              todosApplied += 1
            }
          }

          // 4) meta: nextStepPlan & user feedback
          const peerPlan = td.meta?.daily_todo_next_step_plan_v1
          if (peerPlan && typeof peerPlan === 'object' && peerPlan.day) {
            const localPlan = getMeta('daily_todo_next_step_plan_v1', null)
            const localDay = String(localPlan?.day ?? '')
            const peerDay = String(peerPlan.day ?? '')
            if (!localPlan || peerDay > localDay || (peerDay === localDay && String(peerPlan.generatedAt ?? '') > String(localPlan.generatedAt ?? ''))) {
              db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
                .run('daily_todo_next_step_plan_v1', JSON.stringify(peerPlan), iso())
              todosApplied += 1
            }
          }

          const peerFeedback = Array.isArray(td.meta?.daily_todo_feedback_v1) ? td.meta.daily_todo_feedback_v1 : []
          if (peerFeedback.length > 0) {
            const localFeedback = getMeta('daily_todo_feedback_v1', [])
            const localList = Array.isArray(localFeedback) ? localFeedback : []
            const byKey = new Map()
            for (const item of [...localList, ...peerFeedback]) {
              if (!item || typeof item !== 'object') continue
              const k = `${item.day ?? ''}|${item.targetId ?? item.todoId ?? ''}|${item.action ?? ''}|${item.at ?? ''}`
              if (!byKey.has(k)) byKey.set(k, item)
            }
            if (byKey.size > localList.length) {
              const merged = [...byKey.values()]
                .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
                .slice(-200)
              db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
                .run('daily_todo_feedback_v1', JSON.stringify(merged), iso())
              todosApplied += 1
            }
          }

          // 5) sharedLifeContext（仅同步 lifeContext 文案，绝不覆盖任何本机路径或模型配置）
          const peerLife = td.sharedLifeContext
          if (peerLife && typeof peerLife.value === 'string') {
            const row = db.prepare('SELECT settings_json FROM state WHERE id = 1').get()
            const curRaw = parseJson(row?.settings_json, {}) ?? {}
            const localVal = String(curRaw.dailyTodo?.lifeContext ?? '')
            const localTs = String(getMeta('life_context_updated_at', '') ?? '')
            const shouldAdopt = (peerLife.value && !localVal)
              || (peerLife.updatedAt && peerLife.updatedAt > localTs && peerLife.value !== localVal)
            if (shouldAdopt) {
              const nextRaw = {
                ...curRaw,
                dailyTodo: {
                  ...(curRaw.dailyTodo ?? {}),
                  lifeContext: peerLife.value,
                },
              }
              db.prepare('UPDATE state SET settings_json = ? WHERE id = 1').run(JSON.stringify(nextRaw))
              db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
                .run('life_context_updated_at', JSON.stringify(peerLife.updatedAt || iso()), iso())
              todosApplied += 1
            }
          }
        }

        if (memoryApplied + todosApplied > 0) {
          bumpRevision()
        }
      })
    } finally {
      db.exec('PRAGMA foreign_keys = ON')
    }

    return {
      changed: memoryApplied + todosApplied,
      memoryApplied,
      todosApplied,
    }
  }

  // ------------------------------------------------------------ 逐调用遥测账本（llm_usage_ledger）

  function recordUsageLedger(entry) {
    db.prepare(`
      INSERT INTO llm_usage_ledger(
        id, ts, day, pool, trigger_kind, role, source_id, episode_id, matter_ids_json,
        provider, model, reasoning_effort, input_tokens, cache_read_tokens, cache_write_tokens,
        output_tokens, reasoning_tokens, total_tokens, cache_observed, latency_ms,
        status, error_code, retry_of, useful_delta_count, outcome
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      entry.id, entry.ts, entry.day, entry.pool, entry.triggerKind, entry.role,
      entry.sourceId ?? null, entry.episodeId ?? null, JSON.stringify(entry.matterIds ?? []),
      entry.provider, entry.model, entry.reasoningEffort ?? '',
      entry.inputTokens ?? 0, entry.cacheReadTokens ?? 0, entry.cacheWriteTokens ?? 0,
      entry.outputTokens ?? 0, entry.reasoningTokens ?? 0, entry.totalTokens ?? 0,
      entry.cacheObserved ? 1 : 0, entry.latencyMs ?? 0,
      entry.status, entry.errorCode ?? null, entry.retryOf ?? null, entry.usefulDeltaCount ?? 0,
      String(entry.outcome ?? ''),
    )
  }

  function updateUsageDelta(callId, deltaCount, { outcome = null, errorCode = null } = {}) {
    const n = Number(deltaCount) || 0
    const resolvedOutcome = typeof outcome === 'string'
      ? outcome
      : (n > 0 ? 'delta' : '')
    if (errorCode) {
      db.prepare(
        'UPDATE llm_usage_ledger SET useful_delta_count = ?, outcome = ?, error_code = COALESCE(error_code, ?) WHERE id = ?',
      ).run(n, resolvedOutcome, String(errorCode), callId)
    } else {
      db.prepare(
        'UPDATE llm_usage_ledger SET useful_delta_count = ?, outcome = ? WHERE id = ?',
      ).run(n, resolvedOutcome, callId)
    }
  }

  function dailyUsageTotal(day) {
    const row = db.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS total FROM llm_usage_ledger WHERE day = ?').get(day)
    return Number(row?.total ?? 0)
  }

  function latestUsageLedgerRowId() {
    const row = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS max_id FROM llm_usage_ledger').get()
    return Number(row?.max_id ?? 0)
  }

  function recentBackgroundUsage(sinceTs, tailLimit = 25, { afterRowId = 0 } = {}) {
    const minRowId = Number.isSafeInteger(afterRowId) && afterRowId > 0 ? afterRowId : 0
    const windowTokens = Number(
      db.prepare(`SELECT COALESCE(SUM(total_tokens), 0) AS total FROM llm_usage_ledger WHERE pool = 'background' AND ts >= ? AND rowid > ?`)
        .get(sinceTs, minRowId)?.total ?? 0,
    )
    const limit = Math.max(1, Number(tailLimit) || 25)
    const fetchLimit = Math.max(limit * 4, 100)
    const tail = db.prepare(
      `SELECT status, error_code, useful_delta_count, outcome FROM llm_usage_ledger WHERE pool = 'background' AND ts >= ? AND rowid > ? ORDER BY rowid DESC LIMIT ?`,
    ).all(sinceTs, minRowId, fetchLimit)

    let consecutiveZeroDelta = 0
    let consecutiveErrors = 0
    let consecutiveUnexplainedZero = 0
    const errorCounts = {}
    let latestErrorCode = null

    for (const r of tail) {
      if (consecutiveZeroDelta >= limit) break
      const st = String(r.status ?? '')
      const outcome = String(r.outcome ?? '')
      const delta = Number(r.useful_delta_count ?? 0)
      const errCode = r.error_code ? String(r.error_code).trim() : ''

      // 主动取消（shutdown/abort）既非业务产出也非通道故障，跳过不累计
      if (st === 'aborted') continue

      // 有效产出 或 合法 nothingNew: true（noop_valid）均证明后台链路健康，打断连续异常累计
      if (st === 'ok' && (delta > 0 || outcome === 'noop_valid')) {
        break
      }

      consecutiveZeroDelta += 1
      if (st !== 'ok' || errCode) {
        consecutiveErrors += 1
        const bucket = errCode || (st === 'truncated' ? 'analysis_truncated' : 'llm_failed')
        errorCounts[bucket] = (errorCounts[bucket] || 0) + 1
        if (!latestErrorCode) latestErrorCode = bucket
      } else {
        consecutiveUnexplainedZero += 1
      }
    }

    let dominantErrorCode = null
    let dominantErrorCount = 0
    for (const [code, count] of Object.entries(errorCounts)) {
      if (count > dominantErrorCount) {
        dominantErrorCode = code
        dominantErrorCount = count
      }
    }

    return {
      windowTokens,
      consecutiveZeroDelta,
      consecutiveErrors,
      consecutiveUnexplainedZero,
      dominantErrorCode,
      dominantErrorCount,
      latestErrorCode,
      errorCounts,
    }
  }

  function summarizeUsageLedger(day = null) {
    const where = day ? 'WHERE day = ?' : ''
    const args = day ? [day] : []
    const rows = db.prepare(`SELECT * FROM llm_usage_ledger ${where} ORDER BY ts ASC`).all(...args)
    const totals = {
      day, calls: rows.length, okCalls: 0, errorCalls: 0, validNoopCalls: 0,
      inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
      cacheObservedCalls: 0, cacheObservedInput: 0, cacheObservedRead: 0,
      usefulDeltas: 0, totalLatencyMs: 0,
      byRole: {}, byTrigger: {},
    }
    for (const r of rows) {
      if (r.status === 'ok') totals.okCalls += 1
      else totals.errorCalls += 1
      const isValidNoop = r.status === 'ok' && String(r.outcome ?? '') === 'noop_valid'
      if (isValidNoop) totals.validNoopCalls += 1
      totals.inputTokens += Number(r.input_tokens)
      totals.cacheReadTokens += Number(r.cache_read_tokens)
      totals.cacheWriteTokens += Number(r.cache_write_tokens)
      totals.outputTokens += Number(r.output_tokens)
      totals.reasoningTokens += Number(r.reasoning_tokens)
      totals.totalTokens += Number(r.total_tokens)
      totals.usefulDeltas += Number(r.useful_delta_count)
      totals.totalLatencyMs += Number(r.latency_ms)
      if (r.cache_observed) {
        totals.cacheObservedCalls += 1
        totals.cacheObservedInput += Number(r.input_tokens) + Number(r.cache_read_tokens) + Number(r.cache_write_tokens)
        totals.cacheObservedRead += Number(r.cache_read_tokens)
      }
      for (const [bucket, key] of [[totals.byRole, r.role], [totals.byTrigger, r.trigger_kind]]) {
        const b = bucket[key] ??= { calls: 0, validNoopCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, latencyMs: 0, usefulDeltas: 0 }
        b.calls += 1
        if (isValidNoop) b.validNoopCalls += 1
        b.inputTokens += Number(r.input_tokens)
        b.cacheReadTokens += Number(r.cache_read_tokens)
        b.cacheWriteTokens += Number(r.cache_write_tokens)
        b.outputTokens += Number(r.output_tokens)
        b.reasoningTokens += Number(r.reasoning_tokens)
        b.totalTokens += Number(r.total_tokens)
        b.latencyMs += Number(r.latency_ms)
        b.usefulDeltas += Number(r.useful_delta_count)
      }
    }
    totals.providerCacheHitRate = totals.cacheObservedCalls > 0 && totals.cacheObservedInput > 0
      ? Number((totals.cacheObservedRead / totals.cacheObservedInput).toFixed(4))
      : null
    return totals
  }

  function listUsageLedger(limit = 100) {
    return db.prepare('SELECT * FROM llm_usage_ledger ORDER BY ts DESC, rowid DESC LIMIT ?').all(limit)
  }

  function close() {
    try { db.close() } catch (err) { logger?.debug?.(`dsh-assistant: 关闭数据库失败: ${err?.message ?? err}`) }
  }

  return {
    db,
    filePath: isMemory ? ':memory:' : filePath,
    close,
    withImmediateTx,
    bumpRevision,
    revision,
    settings,
    updateSettings,
    binding,
    bindingRevision,
    setBinding,
    listAssistantSessions,
    saveAssistantSessions,
    assistantSessionIds,
    references,
    saveReferences,
    getMeta,
    setMeta,
    claimLease,
    releaseLease,
    // L1
    putSource,
    getSource,
    listSources,
    appendEpisodicEvents,
    getEvent,
    getEvidence: getEvent,
    listSourceEvents,
    searchL1,
    searchRecordingTranscripts,
    listRecentRecordingEvents,
    planPendingSpans,
    createEpisode,
    getEpisode,
    listEpisodes,
    getEpisodeEvents,
    updateEpisodeDigestResult,
    // Voiceprints & Speaker Attribution
    listVoiceprintProfiles,
    getVoiceprintProfile,
    upsertVoiceprintProfile,
    deleteVoiceprintProfile,
    countPendingVoiceprints,
    dismissFragmentedPendingVoiceprints,
    listPendingVoiceprints,
    getPendingVoiceprint,
    upsertPendingVoiceprint,
    applySpeakerAttribution,
    markEventsSupersededBySystemAudio,
    // Queue
    enqueueTask,
    claimNextTask,
    completeTask,
    failTask,
    recoverCrashedTasks,
    taskQueueStats,
    // L2
    evidenceOwnerSubject,
    listDomains,
    getDomain,
    listMatters,
    getMatter,
    listPeople,
    getPerson,
    canonicalPeople,
    listClaims,
    getClaim,
    listRelations,
    evidenceForOwner,
    claimsForSlot,
    listExcludedClaims,
    validatePlan,
    applyPlan,
    resetDerivedMemoryForRebuild,
    requeueRecoverableDigestTasks,
    // User calibrations (0 LLM)
    appendUserCalibrationEvent,
    checkOperationIdempotency: checkIdempotency,
    recordOperationReceipt: recordOperation,
    updateMatterDirect,
    updateDomainDirect,
    applySynthesisStatusUpdates,
    mergeMatters,
    mergeDomains,
    updatePersonDirect,
    calibrateIdentityDirect,
    upsertUserClaim,
    getOperation,
    listOperations,
    // L3 View Preferences (never mutates L2 fact model)
    getViewPreference,
    listViewPreferences,
    setViewPreference,
    // Agent Proposals (Plan A confirmation cards)
    saveProposal,
    getProposal,
    listProposals,
    updateProposal,
    // Snapshots & retrieval
    compactL2Snapshot,
    findByEvidence,
    getMatterDossier,
    // L3 & runtime
    saveAttentionSnapshot,
    latestAttentionSnapshot,
    saveMatterPresentation,
    getMatterPresentation,
    saveBrief,
    listBriefs,
    saveRequest,
    getRequest,
    updateRequest,
    listRequests,
    putNotice,
    listNotices,
    appendInteraction,
    listInteractions,
    // RSI metadata (strictly isolated from business mem_* L2)
    upsertRsiWorkUnit,
    updateRsiWorkUnit,
    listRsiWorkUnits,
    saveRsiHandoff,
    getRsiHandoff,
    getRsiHandoffBySession,
    listRsiHandoffs,
    updateRsiHandoff,
    saveRsiReview,
    getRsiReview,
    getRsiReviewByDay,
    latestRsiReview,
    listRsiReviews,
    updateRsiReview,
    saveRsiProposal,
    deleteRsiProposalsForReview,
    getRsiProposal,
    listRsiProposals,
    updateRsiProposal,
    saveRsiRejectedMemory,
    listRsiRejectedMemory,
    saveRsiSystemSnapshot,
    getRsiSystemSnapshot,
    listRsiSystemSnapshots,
    updateRsiSystemSnapshot,
    // Orchestration layer (Schema v8, isolated from business mem_* L2)
    saveOrchMandate,
    getOrchMandate,
    insertOrchTicket,
    getOrchTicket,
    getOrchTicketByIdempotencyKey,
    getOrchTicketByHandoffId,
    getOrchTicketBySession,
    listOrchTickets,
    countActiveRepoWriteTickets,
    updateOrchTicket,
    appendOrchTicketEvent,
    getOrchTicketEventByKey,
    listOrchTicketEvents,
    enqueueOrchEffect,
    claimNextOrchEffects,
    completeOrchEffect,
    failOrchEffect,
    cancelPendingOrchEffectsForTicket,
    recoverCrashedOrchEffects,
    listOrchEffects,
    upsertOrchSubscription,
    deactivateOrchSubscriptionsForTicket,
    listOrchSubscriptions,
    saveOrchIntakeCandidate,
    listOrchIntakeCandidates,
    // Daily Todo Workbench (Schema v9/v10, isolated from business mem_* L2)
    listDailyTodoTemplates,
    getDailyTodoTemplate,
    createDailyTodoTemplate,
    updateDailyTodoTemplate,
    deleteDailyTodoTemplate,
    getDailyTodo,
    findDailyTodoByKey,
    listDailyTodos,
    listDailyTodosByTemplateDay,
    listTemplateTodosHistory,
    listCarryOverManualTodos,
    createDailyTodo,
    updateDailyTodo,
    softDeleteDailyTodo,
    getDailyTodoCallbackByEventKey,
    appendDailyTodoCallback,
    listDailyTodoCallbacks,
    insertDailyTodoRun,
    updateDailyTodoRun,
    latestDailyTodoRun,
    listDailyTodoRuns,
    getDrilldownCache,
    listDrilldownCache,
    upsertDrilldownCache,
    pruneExpiredDrilldownCache,
    insertDailyRoutineRun,
    updateDailyRoutineRun,
    getDailyRoutineRun,
    latestDailyRoutineRun,
    listDailyRoutineRuns,
    isRoutineSessionId,
    listRoutineSessionIds,
    // Four-layer resource topology & cloud sandbox registry (Schema v12)
    listInfraComputeUnits,
    getInfraComputeUnit,
    upsertInfraComputeUnit,
    deleteInfraComputeUnit,
    listInfraStorageUnits,
    getInfraStorageUnit,
    upsertInfraStorageUnit,
    deleteInfraStorageUnit,
    listInfraTaskMappings,
    getInfraTaskMapping,
    upsertInfraTaskMapping,
    deleteInfraTaskMapping,
    listSandboxProfiles,
    getSandboxProfile,
    getActiveSandboxProfile,
    upsertSandboxProfile,
    setActiveSandboxProfile,
    insertSandboxQuarantine,
    getSandboxQuarantine,
    listSandboxQuarantine,
    countSandboxQuarantine,
    resolveSandboxQuarantine,
    insertSandboxAuditRun,
    getSandboxAuditRun,
    latestSandboxAuditRun,
    listSandboxAuditRuns,
    importInfraTopologyData,
    exportInfraTopologyData,
    vacuumBackupTo,
    exportMemoryAndTodosSyncBundle,
    mergeMemoryAndTodosSyncBundle,
    // Telemetry ledger
    recordUsageLedger,
    updateUsageDelta,
    dailyUsageTotal,
    latestUsageLedgerRowId,
    recentBackgroundUsage,
    summarizeUsageLedger,
    listUsageLedger,
  }
}
