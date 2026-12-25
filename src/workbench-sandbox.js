/**
 * workbench-sandbox —— 四层资源拓扑同步、云算力自保护沙箱引擎（v1 基线 + v2/v3 演进）与持续自检审计。
 *
 * 四道防线实现：
 *  Ring 1（凭据与存储分区硬隔离）：每任务独立 HMAC 密钥与 /dsh-assistant/sandbox-drop/<slug>/{in,out} 投递区；
 *        严禁为 local_mac_only / zone:local-private-vault 任务生成云端运行模板，绝不导出主库或 Master Crypt Key #1。
 *  Ring 2（最小权限无状态运行模板生成器）：按 taskId + github_actions / docker_container 生成 Profile v1 加固模板。
 *  Ring 3（0-LLM 回流防注入免疫网关）：所有外部回流 JSON 信封强制过 inspectSandboxEnvelope()，
 *        不合规/高风险整包打入 sandbox_quarantine，合规数据权威硬锁死在 external_system。
 *  Ring 4（持续自检与版本演进）：内置红队回归自检套件落盘 sandbox_audit_runs，支持安全门控下 v1 → v2 → v3 演进。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  ENVELOPE_SCHEMA_VERSION,
  SANDBOX_MAX_AUTHORITY,
  inspectSandboxEnvelope,
  runFirewallRedTeamSuite,
} from './workbench-sandbox-firewall.js'

export const TOPOLOGY_FILENAME = 'infra-topology.json'
export const SANDBOX_KEYS_META_KEY = 'sandbox_task_hmac_keys'
export const VAULT_ZONE_ID = 'zone:local-private-vault'
export const SANDBOX_DROP_ZONE_ID = 'zone:sandbox-drop-per-task'
export const SANDBOX_DROP_REMOTE_BASE = '/dsh-assistant/sandbox-drop'

export const FORBIDDEN_CLOUD_SECRETS = Object.freeze([
  'MASTER_CRYPT_KEY_1',
  'WORKBENCH_SQLITE_PRIMARY',
  'VOICEPRINT_LIBRARY',
  'GDRIVE_FULL_OAUTH_TOKEN',
  'LOCAL_SSH_PRIVATE_KEY',
  'DSH_BRAIN_SESSION_TOKEN',
])

const PINNED_GH_ACTIONS = Object.freeze({
  checkout: 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683', // v4.2.2
  setupNode: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020', // v4.4.0
})

export const DEFAULT_SANDBOX_PROFILES = Object.freeze([
  {
    version: 'v1',
    name: 'Baseline Self-Protection Cloud Sandbox',
    status: 'active',
    isActive: true,
    defenseRings: {
      ring1_credentialAndStorageZone: [
        '主备密区（/dsh-assistant/backups/sqlite/ 与 /archive/recordings/）仅限本机 Mac 持有 Master Crypt Key #1 读写，云算力零权限',
        '每个云任务分配独立隔离投递区（/dsh-assistant/sandbox-drop/<taskId>/in & /out）、独立每任务 HMAC 签名密钥与最小化外部 API 凭据',
        '绝不向任何云端下发工作台主数据库、声纹库、全盘 Drive OAuth、本机 SSH 私钥或 DSH 本体凭据',
      ],
      ring2_ephemeralHardenedRunner: [
        '容器/VM 跑法：non-root、--read-only 根文件系统、--cap-drop=ALL、--security-opt=no-new-privileges、CPU/内存/PID/超时硬上限、每次执行后自动销毁',
        'GitHub Actions 跑法：ephemeral Ubuntu runner、最小权限 permissions: contents: read、第三方 Action 锁定 commit SHA、禁用 pull_request_target、凭据全量走 repository secrets 并禁止打印回显',
        '确定性采集/计算/发布任务优先采用 0-LLM 确定性脚本运行，彻底消除无人值守 OAuth 过期与越权风险',
      ],
      ring3_zeroLlmReturnFirewall: [
        '云端只允许产出严格 JSON 数据信封（Envelope Schema），禁止返回可执行脚本、shell 指令或控制指令',
        '本机入库前 0-LLM 强校验：字段白名单、单字段/总量字节上限、URL 仅允许 https://、校验每任务 HMAC-SHA256 与载荷 SHA-256',
        '防提示词注入清洗：拦截系统控制标签（<system-reminder>、<dsh-assistant:*>、伪造工具调用、角色劫持段落），可疑信封直接打入 quarantine 隔离区并告警',
        '入库权威等级强制封顶 external_system（绝不可伪造 user_direct、绝不可自动改写业务代码或触发高权限命令）',
      ],
      ring4_auditAndEvolution: [
        '每次回流校验、拒绝隔离与沙箱体检写入 sandbox_audit_runs 审计台账',
        '支持按版本迭代升级沙箱基线并记录历史版本与回归项',
      ],
    },
    rules: {
      maxEnvelopeBytes: 262_144,
      requireHmacSignature: true,
      maxAuthority: SANDBOX_MAX_AUTHORITY,
      allowedUrlScheme: 'https',
    },
  },
  {
    version: 'v2',
    name: 'Network Egress & Supply-Chain Hardening',
    status: 'planned',
    isActive: false,
    additions: [
      '按任务维度配置出口域名白名单（egress allowlist）阻断未知外联与数据外泄',
      'Python/Node 依赖锁文件哈希强锁定与镜像 digest 固定',
      '每任务凭据/HMAC 密钥定期轮换与到期自动提醒/吊销',
    ],
    rules: {
      egressAllowlistRequired: true,
      lockfileDigestPinned: true,
      secretRotationDays: 30,
    },
  },
  {
    version: 'v3',
    name: 'Active Anomaly Circuit-Breaker & Red-Team Self-Audit',
    status: 'planned',
    isActive: false,
    additions: [
      '出网流量/异常字段/高频失败自动熔断器（自动挂起可疑云任务并回落本机兜底）',
      '周期性提示词注入与越权载荷自动化红队自检（回归测试集验证防火墙零漏放）',
    ],
    rules: {
      autoCircuitBreaker: true,
      periodicRedTeamAudit: true,
      maxConsecutiveQuarantinesBeforeFallback: 2,
    },
  },
])

function sandboxError(code, message, status = 400, details = undefined) {
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) })
}

/** 将 taskId 归一化为安全路径 slug（杜绝路径穿越与非法字符）。 */
export function taskSlugOf(taskId) {
  const raw = String(taskId ?? '').trim().replace(/^task:/i, '')
  const slug = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  if (!slug || slug === '.' || slug === '..') {
    throw sandboxError('INVALID_TASK_ID', `无法为任务 "${taskId}" 生成安全隔离目录名`)
  }
  return slug
}

