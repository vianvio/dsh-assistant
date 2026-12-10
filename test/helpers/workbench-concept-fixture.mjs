/**
 * 草图（docs/workbench-concept.html 已批准版本）与真实快照的桥接 fixture。
 *
 * 只服务测试/截图：不读写用户数据库、不启用来源、不投递请求。
 *
 * 映射约定（7 张卡）：
 *   · 今日焦点 3 张 = Item（type=task；status/planDate/dueDate 保持草图语义）
 *   · 最新变化 2 张 = Notice（核心的“关注事项有新进展”通知；itemId 指向对应焦点，
 *     evidenceIds 指向变化来源）
 *   · 待确认 2 张 = Item（type=question；status=uncertain；summary 承载草图的 verdict）
 *
 * 草图里有、但合同 Item/Notice 里没有直接字段的：
 *   · 卡片段落（focus/change/judgment）—— 生产要从 type + Notice 语义推导；
 *   · 变化卡的 updated 时间 —— Notice.createdAt；
 *   · 判断卡的 tag/options/resolved —— Item 没有对应字段（options 尤其缺失）；
 *   · 覆盖栏“更新至/下次简报/转写进度” —— 分别取来源 updatedAt、settings.briefTimes、
 *     Source.status=transcribing + metadata.progress；
 *   · “为什么关注/助理归纳” —— Item.summary 只有一个文本位，焦点卡把草图 why 放进 summary。
 */

import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

import { createFixtureServer } from '../workbench-fixture-server.mjs'
import { launchBrowser } from '../workbench-browser.mjs'

const TZ = 'Asia/Shanghai'

/** 草图里的 7 张卡与真实对象的对应关系（测试断言/调试用）。 */
export const CONCEPT_CARD_MAP = Object.freeze([
  { section: 'focus', conceptId: 'guide-copy', itemId: 'concept-focus-guide', evidenceIds: ['ev-guide-rec', 'ev-guide-session'] },
  { section: 'focus', conceptId: 'interface-feedback', itemId: 'concept-focus-interface', evidenceIds: ['ev-interface-rec', 'ev-interface-session'] },
  { section: 'focus', conceptId: 'review-materials', itemId: 'concept-focus-review', evidenceIds: ['ev-review-rec', 'ev-review-session'] },
  { section: 'change', conceptId: 'change-interface', noticeId: 'notice-change-interface', itemId: 'concept-focus-interface', evidenceIds: ['ev-change-interface-rec', 'ev-change-interface-session'] },
  { section: 'change', conceptId: 'change-scope', noticeId: 'notice-change-scope', itemId: 'concept-focus-review', evidenceIds: ['ev-change-scope-session', 'ev-review-rec'] },
  { section: 'judgment', conceptId: 'judge-review-owner', itemId: 'concept-judge-review', evidenceIds: ['ev-review-rec', 'ev-review-session'] },
  { section: 'judgment', conceptId: 'judge-guide-scope', itemId: 'concept-judge-guide', evidenceIds: ['ev-guide-rec', 'ev-guide-scope-session'] },
])

/** 需要视图/契约注意的字段差异。 */
export const CONCEPT_FIELD_GAPS = Object.freeze([
  'Item 没有 section/kind：焦点、变化、判断的分组必须由视图按 type=question / Notice 推导，或另加约定字段。',
  '变化卡没有独立 Item 字段：用 Notice{itemId,title,message,createdAt,evidenceIds,read} 表达，updated 时间取 Notice.createdAt。',
  '判断卡缺少 tag/options/resolved：Item 只有 type/status/summary；草图里的三个按钮没有合同落点。',
  '焦点卡“为什么关注”与“助理归纳”在草图是两个段落，Item 只有 summary 一个字段：本 fixture 用 summary 承载 why。',
  '覆盖栏“更新至”没有直接字段：本 fixture 取来源 updatedAt 最大值；下次简报取 settings.briefTimes；转写进度用 Source.status=transcribing + metadata.progress=63。',
  '来源标题/时间/seq/片段来自 Evidence.locator 与 Source；草图“示例录音 A/DSH 会话 A”映射为“录音 A/DSH 会话 A”。',
  '绑定入口/主对话状态取 snapshot.binding 与 connectionStatus.session；fixture 保持未绑定，不写真实库。',
])

