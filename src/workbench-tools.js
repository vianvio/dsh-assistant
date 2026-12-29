/**
 * workbench-tools —— 专属「小助理」对话的工作台检索、引用解析与直接执行变更工具。
 *
 * 架构纪律：
 *  1. 工具与旧式 requestId 彻底解耦：在专属「小助理」对话中直接触发。
 *  2. 专属「小助理」对话保留 DSH 通用工具（读工作区文件、查代码、联网搜索等），此处仅追加工作台专用工具。
 *  3. 当用户明确指示处理工作台记忆（清理冲突、核实/否定断言、更新事情、合并实体、增删关系、写入规则）时，
 *     小助理应通过 `dsh_assistant_apply_changes` 直接落库执行完毕，并产出带「撤销本次变更」一键回滚的
 *     执行回执卡（经 WorkbenchUserInputAdapter -> applyPlan() 记录完整 L1 审计与回滚快照），
 *     绝不要只输出操作建议让用户自己点击。
 */

import { workbenchError } from './workbench-core.js'
import { readService } from './dsh-context.js'

const str = { type: 'string' }
const ids = { type: 'array', items: str }
const objectSchema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: '<dsh-assistant:workbench-receipt>\n' + JSON.stringify(value) + '\n</dsh-assistant:workbench-receipt>' }],
}