/** 判断某任务是否被硬限制为仅限本机执行（绝不允许下发云算力模板或云投递区）。 */
export function isLocalOnlyTask(task) {
  if (!task || typeof task !== 'object') return false
  const tb = String(task.trustBoundary ?? '').toLowerCase()
  const zone = String(task.sandboxZone ?? '').toLowerCase()
  const pref = String(task.preferredCompute ?? '').toLowerCase()
  const mode = String(task.executionMode ?? '').toLowerCase()
  if (tb.includes('trusted_local_only') || zone.includes(VAULT_ZONE_ID)) return true
  if (mode === 'native_local_daemon' && pref === 'cu:local-mac') return true
  return false
}

function keyFingerprintOf(secret) {
  if (!secret) return null
  return createHash('sha256').update(String(secret)).digest('hex').slice(0, 12)
}

function buildGithubActionsTemplate({ taskId, taskName, slug, sandboxVersion, scheduleCron, dropZone, egressAllowlist = [] }) {
  const safeName = String(taskName || taskId).replace(/[\r\n]/g, ' ').slice(0, 80)
  const cronLine = scheduleCron || '30 0 * * *'
  const lines = [
    `# DSH Assistant Cloud Sandbox Manifest (${sandboxVersion}) — ${taskId}`,
    `# Security Invariant: Untrusted ephemeral runner; zero access to local SQLite / Master Crypt Key #1 / SSH keys.`,
    `name: "sandbox-${slug}"`,
    '',
    'on:',
    '  workflow_dispatch: {}',
    '  schedule:',
    `    - cron: "${cronLine}"`,
    '',
    '# Ring 2: 最小权限只读声明（仅允许 workflow_dispatch 与 schedule 触发）',
    'permissions:',
    '  contents: read',
    '',
    'concurrency:',
    `  group: "sandbox-${slug}"`,
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  run-isolated-task:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    environment: sandbox-isolated',
    '    env:',
    `      SANDBOX_TASK_ID: "${taskId}"`,
    `      SANDBOX_PROFILE_VERSION: "${sandboxVersion}"`,
    `      SANDBOX_DROP_IN: "${dropZone.inPath}"`,
    `      SANDBOX_DROP_OUT: "${dropZone.outPath}"`,
    ...(egressAllowlist.length ? [`      SANDBOX_EGRESS_ALLOWLIST: "${egressAllowlist.join(',')}"`] : []),
    '    steps:',
    `      - name: "Checkout pinned runner script (${safeName})"`,
    `        uses: ${PINNED_GH_ACTIONS.checkout}`,
    '        with:',
    '          persist-credentials: false',
    '          fetch-depth: 1',
    '',
    '      - name: "Setup Node.js (pinned SHA)"',
    `        uses: ${PINNED_GH_ACTIONS.setupNode}`,
    '        with:',
    '          node-version: "22"',
    '',
    '      - name: "Execute 0-LLM deterministic worker & sign envelope"',
    '        shell: bash',
    '        env:',
    '          SANDBOX_TASK_HMAC_SECRET: ${{ secrets.SANDBOX_TASK_HMAC_SECRET }}',
    '          SANDBOX_TASK_RCLONE_CONF: ${{ secrets.SANDBOX_TASK_RCLONE_CONF }}',
    '        run: |',
    '          set -euo pipefail',
    '          set +x',
    '          if [ -n "${SANDBOX_TASK_HMAC_SECRET:-}" ]; then echo "::add-mask::${SANDBOX_TASK_HMAC_SECRET}"; fi',
    '          if [ -n "${SANDBOX_TASK_RCLONE_CONF:-}" ]; then echo "::add-mask::${SANDBOX_TASK_RCLONE_CONF}"; fi',
    `          mkdir -p /tmp/sandbox-${slug}/in /tmp/sandbox-${slug}/out`,
    `          # 1) Pull ONLY single-task downlink config & seen_keys from ${dropZone.inPath}`,
    `          # 2) Run 0-LLM deterministic collector and write Envelope v${ENVELOPE_SCHEMA_VERSION} JSON`,
    '          # 3) Compute canonical payloadSha256 & HMAC-SHA256 using SANDBOX_TASK_HMAC_SECRET',
    `          # 4) Upload ONLY JSON envelope to ${dropZone.outPath}/<envelopeId>.json (zero plaintext echo)`,
    '          node scripts/run-sandbox-task.mjs \\',
    `            --task-id "${taskId}" \\`,
    `            --in-dir "/tmp/sandbox-${slug}/in" \\`,
    `            --out-dir "/tmp/sandbox-${slug}/out"`,
    '',
    '      - name: "Scrub ephemeral temp workspace"',
    '        if: always()',
    '        shell: bash',
    '        run: |',
    `          rm -rf "/tmp/sandbox-${slug}"`,
  ]
  return `${lines.join('\n')}\n`
}