/** 可反复 reset 的概念 fixture。 */
export function conceptFixture() {
  const items = [
    {
      id: 'concept-focus-guide',
      type: 'task',
      title: '确认新版引导页文案',
      summary: '文案不定，设计和前端无法进入走查；今晚不锁定，明天的改版节奏会整体顺延。',
      project: '青禾',
      status: 'in_progress',
      planDate: '2026-11-09',
      dueDate: '2026-11-09T11:30:00.000Z',
      owner: '我',
      priority: 'high',
      evidenceIds: ['ev-guide-rec', 'ev-guide-session'],
      version: 1,
      updatedAt: '2026-11-09T09:42:00.000Z',
      userOverrides: {},
    },
    {
      id: 'concept-focus-interface',
      type: 'task',
      title: '跟进接口验收反馈',
      summary: '反馈决定下一批合入范围；超过明天中午，周四的联调窗口会被压缩。',
      project: '溪桥',
      status: 'waiting',
      planDate: '2026-11-10',
      dueDate: '2026-11-10T04:00:00.000Z',
      owner: '我',
      priority: 'normal',
      evidenceIds: ['ev-interface-rec', 'ev-interface-session'],
      version: 1,
      updatedAt: '2026-11-09T10:12:00.000Z',
      userOverrides: {},
    },
    {
      id: 'concept-focus-review',
      type: 'task',
      title: '准备周五评审材料',
      summary: '如果由你准备，周三前就要收齐数据；现在不确认归属，周五只能临时拼。',
      project: '溪桥',
      status: 'uncertain',
      planDate: '2026-11-09',
      dueDate: '2026-11-13T02:00:00.000Z',
      owner: null,
      priority: 'normal',
      evidenceIds: ['ev-review-rec', 'ev-review-session'],
      version: 1,
      updatedAt: '2026-11-09T09:42:00.000Z',
      userOverrides: {},
    },
    {
      id: 'concept-judge-review',
      type: 'question',
      title: '周五评审材料到底由谁准备？',
      summary: '原文只说了“可能要过材料”，没有明确交办；更像是需要你先确认。',
      project: '溪桥',
      status: 'uncertain',
      planDate: null,
      dueDate: '2026-11-13T02:00:00.000Z',
      owner: null,
      priority: 'normal',
      evidenceIds: ['ev-review-rec', 'ev-review-session'],
      version: 1,
      updatedAt: '2026-11-09T09:42:00.000Z',
      userOverrides: {},
    },
    {
      id: 'concept-judge-guide',
      type: 'question',
      title: '“文案定稿”是否包含空状态文案？',
      summary: '原文只要求“引导页第三版文案”，没有列出空状态；很可能只指主流程三步。',
      project: '青禾',
      status: 'uncertain',
      planDate: null,
      dueDate: null,
      owner: null,
      priority: 'normal',
      evidenceIds: ['ev-guide-rec', 'ev-guide-scope-session'],
      version: 1,
      updatedAt: '2026-11-09T09:42:00.000Z',
      userOverrides: {},
    },
  ]

  const evidence = [
    {
      id: 'ev-guide-rec', sourceId: 'src-recording-a', version: 1,
      title: '录音 A · 00:42:10', role: 'user',
      text: '引导页第三版文案今天要定，你确认后我这边再改稿。',
      occurredAt: '2026-11-09T09:42:00.000Z',
      locator: { startMs: 2530000, endMs: 2536000 },
    },
    {
      id: 'ev-guide-session', sourceId: 'src-session-a', version: 1,
      title: 'DSH 会话 A · seq 128', role: 'assistant',
      text: '待办：确认新版引导页文案；负责人：我；截止：今天 19:30。',
      occurredAt: '2026-11-09T07:20:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 128, toSeq: 128 },
    },
    {
      id: 'ev-guide-scope-session', sourceId: 'src-session-a', version: 1,
      title: 'DSH 会话 A · seq 176', role: 'assistant',
      text: '空状态沿用现有插画风格，不另起一套。',
      occurredAt: '2026-11-09T07:20:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 176, toSeq: 176 },
    },
    {
      id: 'ev-interface-rec', sourceId: 'src-recording-a', version: 1,
      title: '录音 A · 00:51:08', role: 'user',
      text: '接口验收意见已经发过去了，现在等对方回。',
      occurredAt: '2026-11-09T09:42:00.000Z',
      locator: { startMs: 3068000, endMs: 3074000 },
    },
    {
      id: 'ev-interface-session', sourceId: 'src-session-a', version: 1,
      title: 'DSH 会话 A · seq 214', role: 'assistant',
      text: '跟进项：接口验收反馈；当前在等接口组，负责人：我；截止：明天 12:00。',
      occurredAt: '2026-11-09T07:20:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 214, toSeq: 214 },
    },
    {
      id: 'ev-review-rec', sourceId: 'src-recording-a', version: 1,
      title: '录音 A · 00:58:33', role: 'user',
      text: '周五评审可能要过一版材料，具体谁准备还没说。',
      occurredAt: '2026-11-09T09:42:00.000Z',
      locator: { startMs: 3513000, endMs: 3519000 },
    },
    {
      id: 'ev-review-session', sourceId: 'src-session-a', version: 1,
      title: 'DSH 会话 A · seq 302', role: 'assistant',
      text: '未找到明确负责人，建议确认是否由我承担。',
      occurredAt: '2026-11-09T07:20:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 302, toSeq: 302 },
    },
    {
      id: 'ev-change-interface-rec', sourceId: 'src-recording-b', version: 1,
      title: '录音 B · 18:12 片段', role: 'user',
      text: '接口组回了部分意见，完整结论还没给。',
      occurredAt: '2026-11-09T10:12:00.000Z',
      locator: { startMs: 0, endMs: 5000 },
    },
    {
      id: 'ev-change-interface-session', sourceId: 'src-session-a', version: 2,
      title: 'DSH 会话 A · seq 326', role: 'assistant',
      text: '接口组回了部分验收意见，但还没有完整结论。',
      occurredAt: '2026-11-09T10:12:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 326, toSeq: 326 },
    },
    {
      id: 'ev-change-scope-session', sourceId: 'src-session-a', version: 2,
      title: 'DSH 会话 A · seq 329', role: 'assistant',
      text: '周五评审只过关键路径，不展开全部边界。',
      occurredAt: '2026-11-09T10:20:00.000Z',
      locator: { sessionId: 'sess-qinghe', fromSeq: 329, toSeq: 329 },
    },
  ]

  const sources = [
    {
      id: 'src-session-a', kind: 'session', title: 'DSH 会话 A', version: 2,
      discoveredAt: '2026-11-09T07:00:00.000Z',
      occurredAt: '2026-11-09T07:20:00.000Z',
      updatedAt: '2026-11-09T10:20:00.000Z',
      status: 'analyzed',
      metadata: { workspace: '/Users/example/project' },
      ingestedSeq: 329,
      analyzedSeq: 329,
    },
    {
      id: 'src-recording-a', kind: 'recording', title: '录音 A', version: 1,
      discoveredAt: '2026-11-09T09:42:00.000Z',
      occurredAt: '2026-11-09T09:42:00.000Z',
      updatedAt: '2026-11-09T09:50:00.000Z',
      status: 'ready',
      metadata: { durationMs: 3600000 },
      ingestedSeq: 1,
      analyzedSeq: 1,
    },
    {
      id: 'src-recording-b', kind: 'recording', title: '录音 B', version: 1,
      discoveredAt: '2026-11-09T10:12:00.000Z',
      occurredAt: '2026-11-09T10:12:00.000Z',
      updatedAt: '2026-11-09T10:30:00.000Z',
      status: 'transcribing',
      metadata: { durationMs: 1320000, progress: 63 },
      ingestedSeq: 0,
      analyzedSeq: 0,
    },
  ]

  const notices = [
    {
      id: 'notice-change-interface',
      itemId: 'concept-focus-interface',
      title: '接口验收出现部分反馈',
      message: '录音 B 的转写片段里出现接口组回复；DSH 会话 A 也记录了同一段回复。接口验收可能已经收到部分反馈，但完整结论还没给。',
      evidenceIds: ['ev-change-interface-rec', 'ev-change-interface-session'],
      createdAt: '2026-11-09T10:12:00.000Z',
      read: false,
      rule: '接口组回复出现',
    },
    {
      id: 'notice-change-scope',
      itemId: 'concept-focus-review',
      title: '周五评审范围收窄为关键路径',
      message: 'DSH 会话 A 新增一句“只过关键路径”，评审材料范围可能变小。周五评审可能只过关键路径，材料范围会比原计划小。',
      evidenceIds: ['ev-change-scope-session', 'ev-review-rec'],
      createdAt: '2026-11-09T10:20:00.000Z',
      read: false,
      rule: '评审范围变化',
    },
  ]

  return {
    revision: 7,
    activityRevision: 7,
    bindingRevision: 0,
    binding: null,
    settings: {
      sessionEnabled: true,
      workspacePaths: ['/Users/example/project'],
      recordingEnabled: true,
      dwsProfile: 'fixture',
      recordingScope: 'mine',
      pollMinutes: 30,
      dayStart: '08:00',
      dayEnd: '23:00',
      briefTimes: ['08:30', '12:30', '18:30', '22:30'],
      timezone: TZ,
      historyDays: 7,
      provider: 'fixture-provider',
      model: 'fixture-model',
      dailyTokenBudget: 0,
      archiveAudio: true,
      notifications: true,
    },
    items,
    evidence,
    sources,
    briefs: [],
    requests: [],
    notices,
    references: { references: [], draft: '' },
    capabilities: { storage: 'sqlite', sessions: true, tools: true, analysis: true },
    connectionStatus: {
      session: { available: false, running: false, pendingInput: [] },
      ingestion: {
        started: true,
        running: false,
        sources: {
          sessions: { enabled: true, scannedAt: Date.parse('2026-11-09T10:20:00.000Z'), discovered: 1, scoped: 1, processed: 1, reason: 'ok', lastError: null },
          recordings: { enabled: true, scannedAt: Date.parse('2026-11-09T10:12:00.000Z'), discovered: 2, processed: 1, archived: 1, unavailable: 0, reason: 'running', lastError: null },
        },
        analysis: { configured: true, waiting: 0, needsConfiguration: 0 },
        briefs: { nextSlot: '22:30' },
      },
    },
    sessions: [
      { id: 'sess-qinghe', title: '青禾项目协作', cwd: '/Users/example/project', workspaceId: 'ws-qinghe' },
      { id: 'sess-work', title: '我的工作助理', cwd: '/Users/example/project', workspaceId: 'ws-work' },
    ],
    modelsResponse: { providers: ['fixture-provider'], modelCatalog: { 'fixture-provider': ['fixture-model'] } },
  }
}