export function registerWorkbenchTools(ctx, core) {
  const registry = readService(ctx, 'tools')
  if (!registry || (typeof registry.include !== 'function' && typeof registry.register !== 'function')) return () => {}

  const definitions = [
    {
      name: 'dsh_assistant_read',
      description: '读取工作台 L2 活事情档案、待核实/冲突断言、人物/项目实体、记忆关系图谱及 L1 FTS5 原始依据（纯只读）；若宿主已安装通用记忆插件 dsh-plugin-novamemory，可传 includeNovaMemory=true 同步返回 novaMemory L3 场景重建与跨工作区记忆线索。修改工作台记忆前先读取最新版本与逐字依据。',
      parameters: objectSchema({
        query: str,
        searchL1: str,
        matterIds: ids,
        itemIds: ids,
        eventIds: ids,
        evidenceIds: ids,
        domainId: str,
        includeGraph: { type: 'boolean' },
        includeNovaMemory: { type: 'boolean' },
        novaMemoryNamespace: str,
        includeWorkspaces: { type: 'boolean' },
        objectRefs: { type: 'array', items: objectSchema({ type: str, id: str }, ['type', 'id']) },
      }),
      run: (args, sessionId) => (
        typeof core.readForAgentWithNovaMemory === 'function'
          ? core.readForAgentWithNovaMemory(args, sessionId)
          : core.readForAgent(args, sessionId)
      ),
    },
    {
      name: 'dsh_assistant_resolve_ref',
      description: '解析用户消息中附带的工作台页面区域引用标记（如 @wb[ref_xxxx|matter|支付网关]）。传入 refIds 数组即可获取引用当时的完整界面快照、最新实时 L2 档案状态以及对应 L1 逐字原始依据。',
      parameters: objectSchema({
        refIds: ids,
      }, ['refIds']),
      run: (args, sessionId) => {
        if (!core.sessionAllowed(sessionId)) throw workbenchError('SESSION_SCOPE', '工具只能在专属小助理会话中执行', 403)
        return { resolved: core.resolveReferences(args.refIds ?? []) }
      },
    },
    {
      name: 'dsh_assistant_apply_changes',
      description: '直接执行工作台 L2 记忆变更并立即落库生效，同时在对话流内展示带「撤销本次变更」一键回滚按钮的执行回执卡。支持操作：verify_claim / negate_claim / resolve_conflict / update_matter / update_entity / merge_entities / mark_not_same / upsert_relation / remove_relation / upsert_directive；也可传 proposalId（及可选 action=apply|reject）直接应用或驳回历史残留的待确认提案。当主人让你清理冲突、核实/否定断言、更新事情、合并实体、记录规则或直接「你操作掉」时，必须调用本工具直接办完并简明汇报结果，绝不要只给操作建议或让主人自己去点按钮；仅当存在真实业务歧义无法代拍板时，先简短问清再执行。',
      parameters: objectSchema({
        title: str,
        rationale: str,
        proposalId: str,
        action: { type: 'string', enum: ['apply', 'reject'] },
        changeIds: ids,
        changes: {
          type: 'array',
          items: objectSchema({
            id: str,
            op: {
              type: 'string',
              enum: [
                'verify_claim',
                'negate_claim',
                'resolve_conflict',
                'update_matter',
                'update_entity',
                'merge_entities',
                'mark_not_same',
                'upsert_relation',
                'remove_relation',
                'upsert_directive',
              ],
            },
            targetKind: str,
            targetId: str,
            label: str,
            beforeSummary: str,
            afterSummary: str,
            patch: { type: 'object', additionalProperties: true },
            evidenceIds: ids,
            expectedVersion: { type: 'integer' },
          }, ['op', 'afterSummary']),
        },
      }),
      run: (args, sessionId, callId) => core.applyChanges(args, sessionId, callId),
    },
    {
      name: 'dsh_assistant_handoff_session',
      description: '将涉及改代码、修 Bug、实现功能或仓库排查的任务打包转交到目标业务工作区：创建持久闭环工单并在目标工作区启动独立 Worker 会话（同仓并发写时按策略自动启用 git worktree 隔离），返回带实时状态与「打开该工作会话 ↗」按钮的工单回执卡。小助理作为信息与事务管家不直接改业务代码，遇到改代码需求请直接调用本工具转交执行。',
      parameters: objectSchema({
        title: str,
        objective: str,
        workspacePath: str,
        matterId: str,
        contextSummary: str,
        constraints: ids,
        idempotencyKey: str,
        isolationMode: { type: 'string', enum: ['auto', 'shared', 'worktree'] },
        writeIntent: { type: 'string', enum: ['write', 'readonly'] },
        priority: { type: 'string', enum: ['normal', 'high'] },
      }, ['title', 'objective']),
      run: (args, sessionId) => core.handoffToWorkSession(args, sessionId),
    },
    {
      name: 'dsh_assistant_ticket_list',
      description: '只读查询当前所有闭环执行工单的结构化全貌（含状态分桶计数、工作区、当前阶段、待拍板卡点与最新回流结论）。在向在途任务追补指令、回答主人“现在跑着的几个任务怎么样了”或路由消歧前，请先调用本工具获取准确 ticketId，绝不靠记忆猜测会话。',
      parameters: objectSchema({
        status: { type: 'string', enum: ['all', 'active', 'triage', 'healthy', 'queued', 'working', 'waiting_human', 'reviewable', 'failed', 'done', 'cancelled', 'archived'] },
        workspace: str,
        matterId: str,
        limit: { type: 'integer' },
      }),
      run: (args) => core.listTickets({
        status: args.status && args.status !== 'all' ? args.status : null,
        workspace: args.workspace ?? null,
        matterId: args.matterId ?? null,
        limit: args.limit ?? 50,
      }),
    },
    {
      name: 'dsh_assistant_ticket_command',
      description: '向指定在途闭环工单下发追补路由或状态指令：followup（向原 Worker 会话追补需求，常规用 queue、紧急中途纠偏用 steer）、decide（回复 waiting_human 拍板选项/说明）、accept（验收闭环）、retry（失败或卡死后重试/重开会话）、cancel（取消中止）、reopen（重开已闭环工单）。调用前请确保已通过 dsh_assistant_ticket_list 精确确认 ticketId。',
      parameters: objectSchema({
        ticketId: str,
        action: { type: 'string', enum: ['followup', 'decide', 'accept', 'retry', 'cancel', 'reopen'] },
        deliveryMode: { type: 'string', enum: ['queue', 'steer'] },
        message: str,
        selectedOption: str,
        isRework: { type: 'boolean' },
        newSession: { type: 'boolean' },
        reason: str,
        operationId: str,
      }, ['ticketId', 'action']),
      run: (args) => core.executeTicketCommand(args.ticketId, { ...args, actor: 'router' }),
    },
    {
      name: 'dsh_assistant_recordings',
      description: '小助理内置「无感连续双耳 + 多路线听觉引擎」正交听觉中枢（耳朵）工具（0 LLM 确定性执行）：输入侧统一编排钉钉 A1 蓝牙主耳、Mac 内置麦（互斥仲裁）与 Mac 系统音频 Process Tap `system_only`（独立并行监听视频/网会，带外放回声去重、音乐播放器进程过滤与媒体声纹防污染）；计算侧通过通用 SpeechRouter 将实时流、离线转写、高精度慢轨精修与声纹提取按能力槽位级联路由至多条可独立并存的执行路线——默认实时流按「直连 H20（`direct_h20`，全双工 WS/HTTP 零阻塞）→ 本机端侧 MLX（`local_edge`，低延迟零配置离线兜底）→ DSTN 共享网络（`dstn_mcp`，免重登自适应 PCM 合并攒包防积压）」级联，会后慢轨精修与声纹提取按「直连 H20 → DSTN → 星河启智个人算力网（`compute_mesh`）」级联，快轨支持超水位跳帧保此刻与 1-2s 流式草稿（livePartial），所有外部回流均经本机 0-LLM 防幻觉守门与本机声纹主库裁决。支持：status（双耳仲裁/各听觉源/四槽位路由/三路并存状态与延迟/快轨水位与跳帧指标/慢轨队列/现场上下文）、speech_routes（查看直连 H20 / 本机 MLX / DSTN / 算力网四槽位听觉路线与算力网节点池状态）、asr_health（独立探测直连 H20、DSTN、本机 MLX 与算力网各路线就绪态与延迟，可传 providerId）、recent（刚听到的实时片段+实时草稿+关联事情）、live_context（近 5-10 分钟活跃说话人/关系/关联事项/口头待办）、list（全部多源录音归档及精修状态）、sync（离线同步与跨源去重）、mute / unmute（临时静音/恢复）、transcribe（入队转写）、refine（触发离线精修：传 taskUuid 精修单条或 sinceDays+limit 批量精修，可选 route="direct_h20"|"dstn_mcp"|"remote_service"|"compute_mesh" 与 parallelMesh=true 并行批处理）、search（毫秒级检索最新精修逐字稿）、voiceprints（查看已建声纹库与待确认聚类）、resolve_voiceprint（指认待确认音频身份并回填历史记录与关系）、migrate_voiceprints（重提已确认声纹档案的高维质心，可选 route="compute_mesh"）、cleanup_voiceprint_fragments（预览或清理历史碎片化待确认声纹）。严禁自己写脚本连蓝牙或手动转写，请直接调用本工具。',
      parameters: objectSchema({
        action: {
          type: 'string',
          enum: [
            'status',
            'speech_routes',
            'asr_health',
            'recent',
            'live_context',
            'list',
            'sync',
            'mute',
            'unmute',
            'transcribe',
            'refine',
            'search',
            'voiceprints',
            'resolve_voiceprint',
            'migrate_voiceprints',
            'cleanup_voiceprint_fragments',
            'mcp_tools',
            'mcp_call',
            'dstn_directory',
            'dstn_pair',
          ],
        },
        providerId: str,
        route: str,
        parallelMesh: { type: 'boolean' },
        sourceId: str,
        sinceMinutes: { type: 'integer' },
        sinceDays: { type: 'integer' },
        fullSync: { type: 'boolean' },
        date: str,
        windowMinutes: { type: 'integer' },
        query: str,
        reason: str,
        taskUuid: str,
        pendingId: str,
        profileId: str,
        resolveAction: { type: 'string', enum: ['owner', 'person', 'ignore'] },
        isOwner: { type: 'boolean' },
        personName: str,
        personId: str,
        relationToOwner: str,
        toolName: str,
        toolArgs: { type: 'object', additionalProperties: true },
        pairCode: str,
        force: { type: 'boolean' },
        sync: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        legacyEnginesOnly: { type: 'boolean' },
        highValueOnly: { type: 'boolean' },
        cleanupLegacyFragments: { type: 'boolean' },
        minAudioBytes: { type: 'integer' },
        minEvents: { type: 'integer' },
        maxSampleCount: { type: 'integer' },
        maxDurationMs: { type: 'integer' },
        limit: { type: 'integer' },
      }, ['action']),
      run: async (args) => {
        if (args.action === 'status') {
          return {
            ...core.audioStatus(),
            liveContext: core.liveAudioContext({ windowMinutes: args.windowMinutes ?? 10 }),
          }
        }
        if (args.action === 'speech_routes') {
          const routes = core.speechRoutesStatus()
          const meshPool = await core.speechMeshPoolStatus({ force: Boolean(args.force) })
          return { ...routes, meshPool }
        }
        if (args.action === 'asr_health') {
          return core.asrHealth({ force: args.force !== false, providerId: args.providerId || '' })
        }
        if (args.action === 'recent') {
          return {
            ...core.recentHeard({
              limit: args.limit ?? 30,
              sinceMinutes: args.sinceMinutes ?? 60,
              sourceId: args.sourceId ?? null,
              providerId: args.providerId ?? null,
            }),
            liveContext: core.liveAudioContext({ windowMinutes: args.windowMinutes ?? 10 }),
          }
        }
        if (args.action === 'live_context') {
          return core.liveAudioContext({ windowMinutes: args.windowMinutes ?? 10 })
        }
        if (args.action === 'list') return core.listRecordings()
        if (args.action === 'sync') {
          return core.syncRecordings({
            limit: args.limit,
            providerId: args.providerId ?? null,
            sinceDays: args.sinceDays,
            fullSync: Boolean(args.fullSync),
            date: args.date,
            taskUuid: args.taskUuid,
          })
        }
        if (args.action === 'mute') {
          return core.setAudioMuted({ muted: true, reason: args.reason || 'assistant_tool_mute' })
        }
        if (args.action === 'unmute') {
          return core.setAudioMuted({ muted: false, reason: args.reason || 'assistant_tool_unmute' })
        }
        if (args.action === 'transcribe') return core.transcribeRecording(args.taskUuid, { force: Boolean(args.force) })
        if (args.action === 'refine') {
          if (args.taskUuid) {
            return core.refineRecording(args.taskUuid, {
              force: Boolean(args.force),
              sync: Boolean(args.sync),
              ...(args.route ? { route: args.route } : {}),
              ...(args.providerId ? { providerId: args.providerId } : {}),
            })
          }
          return core.batchRefineRecordings({
            sinceDays: args.sinceDays ?? 30,
            limit: args.limit ?? 20,
            force: Boolean(args.force),
            highValueOnly: args.highValueOnly !== false,
            cleanupLegacyFragments: Boolean(args.cleanupLegacyFragments),
            ...(args.minAudioBytes != null ? { minAudioBytes: args.minAudioBytes } : {}),
            ...(args.minEvents != null ? { minEvents: args.minEvents } : {}),
            ...(args.route ? { route: args.route } : {}),
            ...(args.providerId ? { providerId: args.providerId } : {}),
            parallelMesh: Boolean(args.parallelMesh),
          })
        }
        if (args.action === 'search') return core.searchRecordings(args.query ?? '', { limit: args.limit ?? 20 })
        if (args.action === 'voiceprints') return core.listVoiceprints()
        if (args.action === 'resolve_voiceprint') {
          return core.resolveVoiceprint(args.pendingId, {
            action: args.resolveAction,
            isOwner: args.isOwner,
            personName: args.personName,
            personId: args.personId,
            relationToOwner: args.relationToOwner,
          })
        }
        if (args.action === 'migrate_voiceprints') {
          return core.migrateVoiceprintsToRemote({
            force: Boolean(args.force),
            ...(args.route ? { route: args.route } : {}),
            ...(args.providerId ? { providerId: args.providerId } : {}),
          })
        }
        if (args.action === 'cleanup_voiceprint_fragments') {
          return core.cleanupVoiceprintFragments({
            legacyEnginesOnly: args.legacyEnginesOnly !== false,
            maxSampleCount: args.maxSampleCount,
            maxDurationMs: args.maxDurationMs,
            dryRun: Boolean(args.dryRun),
          })
        }
        if (args.action === 'mcp_tools') {
          return core.listAudioMcpTools({ force: Boolean(args.force) })
        }
        if (args.action === 'mcp_call') {
          return core.callAudioMcpTool({
            name: args.toolName,
            arguments: args.toolArgs && typeof args.toolArgs === 'object' ? args.toolArgs : {},
          })
        }
        if (args.action === 'dstn_directory') {
          return core.dstnListDirectory()
        }
        if (args.action === 'dstn_pair') {
          return core.dstnPairMcp({ code: args.pairCode })
        }
        throw workbenchError('INVALID_ACTION', '不支持的录音工具动作')
      },
    },
    {
      name: 'dsh_assistant_daily_todo',
      description: '管理「今日下一步」（综合全部项目会话、工作决策、日常生活与听记、本机日历/提醒事项、飞书日历与近期飞书对话给出的紧迫度下一步建议）及双主体每日计划/助理代办。支持：list（返回 nextStepPlan 下一步建议、work/life 分组与完整清单）、add（新建工作或生活任务，支持 category="work"|"life"、urgency、whyNow、nextStep、asTemplate）、update（编辑/勾选完成/更新步骤 checklist/已读消红/暂缓/置顶/改分类）、feedback（对建议反馈 not_urgent/defer_evening/defer_tomorrow/pin_now/skip）、authorize_schedule（同步本机 macOS 日历与提醒事项）、feishu_auth_start（弹出独立浏览器窗口进行飞书扫码登录，免开放平台权限审批）、feishu_auth_complete（确认飞书扫码登录并同步日历与对话）、delete、refresh（立即重算全局下一步建议）、promote_ticket（派工单）、模板与计划/代办管理（list_templates / add_template / update_template / delete_template / generate_plan_today / run_routine / list_routine_runs）。',
      parameters: objectSchema({
        action: {
          type: 'string',
          enum: [
            'list',
            'add',
            'update',
            'delete',
            'feedback',
            'authorize_schedule',
            'feishu_auth_start',
            'feishu_auth_complete',
            'refresh',
            'promote_ticket',
            'list_templates',
            'add_template',
            'update_template',
            'delete_template',
            'generate_plan_today',
            'run_routine',
            'list_routine_runs',
          ],
        },
        day: str,
        bucket: { type: 'string', enum: ['daily', 'in_progress', 'done'] },
        category: { type: 'string', enum: ['work', 'life'] },
        urgency: { type: 'string', enum: ['now', 'next', 'today', 'later'] },
        feedbackAction: { type: 'string', enum: ['not_urgent', 'defer_evening', 'defer_tomorrow', 'pin_now', 'skip'] },
        feedbackNote: str,
        whyNow: str,
        nextStep: str,
        timeWindow: str,
        dueAt: str,
        owner: { type: 'string', enum: ['user', 'assistant'] },
        generationMode: { type: 'string', enum: ['static', 'plan_generated', 'assistant_routine'] },
        todoId: str,
        templateId: str,
        title: str,
        summary: str,
        notes: str,
        planSpec: { type: 'object', additionalProperties: true },
        executionPrompt: str,
        scheduleTime: str,
        scheduleDays: ids,
        notifyPolicy: { type: 'string', enum: ['always', 'only_on_new_findings'] },
        priority: { type: 'integer' },
        status: { type: 'string', enum: ['open', 'in_progress', 'waiting', 'reviewable', 'blocked', 'failed', 'done', 'snoozed', 'cancelled'] },
        pinned: { type: 'boolean' },
        enabled: { type: 'boolean' },
        snoozeUntil: str,
        matterId: str,
        workspacePath: str,
        objective: str,
        asTemplate: { type: 'boolean' },
        force: { type: 'boolean' },
        async: { type: 'boolean' },
        markFindingsRead: { type: 'boolean' },
        checklist: {
          type: 'array',
          items: objectSchema({
            text: str,
            done: { type: 'boolean' },
          }, ['text']),
        },
        callbackKey: str,
        externalRef: str,
        deviceCode: str,
        limit: { type: 'integer' },
      }, ['action']),
      run: async (args) => {
        switch (args.action) {
          case 'list':
            return core.listDailyTodos({ day: args.day, bucket: args.bucket ?? null })
          case 'add':
            return core.createDailyTodo({
              day: args.day,
              bucket: args.bucket,
              category: args.category,
              urgency: args.urgency,
              whyNow: args.whyNow,
              nextStep: args.nextStep,
              timeWindow: args.timeWindow,
              dueAt: args.dueAt,
              title: args.title,
              summary: args.summary ?? args.notes,
              priority: args.priority,
              matterId: args.matterId,
              workspacePath: args.workspacePath,
              asTemplate: Boolean(args.asTemplate),
              checklist: args.checklist,
              callbackKey: args.callbackKey,
              externalRef: args.externalRef,
              pinned: args.pinned,
            })
          case 'update':
            return core.updateDailyTodo(args.todoId, {
              title: args.title,
              summary: args.summary,
              category: args.category,
              urgency: args.urgency,
              whyNow: args.whyNow,
              nextStep: args.nextStep,
              timeWindow: args.timeWindow,
              dueAt: args.dueAt,
              priority: args.priority,
              status: args.status,
              bucket: args.bucket,
              pinned: args.pinned,
              snoozeUntil: args.snoozeUntil,
              matterId: args.matterId,
              workspacePath: args.workspacePath,
              checklist: args.checklist,
              markFindingsRead: args.markFindingsRead,
            })
          case 'feedback':
            return core.submitDailyTodoFeedback(args.todoId, {
              action: args.feedbackAction,
              note: args.feedbackNote,
              title: args.title,
            })
          case 'authorize_schedule':
            return core.authorizeSystemSchedule({})
          case 'feishu_auth_start':
            return core.startFeishuLogin({})
          case 'feishu_auth_complete':
            return core.completeFeishuLogin({ deviceCode: args.deviceCode })
          case 'delete':
            return core.deleteDailyTodo(args.todoId)
          case 'refresh':
            return core.refreshDailyTodos({ force: args.force !== false })
          case 'promote_ticket':
            return core.promoteDailyTodoToTicket(args.todoId, {
              workspacePath: args.workspacePath,
              objective: args.objective,
              matterId: args.matterId,
            })
          case 'list_templates':
            return core.listDailyTodoTemplates({
              owner: args.owner ?? null,
              generationMode: args.generationMode ?? null,
            })
          case 'add_template':
            return core.createDailyTodoTemplate({
              owner: args.owner,
              generationMode: args.generationMode,
              title: args.title,
              notes: args.notes ?? args.summary ?? '',
              planSpec: args.planSpec,
              executionPrompt: args.executionPrompt,
              scheduleTime: args.scheduleTime,
              scheduleDays: args.scheduleDays,
              notifyPolicy: args.notifyPolicy,
              priority: args.priority,
              matterId: args.matterId,
              workspacePath: args.workspacePath,
              enabled: args.enabled !== false,
            })
          case 'update_template':
            return core.updateDailyTodoTemplate(args.templateId, {
              owner: args.owner,
              generationMode: args.generationMode,
              title: args.title,
              notes: args.notes ?? args.summary,
              planSpec: args.planSpec,
              executionPrompt: args.executionPrompt,
              scheduleTime: args.scheduleTime,
              scheduleDays: args.scheduleDays,
              notifyPolicy: args.notifyPolicy,
              priority: args.priority,
              matterId: args.matterId,
              workspacePath: args.workspacePath,
              enabled: args.enabled,
            })
          case 'delete_template':
            return core.deleteDailyTodoTemplate(args.templateId)
          case 'generate_plan_today':
            return core.generateDailyPlan(args.templateId, {
              day: args.day,
              force: args.force !== false,
            })
          case 'run_routine':
            return core.runAssistantRoutine(args.templateId, {
              day: args.day,
              force: args.force !== false,
              async: Boolean(args.async),
            })
          case 'list_routine_runs':
            return core.listDailyRoutineRuns({
              templateId: args.templateId ?? null,
              owner: args.owner ?? null,
              day: args.day ?? null,
              limit: args.limit ?? 20,
            })
          default:
            throw workbenchError('INVALID_ACTION', '不支持的今日待办工具动作')
        }
      },
    },
    {
      name: 'dsh_assistant_infra',
      description: '管理「四层资源抽象底座（本体×任务×算力×存储）」、「云算力自保护沙箱（v1/v2/v3）」与「加密云存储同步总线（rclone + Google Drive 双区隔离）」。支持动作：overview（四层全貌与状态）、upsert_compute（登记/更新算力单元）、upsert_storage（登记/更新存储单元与分区）、upsert_task（登记/更新任务↔算力↔沙箱映射）、sandbox_status（查看沙箱版本/防线/自检/隔离概况）、sandbox_audit（执行沙箱自检与 0-LLM 防火墙红队回归）、sandbox_generate_manifest（为单云任务生成 v1 最小权限 GitHub Actions / Docker 加固模板与独立 HMAC 密钥，严禁导出本地隐私任务或主备密区）、sandbox_ingest_envelope（将云端回流 JSON 信封送入 0-LLM 防火墙校验入库或隔离）、quarantine_list（查看或处置被拦截隔离的可疑信封）、sync_status（探测 rclone 与加密云存储双区状态/OAuth 引导）、sync_now（触发跨设备记忆与当日待办同步 device_sync、SQLite 加密热备 sqlite、A1 录音冷归档 recordings 与单任务投递区双向同步 sandbox_drop）、sandbox_upgrade（通过安全门控平滑演进沙箱版本 v1→v2→v3）。',
      parameters: objectSchema({
        action: {
          type: 'string',
          enum: [
            'overview',
            'upsert_compute',
            'upsert_storage',
            'upsert_task',
            'sandbox_status',
            'sandbox_audit',
            'sandbox_generate_manifest',
            'sandbox_ingest_envelope',
            'sandbox_upgrade',
            'quarantine_list',
            'quarantine_resolve',
            'sync_status',
            'sync_now',
          ],
        },
        compute: { type: 'object', additionalProperties: true },
        storage: { type: 'object', additionalProperties: true },
        task: { type: 'object', additionalProperties: true },
        taskId: str,
        computeUnitId: str,
        target: { type: 'string', enum: ['github_actions', 'docker_container'] },
        scheduleCron: str,
        image: str,
        rotateSecret: { type: 'boolean' },
        egressAllowlist: ids,
        envelope: { type: 'object', additionalProperties: true },
        sourcePath: str,
        persistToMemory: { type: 'boolean' },
        includeRedTeam: { type: 'boolean' },
        version: str,
        changelog: str,
        quarantineId: str,
        status: str,
        note: str,
        scopes: ids,
        taskIds: ids,
        olderThanDays: { type: 'integer' },
        dryRun: { type: 'boolean' },
        refreshSync: { type: 'boolean' },
        limit: { type: 'integer' },
      }, ['action']),
      run: async (args) => {
        switch (args.action) {
          case 'overview':
            return core.infraOverview({ refreshSync: Boolean(args.refreshSync) })
          case 'upsert_compute':
            return core.upsertInfraCompute(args.compute ?? {})
          case 'upsert_storage':
            return core.upsertInfraStorage(args.storage ?? {})
          case 'upsert_task':
            return core.upsertInfraTask(args.task ?? {})
          case 'sandbox_status':
            return core.sandboxStatus()
          case 'sandbox_audit':
            return core.runSandboxAudit({ includeRedTeam: args.includeRedTeam !== false })
          case 'sandbox_generate_manifest':
            return core.generateSandboxManifest({
              taskId: args.taskId,
              target: args.target ?? 'github_actions',
              scheduleCron: args.scheduleCron,
              image: args.image,
              rotateSecret: Boolean(args.rotateSecret),
              egressAllowlist: args.egressAllowlist,
            })
          case 'sandbox_ingest_envelope':
            return core.ingestSandboxEnvelope({
              envelope: args.envelope,
              taskId: args.taskId,
              computeUnitId: args.computeUnitId,
              sourcePath: args.sourcePath,
              persistToMemory: args.persistToMemory !== false,
            })
          case 'sandbox_upgrade':
            return core.upgradeSandboxProfile({
              version: args.version,
              changelog: args.changelog,
            })
          case 'quarantine_list':
            return core.listSandboxQuarantine({
              status: args.status ?? null,
              taskId: args.taskId ?? null,
              limit: args.limit ?? 50,
            })
          case 'quarantine_resolve':
            return core.resolveSandboxQuarantine(args.quarantineId, {
              status: args.status ?? 'reviewed_dismissed',
              note: args.note ?? '',
            })
          case 'sync_status':
            return core.cloudSyncStatus()
          case 'sync_now':
            return core.runCloudSync({
              scopes: args.scopes ?? ['all'],
              dryRun: Boolean(args.dryRun),
              olderThanDays: args.olderThanDays !== undefined ? args.olderThanDays : 14,
              taskIds: args.taskIds ?? null,
            })
          default:
            throw workbenchError('INVALID_ACTION', '不支持的四层资源与沙箱工具动作')
        }
      },
    },
  ]

  const callbackDefinitions = [
    {
      name: 'dsh_assistant_todo_callback',
      description: '向「今日 Todo」正在推进的工作秒级回传实时进度、阶段、阻塞或完成状态（无需等每小时刷新；专属小助理会话与助理每日代办隔离会话均可调用）。支持按 todoId / callbackKey / externalRef / runId 路由（在助理每日代办会话内缺省自动路由到当前代办项）与 eventKey 幂等去重；传入 autoCreate=true 时可按外部引用自动建项；上报 status=done/completed 自动归入「今天已完成的工作」。',
      parameters: objectSchema({
        todoId: str,
        runId: str,
        callbackKey: str,
        externalRef: str,
        eventKey: str,
        autoCreate: { type: 'boolean' },
        title: str,
        status: { type: 'string', enum: ['in_progress', 'working', 'waiting', 'blocked', 'reviewable', 'failed', 'done', 'completed', 'cancelled'] },
        phase: str,
        progressPercent: { type: 'integer' },
        todoProgress: objectSchema({
          completed: { type: 'integer' },
          total: { type: 'integer' },
          current: str,
        }, ['completed', 'total']),
        summary: str,
        headline: str,
        hasNewFindings: { type: 'boolean' },
        reportMarkdown: str,
        items: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
        },
        newSeenKeys: ids,
        needsAttention: { type: 'boolean' },
        waitReason: str,
        workspacePath: str,
        matterId: str,
      }),
      run: (args, sessionId) => core.receiveDailyTodoCallback(args, {
        channel: 'tool',
        actor: core.isRoutineSession?.(sessionId) ? 'assistant_routine' : 'assistant_tool',
        sessionId,
      }),
    },
  ]

  const workerDefinitions = [
    {
      name: 'dsh_assistant_worker_report',
      description: '向小助理工作台回传当前受管工单的结构化状态报告（仅受管 Worker 会话可见）。本轮交付可验收（reviewable）、遇到需主人拍板/阻塞（waiting_human）、阶段进展（progress）或执行失败（failed）时调用。严守注意力预算：headline ≤ 80 字，结论先行，禁止粘贴长日志。',
      parameters: objectSchema({
        ticketId: str,
        kind: { type: 'string', enum: ['progress', 'waiting_human', 'reviewable', 'failed'] },
        headline: str,
        deliverables: {
          type: 'array',
          items: objectSchema({
            kind: { type: 'string', enum: ['file', 'commit', 'doc', 'test', 'command', 'other'] },
            ref: str,
            summary: str,
          }, ['kind', 'ref', 'summary']),
        },
        verification: objectSchema({
          status: { type: 'string', enum: ['passed', 'partial', 'skipped', 'failed'] },
          command: str,
          summary: str,
        }, ['status']),
        decisionNeeded: objectSchema({
          question: str,
          options: ids,
          recommended: str,
          blocking: { type: 'boolean' },
        }, ['question']),
        nextSuggestion: str,
      }, ['kind', 'headline']),
      run: (args, sessionId, callId) => core.submitWorkerReport(args, sessionId, callId),
    },
  ]

  const entries = []
  for (const def of definitions) {
    const { run, ...schema } = def
    entries.push({
      definition: {
        ...schema,
        output,
        timeoutMs: 30_000,
        isConcurrencySafe: () => ['dsh_assistant_read', 'dsh_assistant_resolve_ref', 'dsh_assistant_ticket_list'].includes(schema.name),
        async execute(args, exec) {
          const sessionId = exec.agent?.id
          if (!sessionId || core.isAnalysisSession?.(sessionId) || core.isRoutineSession?.(sessionId) || !core.sessionAllowed(sessionId)) {
            throw workbenchError('SESSION_SCOPE', '工具只能在专属小助理会话中执行', 403)
          }
          if (exec.signal?.aborted) throw workbenchError('ABORTED', '操作已取消', 409)
          const value = await run(args ?? {}, sessionId, exec.callId)
          return JSON.parse(JSON.stringify(value))
        },
      },
      when: (agent) => Boolean(agent?.id) && !core.isAnalysisSession?.(agent.id) && !core.isRoutineSession?.(agent.id) && core.sessionAllowed(agent.id),
    })
  }
  for (const def of callbackDefinitions) {
    const { run, ...schema } = def
    entries.push({
      definition: {
        ...schema,
        output,
        timeoutMs: 15_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const sessionId = exec.agent?.id
          const allowed = Boolean(sessionId && !core.isAnalysisSession?.(sessionId) && (core.sessionAllowed(sessionId) || core.isRoutineSession?.(sessionId)))
          if (!allowed) {
            throw workbenchError('SESSION_SCOPE', '此进度回调工具仅限专属小助理会话或助理每日代办会话执行', 403)
          }
          if (exec.signal?.aborted) throw workbenchError('ABORTED', '操作已取消', 409)
          const value = await run(args ?? {}, sessionId, exec.callId)
          return JSON.parse(JSON.stringify(value))
        },
      },
      when: (agent) => Boolean(agent?.id) && !core.isAnalysisSession?.(agent.id) && (core.sessionAllowed(agent.id) || Boolean(core.isRoutineSession?.(agent.id))),
    })
  }
  for (const def of workerDefinitions) {
    const { run, ...schema } = def
    entries.push({
      definition: {
        ...schema,
        output,
        timeoutMs: 15_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const sessionId = exec.agent?.id
          if (!sessionId || core.isAnalysisSession?.(sessionId) || core.isRoutineSession?.(sessionId) || !core.isManagedWorkerSession?.(sessionId)) {
            throw workbenchError('WORKER_SCOPE', '此回流工具仅限小助理派发的受管 Worker 会话调用', 403)
          }
          if (exec.signal?.aborted) throw workbenchError('ABORTED', '操作已取消', 409)
          const value = await run(args ?? {}, sessionId, exec.callId)
          return JSON.parse(JSON.stringify(value))
        },
      },
      when: (agent) => Boolean(agent?.id) && !core.isAnalysisSession?.(agent.id) && !core.isRoutineSession?.(agent.id) && Boolean(core.isManagedWorkerSession?.(agent.id)),
    })
  }

  // DSH 0.3.0 起 `tools.register(tool)` 移除第二参数 `{ when }`，改由 `tools.include({ get, getAll })`
  // 按传入的 Agent scope 动态决定可见工具集合；旧版 DSH 0.2.2 与精简测试桩无 `include`，退回 `register(def, { when })`。
  if (typeof registry.include === 'function') {
    const byName = new Map(entries.map((entry) => [entry.definition.name, entry]))
    const allDefinitions = entries.map((entry) => entry.definition)
    const scopedRegistry = {
      get(name, scope) {
        const entry = byName.get(name)
        if (!entry) return undefined
        if (scope === undefined) return entry.definition
        return entry.when(scope) ? entry.definition : undefined
      },
      getAll(scope) {
        if (scope === undefined) return [...allDefinitions]
        const visible = []
        for (const entry of entries) {
          if (entry.when(scope)) visible.push(entry.definition)
        }
        return visible
      },
    }
    const dispose = registry.include(scopedRegistry)
    return typeof dispose === 'function' ? dispose : () => {}
  }

  const disposers = []
  try {
    for (const entry of entries) {
      disposers.push(registry.register(entry.definition, { when: ({ agent }) => entry.when(agent) }))
    }
  } catch (error) {
    for (const d of disposers.reverse()) d()
    throw error
  }
  return () => { for (const d of disposers.reverse()) d() }
}