function buildDockerManifest({ taskId, slug, sandboxVersion, image = 'node:22-alpine', dropZone, cpuLimit = '1.0', memoryLimit = '512m', pidsLimit = 64, timeoutSeconds = 300 }) {
  const args = [
    'run',
    '--rm',
    '--init',
    '--user', '65532:65532',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--cpus=${cpuLimit}`,
    `--memory=${memoryLimit}`,
    `--memory-swap=${memoryLimit}`,
    `--pids-limit=${pidsLimit}`,
    '--stop-timeout=30',
    '-e', `SANDBOX_TASK_ID=${taskId}`,
    '-e', `SANDBOX_PROFILE_VERSION=${sandboxVersion}`,
    '-e', 'SANDBOX_TASK_HMAC_SECRET',
    '-v', `\${SANDBOX_TASK_LOCAL_STAGE}/${slug}/in:/workspace/in:ro`,
    '-v', `\${SANDBOX_TASK_LOCAL_STAGE}/${slug}/out:/workspace/out:rw`,
    image,
    'node', '/app/run-sandbox-task.mjs', '--in-dir', '/workspace/in', '--out-dir', '/workspace/out',
  ]
  const command = `timeout ${timeoutSeconds}s docker ${args.join(' ')}`
  return {
    image,
    hardening: {
      ephemeral: true,
      nonRootUser: '65532:65532',
      readOnlyRootfs: true,
      capDropAll: true,
      noNewPrivileges: true,
      cpuLimit,
      memoryLimit,
      pidsLimit,
      timeoutSeconds,
    },
    dropZone,
    args,
    command,
  }
}

export function createSandboxEngine({
  store,
  assistantWorkspaceDir = '',
  resolveAssistantWorkspace = null,
  topologyPath = '',
  logger = console,
  now = () => Date.now(),
  onChanged = null,
} = {}) {
  if (!store) throw new Error('createSandboxEngine 需要 store')
  const iso = () => new Date(now()).toISOString()

  function resolveTopologyPath() {
    if (topologyPath) return String(topologyPath).trim()
    const dynamicDir = typeof resolveAssistantWorkspace === 'function' ? String(resolveAssistantWorkspace() || '').trim() : ''
    if (dynamicDir) return join(dynamicDir, TOPOLOGY_FILENAME)
    if (assistantWorkspaceDir) return join(String(assistantWorkspaceDir).trim(), TOPOLOGY_FILENAME)
    if (store.filePath && store.filePath !== ':memory:') {
      return join(dirname(store.filePath), '.assistant-workspace', TOPOLOGY_FILENAME)
    }
    return ''
  }

  function resolveFallbackSeedTopologyPath() {
    if (assistantWorkspaceDir) return join(String(assistantWorkspaceDir).trim(), TOPOLOGY_FILENAME)
    if (store.filePath && store.filePath !== ':memory:') {
      return join(dirname(store.filePath), '.assistant-workspace', TOPOLOGY_FILENAME)
    }
    return ''
  }

  /** 启动/初始化自动从 infra-topology.json 无损导入（绝不覆盖已有修改）。 */
  function ensureTopologySeeded() {
    const existingCompute = store.listInfraComputeUnits()
    const existingStorage = store.listInfraStorageUnits()
    const existingTasks = store.listInfraTaskMappings()
    const existingProfiles = store.listSandboxProfiles()
    const isAllEmpty = existingCompute.length === 0
      && existingStorage.length === 0
      && existingTasks.length === 0
      && existingProfiles.length === 0

    const primaryFile = resolveTopologyPath()
    const fallbackFile = resolveFallbackSeedTopologyPath()
    const file = (primaryFile && existsSync(primaryFile))
      ? primaryFile
      : ((fallbackFile && existsSync(fallbackFile)) ? fallbackFile : primaryFile)
    let importedFromFile = null
    if (isAllEmpty && file && existsSync(file)) {
      try {
        const raw = readFileSync(file, 'utf8')
        const parsed = JSON.parse(raw)
        importedFromFile = store.importInfraTopologyData(parsed, { overwrite: false })
        logger?.info?.(
          `dsh-assistant: 已从 ${file} 无损导入四层拓扑与沙箱基线（算力 ${importedFromFile.imported.computeUnits} / 存储 ${importedFromFile.imported.storageUnits} / 任务 ${importedFromFile.imported.taskMappings} / 沙箱规范 ${importedFromFile.imported.sandboxProfiles}）`,
        )
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 读取初始拓扑文件 ${file} 失败，改用内置沙箱默认配置: ${err?.message ?? err}`)
      }
    }

    // 兜底保证 v1/v2/v3 沙箱规范存在（不覆盖已有版本）
    if (store.listSandboxProfiles().length === 0) {
      for (const p of DEFAULT_SANDBOX_PROFILES) {
        store.upsertSandboxProfile(p, { skipRevisionBump: true })
      }
      store.bumpRevision()
    } else if (!store.getActiveSandboxProfile()?.isActive) {
      const v1 = store.getSandboxProfile('v1')
      if (v1) store.setActiveSandboxProfile('v1')
    }

    return {
      seededFromFile: Boolean(importedFromFile),
      topologyPath: file || null,
      imported: importedFromFile?.imported ?? null,
    }
  }

  /** 将 SQLite 当前拓扑无损回写至 .assistant-workspace/infra-topology.json（如果路径可用）。 */
  function syncTopologyToFile({ targetPath = '' } = {}) {
    const file = String(targetPath || resolveTopologyPath() || '').trim()
    const snapshot = store.exportInfraTopologyData()
    if (!file) return { ok: false, skipped: 'no_topology_path', snapshot }
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      return { ok: true, path: file, updatedAt: snapshot.updatedAt }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 回写拓扑文件 ${file} 失败: ${err?.message ?? err}`)
      return { ok: false, path: file, error: err?.message ?? String(err) }
    }
  }

  // ── Ring 1：每任务独立 HMAC 密钥管理（仅存本机，对外仅暴露指纹） ──

  function readKeyRing() {
    const raw = store.getMeta(SANDBOX_KEYS_META_KEY, {})
    return raw && typeof raw === 'object' ? raw : {}
  }

  function ensureTaskSecret(taskId, { rotate = false } = {}) {
    const id = String(taskId ?? '').trim()
    if (!id) throw sandboxError('INVALID_TASK_ID', 'taskId 必填')
    const ring = readKeyRing()
    const existing = ring[id]
    if (existing?.secret && !rotate) {
      return {
        taskId: id,
        secret: existing.secret,
        keyFingerprint: keyFingerprintOf(existing.secret),
        createdAt: existing.createdAt,
        rotatedAt: existing.rotatedAt ?? null,
        rotated: false,
      }
    }
    const secret = randomBytes(32).toString('hex')
    const ts = iso()
    const entry = {
      secret,
      keyFingerprint: keyFingerprintOf(secret),
      createdAt: existing?.createdAt ?? ts,
      rotatedAt: existing ? ts : null,
      rotationCount: (Number(existing?.rotationCount) || 0) + (existing ? 1 : 0),
    }
    store.setMeta(SANDBOX_KEYS_META_KEY, { ...ring, [id]: entry })
    logger?.info?.(`dsh-assistant: 已为云任务 ${id} ${existing ? '轮换' : '生成'}独立 HMAC-SHA256 验签密钥（fingerprint=${entry.keyFingerprint}）`)
    return { ...entry, taskId: id, rotated: Boolean(existing) }
  }

  function getTaskSecret(taskId) {
    const id = String(taskId ?? '').trim()
    if (!id) return null
    const ring = readKeyRing()
    return ring[id]?.secret ?? null
  }

  function listRedactedTaskKeys() {
    const ring = readKeyRing()
    return Object.entries(ring).map(([taskId, rec]) => ({
      taskId,
      keyFingerprint: rec?.keyFingerprint || keyFingerprintOf(rec?.secret),
      createdAt: rec?.createdAt ?? null,
      rotatedAt: rec?.rotatedAt ?? null,
      rotationCount: Number(rec?.rotationCount ?? 0),
    }))
  }

  // ── Ring 2：最小权限隔离运行模板生成器（Profile v1） ──

  function generateManifest({
    taskId,
    target = 'github_actions',
    scheduleCron = '',
    image = 'node:22-alpine',
    rotateSecret = false,
    egressAllowlist = [],
  } = {}) {
    const cleanTaskId = String(taskId ?? '').trim()
    if (!cleanTaskId) throw sandboxError('INVALID_TASK_ID', '生成沙箱模板需要提供 taskId')
    const validTargets = new Set(['github_actions', 'docker_container'])
    const cleanTarget = String(target || 'github_actions').trim()
    if (!validTargets.has(cleanTarget)) {
      throw sandboxError('INVALID_TARGET', `不支持的算力模板目标 "${cleanTarget}"（仅支持 github_actions / docker_container）`)
    }

    const task = store.getInfraTaskMapping(cleanTaskId)
    if (task && isLocalOnlyTask(task)) {
      throw sandboxError(
        'LOCAL_ONLY_TASK_FORBIDDEN',
        `任务 ${cleanTaskId} 受限于本机私有信任域（${task.trustBoundary || task.sandboxZone}），严禁生成云端沙箱模板或导出主备密区凭据`,
        403,
      )
    }

    const activeProfile = store.getActiveSandboxProfile() ?? DEFAULT_SANDBOX_PROFILES[0]
    const sandboxVersion = activeProfile?.version || 'v1'
    const slug = taskSlugOf(cleanTaskId)
    const dropZone = {
      zoneId: SANDBOX_DROP_ZONE_ID,
      slug,
      inPath: `${SANDBOX_DROP_REMOTE_BASE}/${slug}/in`,
      outPath: `${SANDBOX_DROP_REMOTE_BASE}/${slug}/out`,
      accessPolicy: 'per_task_isolated',
    }
    const secretInfo = ensureTaskSecret(cleanTaskId, { rotate: Boolean(rotateSecret) })

    const manifest = cleanTarget === 'github_actions'
      ? {
        format: 'yaml',
        filename: `.github/workflows/sandbox-${slug}.yml`,
        content: buildGithubActionsTemplate({
          taskId: cleanTaskId,
          taskName: task?.name || cleanTaskId,
          slug,
          sandboxVersion,
          scheduleCron,
          dropZone,
          egressAllowlist: Array.isArray(egressAllowlist) ? egressAllowlist : [],
        }),
        hardening: {
          permissionsContentsReadOnly: true,
          ephemeralRunner: true,
          pinnedActionShas: PINNED_GH_ACTIONS,
          pullRequestTargetDisabled: true,
          zeroPlaintextEcho: true,
          singleTaskSecretsOnly: ['SANDBOX_TASK_HMAC_SECRET', 'SANDBOX_TASK_RCLONE_CONF'],
          timeoutMinutes: 15,
        },
      }
      : {
        format: 'docker_cli',
        ...buildDockerManifest({
          taskId: cleanTaskId,
          slug,
          sandboxVersion,
          image,
          dropZone,
        }),
      }

    return {
      ok: true,
      taskId: cleanTaskId,
      taskName: task?.name ?? cleanTaskId,
      target: cleanTarget,
      sandboxVersion,
      dropZone,
      hmacProvisioning: {
        envVar: 'SANDBOX_TASK_HMAC_SECRET',
        keyFingerprint: secretInfo.keyFingerprint,
        secret: secretInfo.secret,
        createdAt: secretInfo.createdAt,
        rotatedAt: secretInfo.rotatedAt,
        warning: '仅注入该单任务的隔离 Secrets，严禁跨任务复用或写入日志/代码仓。',
      },
      forbiddenSecrets: FORBIDDEN_CLOUD_SECRETS,
      manifest,
      generatedAt: iso(),
    }
  }

  // ── Ring 3：0-LLM 回流信封免疫入库流水线 ──

  function ingestEnvelope(rawEnvelope, {
    taskId = '',
    computeUnitId = '',
    sourcePath = null,
    persistToMemory = true,
    taskSecretOverride = null,
  } = {}) {
    const parsedPreview = typeof rawEnvelope === 'string'
      ? (() => { try { return JSON.parse(rawEnvelope) } catch (err) { logger?.debug?.(`dsh-assistant: 解析待检回流信封 JSON 失败: ${err?.message ?? err}`); return null } })()
      : rawEnvelope
    const resolvedTaskId = String(taskId || parsedPreview?.taskId || 'unknown').trim()
    const resolvedComputeId = String(computeUnitId || parsedPreview?.computeUnitId || '').trim() || null
    const activeProfile = store.getActiveSandboxProfile()
    const sandboxVersion = activeProfile?.version || 'v1'
    const secret = taskSecretOverride !== null ? taskSecretOverride : (getTaskSecret(resolvedTaskId) ?? '')

    const verdict = inspectSandboxEnvelope(rawEnvelope, {
      taskSecret: secret,
      expectedTaskId: taskId ? String(taskId).trim() : '',
      requireSignature: true,
    })

    if (!verdict.allowed) {
      const quarantine = store.insertSandboxQuarantine({
        taskId: resolvedTaskId,
        computeUnitId: resolvedComputeId,
        sandboxVersion,
        sourcePath,
        envelopeSha256: verdict.envelopeSha256,
        riskLevel: verdict.riskLevel === 'none' ? 'high' : verdict.riskLevel,
        violations: verdict.violations,
        rawEnvelope,
        detectedAt: iso(),
      })
      const violationCodes = verdict.violations.map((v) => v.code).join(', ')
      const audit = store.insertSandboxAuditRun({
        auditKind: 'envelope_ingest',
        sandboxVersion,
        taskId: resolvedTaskId,
        status: 'blocked',
        totalChecks: 1,
        passedChecks: 0,
        failedChecks: verdict.violations.length,
        redTeamLeaks: 0,
        summary: `0-LLM 防火墙拦截可疑回流信封（task=${resolvedTaskId}, risk=${verdict.riskLevel}, codes=${violationCodes}），已整包隔离至 ${quarantine.quarantineId}`,
        checks: verdict.violations,
        metadata: { quarantineId: quarantine.quarantineId, sourcePath, envelopeSha256: verdict.envelopeSha256 },
        startedAt: iso(),
      })
      logger?.warn?.(`dsh-assistant: 沙箱防火墙拦截回流信封 task=${resolvedTaskId} quarantine=${quarantine.quarantineId} risk=${verdict.riskLevel} violations=[${violationCodes}]`)
      onChanged?.({ kind: 'sandbox_quarantined', taskId: resolvedTaskId, quarantineId: quarantine.quarantineId })
      return {
        accepted: false,
        quarantined: true,
        quarantineId: quarantine.quarantineId,
        auditId: audit.auditId,
        riskLevel: verdict.riskLevel,
        violations: verdict.violations,
        authority: SANDBOX_MAX_AUTHORITY,
        routineRunId: null,
        eventId: null,
      }
    }

    const clean = verdict.sanitizedEnvelope
    // 二次断言：权威等级必须硬锁死在 external_system
    const enforcedAuthority = SANDBOX_MAX_AUTHORITY
    const taskMapping = store.getInfraTaskMapping(clean.taskId)

    let routineRunId = null
    if (taskMapping?.templateId && store.getDailyTodoTemplate?.(taskMapping.templateId)) {
      const tpl = store.getDailyTodoTemplate(taskMapping.templateId)
      const mappedStatus = clean.status === 'failed' ? 'failed' : 'completed'
      const runRecord = store.insertDailyRoutineRun({
        runId: `run_sb_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        templateId: tpl.templateId,
        owner: tpl.owner || 'assistant',
        day: clean.day || iso().slice(0, 10),
        status: mappedStatus,
        hasNewFindings: Boolean(clean.payload.hasNewFindings),
        headline: clean.payload.headline || `${taskMapping.name} 云沙箱回流`,
        reportMarkdown: clean.payload.reportMarkdown || clean.payload.summary || '',
        items: clean.payload.items,
        errorMessage: mappedStatus === 'failed' ? (clean.payload.summary || '云端任务执行失败') : null,
        startedAt: clean.runAt,
        finishedAt: iso(),
      })
      routineRunId = runRecord.runId

      const mergedSeen = [...new Set([...(tpl.seenKeys ?? []), ...(clean.payload.seenKeys ?? [])])].slice(-1000)
      store.updateDailyTodoTemplate(tpl.templateId, {
        seenKeys: mergedSeen,
        lastRunDay: clean.day || iso().slice(0, 10),
        lastRunAt: iso(),
        lastRunStatus: mappedStatus,
        lastSummary: clean.payload.headline || clean.payload.summary?.slice(0, 240) || tpl.lastSummary,
      })
    }

    let eventId = null
    if (persistToMemory) {
      const sourceId = `sandbox:${clean.taskId}`
      const existingSrc = store.getSource(sourceId)
      const nextSeq = (Number(existingSrc?.capturedSeq ?? 0) || 0) + 1
      const sourceRecord = {
        id: sourceId,
        kind: 'system',
        title: taskMapping?.name ? `云沙箱 · ${taskMapping.name}` : `云沙箱 · ${clean.taskId}`,
        status: 'ready',
        version: existingSrc?.version ?? 1,
        capturedSeq: nextSeq,
        occurredAt: clean.runAt,
        metadata: {
          ...(existingSrc?.metadata ?? {}),
          taskId: clean.taskId,
          computeUnitId: clean.computeUnitId,
          sandboxProfile: clean.sandboxProfile,
          authorityCeiling: enforcedAuthority,
          lastEnvelopeId: clean.envelopeId,
        },
      }
      const contentLines = [
        `[云沙箱回流 task=${clean.taskId} status=${clean.status} authority=${enforcedAuthority}]`,
        clean.payload.headline,
        clean.payload.summary,
        ...clean.payload.items.slice(0, 20).map((it) => `- ${it.title || it.key}${it.summary ? `：${it.summary}` : ''}${it.url ? ` (${it.url})` : ''}`),
      ].filter(Boolean)

      const evId = `ev_sb_${createHash('sha256').update(`${clean.taskId}:${clean.envelopeId}:${clean.envelopeSha256}`).digest('hex').slice(0, 20)}`
      store.appendEpisodicEvents({
        source: sourceRecord,
        events: [{
          eventId: evId,
          sourceId,
          sourceVersion: existingSrc?.version ?? 1,
          sourceSeq: nextSeq,
          eventType: 'sandbox_envelope',
          occurredAt: clean.runAt,
          role: 'external_system',
          authority: enforcedAuthority,
          actor: clean.computeUnitId || 'untrusted_cloud_sandbox',
          context: `sandbox:${clean.taskId}`,
          signalKind: 'sandbox_envelope',
          content: contentLines.join('\n'),
          locator: {
            envelopeId: clean.envelopeId,
            taskId: clean.taskId,
            envelopeSha256: clean.envelopeSha256,
            sandboxProfile: clean.sandboxProfile,
            sourcePath,
            routineRunId,
            verifiedBy: 'zero_llm_firewall',
            authority: enforcedAuthority,
          },
        }],
      })
      eventId = evId
    }

    const audit = store.insertSandboxAuditRun({
      auditKind: 'envelope_ingest',
      sandboxVersion,
      taskId: clean.taskId,
      status: 'passed',
      totalChecks: 1,
      passedChecks: 1,
      failedChecks: 0,
      redTeamLeaks: 0,
      summary: `0-LLM 防火墙校验通过并入库（task=${clean.taskId}, envelope=${clean.envelopeId}, authority=${enforcedAuthority}）`,
      checks: [{ id: 'envelope_firewall', passed: true, authority: enforcedAuthority, envelopeId: clean.envelopeId }],
      metadata: { envelopeId: clean.envelopeId, routineRunId, eventId, sourcePath },
      startedAt: iso(),
    })

    logger?.info?.(`dsh-assistant: 沙箱回流信封校验通过 task=${clean.taskId} envelope=${clean.envelopeId} authority=${enforcedAuthority}`)
    onChanged?.({ kind: 'sandbox_envelope_ingested', taskId: clean.taskId, envelopeId: clean.envelopeId })

    return {
      accepted: true,
      quarantined: false,
      authority: enforcedAuthority,
      envelopeId: clean.envelopeId,
      taskId: clean.taskId,
      routineRunId,
      eventId,
      auditId: audit.auditId,
      envelope: clean,
    }
  }

  // ── Ring 4：持续自检、红队回归套件与 v1 → v2 → v3 平滑演进 ──

  function runSelfAudit({ includeRedTeam = true, syncStatus = null } = {}) {
    const startedAt = iso()
    const profiles = store.listSandboxProfiles()
    const activeProfile = store.getActiveSandboxProfile()
    const sandboxVersion = activeProfile?.version || 'v1'
    const computeUnits = store.listInfraComputeUnits()
    const storageUnits = store.listInfraStorageUnits()
    const taskMappings = store.listInfraTaskMappings()
    const openQuarantines = store.countSandboxQuarantine({ status: 'quarantined' })

    const checks = []
    const addCheck = (id, name, passed, detail, severity = 'high') => {
      checks.push({ id, name, passed: Boolean(passed), severity, detail })
    }

    // 1. 沙箱规范版本与演进路线检查
    const hasV1 = profiles.some((p) => p.version === 'v1')
    const hasRoadmap = profiles.some((p) => p.version === 'v2') && profiles.some((p) => p.version === 'v3')
    addCheck('profile_v1_active', '沙箱基线规范与演进路线就绪', hasV1 && Boolean(activeProfile), `active=${sandboxVersion}, roadmap(v2/v3)=${hasRoadmap}`)

    // 2. 存储分区硬隔离检查（主备密区 vs 单任务隔离投递区）
    const cloudDrive = storageUnits.find((s) => s.kind === 'cloud_drive')
    const hasVaultZone = Boolean(cloudDrive?.zones?.some((z) => z.zoneId === VAULT_ZONE_ID))
    const hasDropZone = Boolean(cloudDrive?.zones?.some((z) => z.zoneId === SANDBOX_DROP_ZONE_ID))
    const vaultLocalOnly = !cloudDrive || Boolean(cloudDrive.zones?.find((z) => z.zoneId === VAULT_ZONE_ID)?.accessPolicy?.includes('local_mac_only'))
    addCheck(
      'storage_zone_isolation',
      '加密云存储双区硬隔离（主备密区 vs 单任务投递区）',
      !cloudDrive || (hasVaultZone && hasDropZone && vaultLocalOnly),
      cloudDrive
        ? `vault=${hasVaultZone}(local_mac_only=${vaultLocalOnly}), sandbox_drop=${hasDropZone}`
        : '尚未登记云盘存储单元（仅本机模式）',
    )

    // 3. 本地敏感任务不可映射至不可信云算力
    const computeById = new Map(computeUnits.map((c) => [c.id, c]))
    const localLeakTasks = taskMappings.filter((t) => {
      if (!isLocalOnlyTask(t)) return false
      const cur = computeById.get(t.currentCompute)
      return cur && cur.trustTier !== 'trusted_local_brain'
    })
    addCheck(
      'local_only_task_boundary',
      '本地隐私任务（音频/主库备份）未越界绑定不可信云算力',
      localLeakTasks.length === 0,
      localLeakTasks.length === 0 ? '全部本机隐私任务均停留在 trusted_local_brain' : `越界任务: ${localLeakTasks.map((t) => t.taskId).join(', ')}`,
      'critical',
    )

    // 4. Manifest v1 加固生成自检（GitHub Actions + Docker + 拒绝本机敏感任务导出）
    let manifestHardeningOk = false
    let manifestDetail = ''
    try {
      const gh = generateManifest({ taskId: 'task:sandbox-selfcheck-probe', target: 'github_actions' })
      const dk = generateManifest({ taskId: 'task:sandbox-selfcheck-probe', target: 'docker_container' })
      const ghContent = String(gh.manifest?.content ?? '')
      const dkCmd = String(dk.manifest?.command ?? '')
      const ghOk = ghContent.includes('contents: read')
        && !ghContent.includes('pull_request_target')
        && ghContent.includes('::add-mask::')
        && ghContent.includes('@11bd71901bbe5b1630ceea73d27597364c9af683')
      const dkOk = dkCmd.includes('--read-only')
        && dkCmd.includes('--cap-drop=ALL')
        && dkCmd.includes('--security-opt=no-new-privileges:true')
        && dkCmd.includes('--user 65532:65532')
        && dkCmd.includes('--pids-limit=')
      manifestHardeningOk = ghOk && dkOk
      manifestDetail = `github_actions=${ghOk}, docker=${dkOk}`
    } catch (err) {
      manifestDetail = `模板自检异常: ${err?.message ?? err}`
    }
    addCheck('manifest_v1_hardening', 'Profile v1 最小权限运行模板加固校验', manifestHardeningOk, manifestDetail, 'critical')

    // 5. 红队防注入与越权回归套件（核心门控：要求 leaks === 0）
    let redTeamResult = null
    let redTeamLeaks = 0
    if (includeRedTeam) {
      redTeamResult = runFirewallRedTeamSuite()
      redTeamLeaks = redTeamResult.leaks
      addCheck(
        'firewall_red_team_regression',
        `0-LLM 防火墙红队回归套件（${redTeamResult.passed}/${redTeamResult.total}）`,
        redTeamResult.allPassed,
        `leaks=${redTeamResult.leaks}, passed=${redTeamResult.passed}/${redTeamResult.total}`,
        'critical',
      )
    }

    // 6. 隔离区告警与云同步状态提示（仅记录信息，needs_oauth 不算安全失败）
    addCheck(
      'quarantine_backlog_visibility',
      '防火墙隔离区状态观测',
      true,
      openQuarantines > 0 ? `当前有 ${openQuarantines} 条待复核隔离信封` : '隔离区清空（0 条待复核）',
      'info',
    )
    if (syncStatus) {
      addCheck(
        'cloud_sync_readiness',
        '加密云存储同步总线状态',
        true,
        `state=${syncStatus.state}${syncStatus.rcloneVersion ? `, rclone=${syncStatus.rcloneVersion}` : ''}`,
        'info',
      )
    }

    const totalChecks = checks.length
    const passedChecks = checks.filter((c) => c.passed).length
    const failedChecks = totalChecks - passedChecks
    const status = failedChecks > 0 || redTeamLeaks > 0
      ? 'failed'
      : (openQuarantines > 0 ? 'warning' : 'passed')
    const summary = status === 'failed'
      ? `沙箱自检失败：${failedChecks}/${totalChecks} 项未通过（红队漏放 ${redTeamLeaks}）`
      : `沙箱 ${sandboxVersion} 自检通过（${passedChecks}/${totalChecks} 项通过 · 红队 0 漏放${openQuarantines > 0 ? ` · 待复核隔离 ${openQuarantines} 条` : ''}）`

    const record = store.insertSandboxAuditRun({
      auditKind: includeRedTeam ? 'red_team' : 'self_check',
      sandboxVersion,
      status,
      totalChecks,
      passedChecks,
      failedChecks,
      redTeamLeaks,
      summary,
      checks,
      metadata: {
        redTeam: redTeamResult,
        openQuarantines,
        syncState: syncStatus?.state ?? null,
      },
      startedAt,
      finishedAt: iso(),
    })

    logger?.info?.(`dsh-assistant: ${summary}`)
    onChanged?.({ kind: 'sandbox_audit_completed', auditId: record.auditId, status: record.status })
    return record
  }

  function upgradeSandboxProfile(targetVersion, { changelog = '' } = {}) {
    const ver = String(targetVersion ?? '').trim()
    const profile = store.getSandboxProfile(ver)
    if (!profile) {
      throw sandboxError('SANDBOX_PROFILE_NOT_FOUND', `沙箱规范版本 "${ver}" 不存在`, 404)
    }
    const prev = store.getActiveSandboxProfile()
    const gate = runSelfAudit({ includeRedTeam: true })
    if (gate.status === 'failed' || gate.redTeamLeaks > 0) {
      throw sandboxError('SANDBOX_UPGRADE_BLOCKED', `升级至 ${ver} 被安全自检门控拦截：${gate.summary}`, 409, { auditId: gate.auditId })
    }
    const activated = store.setActiveSandboxProfile(ver)
    if (changelog) {
      store.upsertSandboxProfile({ ...activated, changelog })
    }
    const audit = store.insertSandboxAuditRun({
      auditKind: 'profile_upgrade',
      sandboxVersion: ver,
      status: 'passed',
      totalChecks: 1,
      passedChecks: 1,
      failedChecks: 0,
      redTeamLeaks: 0,
      summary: `沙箱规范已平滑演进：${prev?.version || 'none'} → ${ver}${changelog ? `（${changelog}）` : ''}`,
      checks: [{ id: 'upgrade_gate', passed: true, from: prev?.version || null, to: ver, gateAuditId: gate.auditId }],
      startedAt: iso(),
    })
    syncTopologyToFile()
    onChanged?.({ kind: 'sandbox_profile_upgraded', from: prev?.version || null, to: ver })
    return {
      ok: true,
      previousVersion: prev?.version ?? null,
      activeProfile: store.getActiveSandboxProfile(),
      audit,
    }
  }

  function getSandboxStatus() {
    const profiles = store.listSandboxProfiles()
    const activeProfile = store.getActiveSandboxProfile()
    const latestAudit = store.latestSandboxAuditRun({ auditKind: 'red_team' })
      ?? store.latestSandboxAuditRun({ auditKind: 'self_check' })
      ?? store.latestSandboxAuditRun()
    const recentAudits = store.listSandboxAuditRuns({ limit: 10 })
    const openQuarantineCount = store.countSandboxQuarantine({ status: 'quarantined' })
    const totalQuarantineCount = store.countSandboxQuarantine({ status: null })
    const recentQuarantines = store.listSandboxQuarantine({ limit: 10 })
    return {
      activeVersion: activeProfile?.version ?? 'v1',
      activeProfile,
      profiles,
      authorityCeiling: SANDBOX_MAX_AUTHORITY,
      forbiddenSecrets: FORBIDDEN_CLOUD_SECRETS,
      taskKeys: listRedactedTaskKeys(),
      quarantine: {
        openCount: openQuarantineCount,
        totalCount: totalQuarantineCount,
        recent: recentQuarantines.map((q) => ({
          quarantineId: q.quarantineId,
          taskId: q.taskId,
          riskLevel: q.riskLevel,
          status: q.status,
          violationCodes: (q.violations ?? []).map((v) => v.code),
          detectedAt: q.detectedAt,
        })),
      },
      latestAudit,
      recentAudits,
    }
  }

  function getOverview({ syncStatus = null } = {}) {
    const computeUnits = store.listInfraComputeUnits()
    const storageUnits = store.listInfraStorageUnits()
    const taskMappings = store.listInfraTaskMappings()
    const sandbox = getSandboxStatus()
    return {
      schemaVersion: 2,
      topologyPath: resolveTopologyPath() || null,
      brain: {
        id: 'brain:dsh-assistant',
        name: 'DSH 小助理本体',
        role: '统一记忆、决策、调度、0-LLM 免疫防注入校验与对话',
        authorityCeilingForCloud: SANDBOX_MAX_AUTHORITY,
      },
      computeUnits,
      storageUnits,
      taskMappings,
      sandbox,
      cloudSync: syncStatus,
      counts: {
        computeUnits: computeUnits.length,
        onlineComputeUnits: computeUnits.filter((c) => ['online', 'ssh_authenticated', 'available_partial'].includes(c.status)).length,
        storageUnits: storageUnits.length,
        taskMappings: taskMappings.length,
        openQuarantines: sandbox.quarantine.openCount,
        auditRuns: sandbox.recentAudits.length,
      },
    }
  }

  return {
    ensureTopologySeeded,
    syncTopologyToFile,
    resolveTopologyPath,
    ensureTaskSecret,
    getTaskSecret,
    listRedactedTaskKeys,
    generateManifest,
    ingestEnvelope,
    runSelfAudit,
    upgradeSandboxProfile,
    getSandboxStatus,
    getOverview,
  }
}