/** snapshot 缺少 item 引用 evidence、但可通过 GET /evidence/:id 读取的测试场景。 */
export function conceptRawEvidenceFixture() {
  const fixture = conceptFixture()
  return { ...fixture, evidence: [], rawEvidence: fixture.evidence }
}

/** 固定到草图覆盖时间：2026-11-09 18:30 Asia/Shanghai。 */
export function fixedConceptNowExpression() {
  return `(() => {
    const fixed = ${Date.parse('2026-11-09T10:30:00.000Z')};
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
      static now() { return fixed; }
      static parse(value) { return RealDate.parse(value); }
      static UTC(...args) { return RealDate.UTC(...args); }
    }
    window.Date = FixedDate;
    return fixed;
  })()`
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function waitFor(evaluate, expression, timeout = 6000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await evaluate(expression)) return true
    await sleep(60)
  }
  throw new Error(`等待超时：${expression}`)
}

/**
 * 可重复截图：
 *   node test/helpers/workbench-concept-fixture.mjs
 * 会以概念 fixture 重置 fixture HTTP，分别在 1440/1024/720/360 容器宽度截图。
 * 输出同时打印到 stdout。
 */
export async function captureConceptScreenshots({ widths = [1440, 1024, 720, 360], outDir = '/tmp/dsh-concept', height = 900 } = {}) {
  mkdirSync(outDir, { recursive: true })
  const server = await createFixtureServer()
  const browser = await launchBrowser({ width: 1500, height: 1000 })
  const shots = []
  try {
    for (const width of widths) {
      server.reset(conceptFixture())
      await browser.setDarkMode(true)
      await browser.setViewport(1500, 1000)
      await browser.navigate(server.url)
      await browser.evaluate(fixedConceptNowExpression())
      await browser.evaluate(`(() => {
        const host = document.getElementById('host');
        host.style.width = ${JSON.stringify(`${width}px`)};
        host.style.height = ${JSON.stringify(`${height}px`)};
        return true;
      })()`)
      await browser.evaluate("window.__mount({ openSession: () => {} })")
      await waitFor(browser.evaluate, "(() => { const root = document.querySelector('.wb-host')?.shadowRoot; if (!root) return false; const text = root.textContent || ''; return text.includes('确认新版引导页文案') || text.includes('更新至') || text.includes('已连接宿主') })()")
      await sleep(400)
      const dark = await browser.command('Page.captureScreenshot', { format: 'png', fromSurface: true })
      const darkJpeg = await browser.command('Page.captureScreenshot', { format: 'jpeg', quality: 55, fromSurface: true, clip: {x:0,y:0,width,height,scale:1} })
      await writeFile(outDir + '/concept-' + width + '-dark.jpg', Buffer.from(darkJpeg.data, 'base64'))
      const darkPath = `${outDir}/concept-${width}-dark.png`
      await writeFile(darkPath, Buffer.from(dark.data, 'base64'))
      shots.push(darkPath)
      if (width === 1440) {
        await browser.setDarkMode(false)
        await sleep(250)
        const light = await browser.command('Page.captureScreenshot', { format: 'png', fromSurface: true })
        const lightJpeg = await browser.command('Page.captureScreenshot', { format: 'jpeg', quality: 55, fromSurface: true, clip: {x:0,y:0,width,height,scale:1} })
        await writeFile(outDir + '/concept-' + width + '-light.jpg', Buffer.from(lightJpeg.data, 'base64'))
        const lightPath = `${outDir}/concept-${width}-light.png`
        await writeFile(lightPath, Buffer.from(light.data, 'base64'))
        shots.push(lightPath)
      }
    }
    return shots
  } finally {
    browser.close()
    await server.close()
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : ''
if (entry && entry === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await captureConceptScreenshots(), null, 2))
}
