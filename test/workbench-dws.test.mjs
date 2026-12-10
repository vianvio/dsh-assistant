/**
 * workbench-dws 测试 —— 只验**代码能承诺的东西**，不联网、不碰用户录音：
 * 命令白名单、参数数组、失败信封、退避重试、分页完整性、媒体校验与脱敏。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  classifyDwsFailure,
  createDwsClient,
  defaultExec,
  DwsError,
  looksLikeErrorBody,
  normalizeMinutesRow,
  normalizeTranscriptSegment,
  parseJsonLoose,
  pickExtension,
  redactSecrets,
  sniffMedia,
} from '../src/workbench-dws.js'
import { createDwsAudioProvider, resolveLocalDayRange } from '../src/workbench-audio-dws.js'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createCapture } from '../src/workbench-capture.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'

function ok(payload) {
  return { code: 0, stdout: JSON.stringify(payload), stderr: '' }
}

function failure(message, { exit = 0, type = 'internal' } = {}) {
  return {
    code: exit,
    stdout: JSON.stringify({ ok: false, outcome: 'failure', error: { type, exit_code: 5, message } }),
    stderr: '',
  }
}

function fakeExec(handler) {
  const calls = []
  const exec = async (binary, args, options) => {
    calls.push({ binary, args: [...args], options })
    return handler(args, calls.length)
  }
  exec.calls = calls
  exec.find = (needle) => calls.filter((call) => call.args.includes(needle))
  return exec
}

function clientWith(exec, options = {}) {
  const sleeps = []
  return {
    sleeps,
    client: createDwsClient({
      exec,
      logger: { warn() {}, debug() {}, info() {} },
      sleep: async (ms) => { sleeps.push(ms) },
      random: () => 0,
      ...options,
    }),
  }
}

test('命令只用参数数组 + 白名单，注入值与写命令直接拒绝', async () => {
  const exec = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
  const { client } = clientWith(exec)

  const result = await client.listMinutes({ pageAll: true, pageLimit: 5 })
  assert.equal(result.complete, true)
  assert.equal(exec.calls.length, 1)
  const [call] = exec.calls
  assert.equal(call.binary, 'dws')
  assert.ok(Array.isArray(call.args), '必须是参数数组，不能是 shell 字符串')
  assert.deepEqual(call.args.slice(0, 3), ['minutes', '+list-all', '--page-all'])
  assert.ok(call.args.includes('--format') && call.args.includes('json'))
  assert.equal(call.options.timeoutMs > 0, true)

  // 写命令没有入口
  await assert.rejects(
    () => client.run({ path: 'minutes update', flags: [['id', 'u1']] }),
    (error) => error instanceof DwsError && error.code === 'dws_command_rejected',
  )
  assert.equal(exec.calls.length, 1, '被拒绝的命令不应该起进程')

  // 值不能以 -- 开头（防旗标注入）
  await assert.rejects(
    () => client.listMinutes({ query: '--dry-run' }),
    (error) => error.code === 'dws_command_rejected',
  )
})

test('scope 真的生效：mine/shared 走 +search（+list-all 不支持 scope）', async () => {
  const exec = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
  const { client } = clientWith(exec)
  await client.listMinutes({ scope: 'mine', since: '2026-11-01T00:00:00Z' })
  const { args } = exec.calls[0]
  assert.deepEqual(args.slice(0, 4), ['minutes', '+search', '--scope', 'mine'])
  assert.ok(args.includes('--start'))
  assert.ok(args.includes('--page-all'))

  await client.listMinutes({ scope: 'all' })
  assert.deepEqual(exec.calls[1].args.slice(0, 3), ['minutes', '+list-all', '--page-all'])
})

test('目录命令按 scope 分列：mine/shared 不越范围去读 all', async () => {
  const exec = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
  const { client } = clientWith(exec)
  await client.listMinutes({ scope: 'mine' })
  await client.listMinutes({ scope: 'shared' })
  await client.listMinutes({ scope: 'all' })
  assert.deepEqual(exec.calls[0].args.slice(0, 2), ['minutes', '+list-mine'])
  assert.deepEqual(exec.calls[1].args.slice(0, 2), ['minutes', '+list-shared'])
  assert.deepEqual(exec.calls[2].args.slice(0, 2), ['minutes', '+list-all'])

  await client.listMinutes({ scope: 'shared', since: '2026-11-01T00:00:00Z' })
  assert.deepEqual(exec.calls[3].args.slice(0, 4), ['minutes', '+search', '--scope', 'shared'])
})

test('profile 作为全局旗标传给 CLI，且空值与字面 default 不传 --profile（沿用 dws 当前激活默认账号）', async () => {
  const exec = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
  const { client } = clientWith(exec, { profile: 'corp:user' })
  await client.listMinutes({})
  const { args } = exec.calls[0]
  const index = args.indexOf('--profile')
  assert.ok(index >= 0)
  assert.equal(args[index + 1], 'corp:user')

  const execCustom = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
  await clientWith(execCustom, { profile: '10亿小分队' }).client.listMinutes({})
  const idxCustom = execCustom.calls[0].args.indexOf('--profile')
  assert.ok(idxCustom >= 0, '自定义 profile 名必须传 --profile')
  assert.equal(execCustom.calls[0].args[idxCustom + 1], '10亿小分队')

  for (const placeholder of ['', '   ', 'default', 'DEFAULT', ' Default ']) {
    const execDef = fakeExec(() => ok({ data: { minutes: [], complete: true } }))
    await clientWith(execDef, { profile: placeholder }).client.listMinutes({})
    assert.equal(execDef.calls[0].args.includes('--profile'), false, `profile="${placeholder}" 不得传递 --profile`)
  }
})

test('失败信封即使 exit 0 也算失败；授权类错误不重试', async () => {
  const exec = fakeExec(() => failure('authenticated: false'))
  const { client, sleeps } = clientWith(exec)
  await assert.rejects(
    () => client.listMinutes({}),
    (error) => error instanceof DwsError && error.code === 'dws_not_authenticated',
  )
  assert.equal(exec.calls.length, 1, '未授权不重试')
  assert.deepEqual(sleeps, [])

  const forbidden = fakeExec(() => ok({ ok: false, outcome: 'failure', error: { message: '您暂无 CLI 数据访问权限' } }))
  const client2 = clientWith(forbidden).client
  await assert.rejects(
    () => client2.listMinutes({}),
    (error) => error.code === 'dws_forbidden',
  )
})

test('429 按退避重试一次后成功', async () => {
  const exec = fakeExec((args, attempt) => {
    if (attempt === 1) return failure('HTTP 429 rate limit')
    return ok({ data: { minutes: [{ taskUuid: 'u1', title: '周会' }], complete: true } })
  })
  const { client, sleeps } = clientWith(exec, { retry: { attempts: 3, baseDelayMs: 100, maxDelayMs: 1000 } })
  const result = await client.listMinutes({})
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].taskUuid, 'u1')
  assert.equal(exec.calls.length, 2)
  assert.equal(sleeps.length, 1)
  assert.ok(sleeps[0] >= 100)
})

test('逐字稿：shortcut 分页用 --cursor 续页，跨页去重并给出 complete', async () => {
  const exec = fakeExec((args) => {
    assert.ok(args.includes('+transcript'), '逐字稿只走 help 已确认的 +transcript')
    const cursor = args.includes('--cursor') ? args[args.indexOf('--cursor') + 1] : undefined
    if (!cursor) {
      return ok({ data: { segments: [{ speaker: '甲', text: '第一段', startMs: 0 }], complete: false, pages: 2 }, meta: { pagination: { next_token: 't1' } } })
    }
    return ok({ data: { segments: [{ speaker: '甲', text: '第一段' }, { speaker: '乙', text: '第二段', startMs: 5000 }], complete: true, pages: 1 } })
  })
  const { client } = clientWith(exec)
  const result = await client.readTranscript('task-1')
  assert.equal(result.complete, true)
  assert.deepEqual(result.segments.map((segment) => segment.text), ['第一段', '第二段'])
  assert.equal(result.pages, 3)
  assert.equal(exec.calls.length, 2)
  assert.equal(exec.calls[0].args.includes('--cursor'), false)
  assert.equal(exec.calls[1].args[exec.calls[1].args.indexOf('--cursor') + 1], 't1')
})

test('逐字稿分页达到上限时显式 incomplete，不谎称全文', async () => {
  let page = 0
  const exec = fakeExec(() => {
    page += 1
    return ok({
      data: { segments: [{ text: `第${page}段` }], complete: false, pages: 1 },
      meta: { pagination: { next_token: `c${page}` } },
    })
  })
  const { client } = clientWith(exec)
  const result = await client.readTranscript('task-2', { maxPages: 2 })
  assert.equal(result.complete, false)
  assert.equal(result.partial, true)
  assert.ok(result.nextToken)
  assert.equal(result.pages, 2)
  assert.equal(exec.calls.length, 2)
})

test('真机结构：paragraphList（paragraph/startTime/endTime/speakerDisplay/sentenceList）能解析', async () => {
  // 结构按 2026-11 真机 `+transcript --single-page` 实测（文案是假的，不涉及任何真实内容）
  const exec = fakeExec(() => ok({
    ok: true,
    outcome: 'success',
    data: {
      complete: false,
      pages: 1,
      paragraphCount: 2,
      duplicateCount: 0,
      taskUuid: 'task-real',
      direction: 0,
      paragraphList: [
        {
          paragraph: '第一段文本',
          startTime: 0,
          endTime: 4200,
          nickName: '甲',
          speakerDisplay: { nickName: '甲' },
          sentenceList: [{ sentence: '第一段文本', startTime: 0, endTime: 4200, wordList: [] }],
        },
        {
          // 没有 paragraph 字段时用 sentenceList 拼
          startTime: 4200,
          endTime: 9000,
          speakerDisplay: { nickName: '乙' },
          sentenceList: [{ sentence: '第二段文本', startTime: 4200, endTime: 9000 }],
        },
      ],
    },
    meta: { pagination: { next_token: 'p2', pages: 1, endpoint_exhausted: false, items: 2 } },
  }))
  const { client } = clientWith(exec)
  const result = await client.readTranscript('task-real', { maxPages: 1 })
  assert.equal(result.complete, false)
  assert.equal(result.partial, true)
  assert.equal(result.nextToken, 'p2')
  assert.equal(result.pages, 1)
  assert.equal(result.paragraphCount, 2)
  assert.deepEqual(result.segments.map((segment) => segment.text), ['第一段文本', '第二段文本'])
  assert.deepEqual(result.segments.map((segment) => segment.speaker), ['甲', '乙'])
  assert.deepEqual(result.segments.map((segment) => segment.startMs), [0, 4200])
  assert.deepEqual(result.segments.map((segment) => segment.endMs), [4200, 9000])
  assert.equal(exec.calls[0].args.includes('+transcript'), true)

  // 归一函数本身：句子兜底 + speakerDisplay 兜底
  const normalized = normalizeTranscriptSegment(
    { startTime: 10, endTime: 20, speakerDisplay: { nickName: '丙' }, sentenceList: [{ sentence: '句子一' }, { sentence: '句子二' }] },
    0,
  )
  assert.equal(normalized.text, '句子一 句子二')
  assert.equal(normalized.speaker, '丙')
  assert.equal(normalizeTranscriptSegment({}, 0), null)
})

test('老版本 CLI 没有 +transcript：显式 dws_unsupported，不猜原子命令外壳', async () => {
  const exec = fakeExec(() => failure('unknown command "transcript"'))
  const { client } = clientWith(exec)
  await assert.rejects(
    () => client.readTranscript('task-old'),
    (error) => error instanceof DwsError && error.code === 'dws_unsupported',
  )
  assert.equal(exec.calls.length, 1)
})

test('逐字稿分页 token 原地打转：报错而不是死循环', async () => {
  const exec = fakeExec(() => ok({ data: { segments: [], complete: false }, meta: { pagination: { next_token: 'same' } } }))
  const { client } = clientWith(exec)
  await assert.rejects(
    () => client.readTranscript('task-loop'),
    (error) => error.code === 'dws_invalid_output',
  )
})

test('授权自检走 --readonly（不刷新 token、不访问认证服务、不登录）', async () => {
  const exec = fakeExec(() => ({ code: 0, stdout: 'authenticated: true\nprofile: corp:me', stderr: '' }))
  const { client } = clientWith(exec)
  const status = await client.authStatus()
  assert.equal(status.authenticated, true)
  assert.ok(exec.calls[0].args.includes('--readonly'))
  assert.deepEqual(exec.calls[0].args.slice(0, 2), ['auth', 'status'])
})

test('无媒体地址是终态，不抛错；归档返回 unavailable', async () => {
  const exec = fakeExec(() => ok({ data: { audioUrl: '', filtered: false } }))
  const { client } = clientWith(exec)
  const media = await client.getAudio('task-3')
  assert.equal(media.available, false)
  assert.equal(media.reason, 'no_media_address')
  const archive = await client.archiveRecording({ taskUuid: 'task-3', dir: '/tmp/never-used' })
  assert.equal(archive.status, 'unavailable')
})

test('媒体：XML 错误体拒收，Ogg/MP3 按魔数命名并原子落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-dws-'))
  try {
    const xmlBody = Buffer.from('<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>')
    const xmlFetch = async () => response(xmlBody, 'application/xml')
    const { client: xmlClient } = clientWith(fakeExec(() => ok({})), { fetchImpl: xmlFetch })
    await assert.rejects(
      () => xmlClient.downloadMedia({ url: 'https://oss.example.com/a.mp3?Expires=1&Signature=x', dir, base: 'bad' }),
      (error) => error instanceof DwsError && error.code === 'dws_invalid_media',
    )
    assert.deepEqual(await readdir(dir), [], '错误体不能落盘')

    const oggBody = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(2048, 1)])
    const { client: oggClient } = clientWith(fakeExec(() => ok({})), { fetchImpl: async () => response(oggBody, 'application/ogg') })
    const ogg = await oggClient.downloadMedia({ url: 'https://x.trans.dingtalk.com/symLink/YWJj', dir, base: 'rec-ogg' })
    assert.equal(ogg.ext, '.ogg')
    assert.equal(ogg.mediaType, 'audio/ogg')
    assert.equal(ogg.verified, true)
    assert.ok(ogg.sha256.length === 64)
    assert.deepEqual(await readdir(dir), ['rec-ogg.ogg'], '不应残留 .part')

    const mp3Body = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(2048, 2)])
    const { client: mp3Client } = clientWith(fakeExec(() => ok({})), { fetchImpl: async () => response(mp3Body, 'audio/mpeg') })
    const mp3 = await mp3Client.downloadMedia({ url: 'https://oss.example.com/x.mp3', dir, base: 'rec-mp3' })
    assert.equal(mp3.ext, '.mp3')
    assert.equal(mp3.bytes, mp3Body.length)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('脱敏：签名查询串与整条 URL 都不进日志', () => {
  const url = 'https://oss.example.com/tingwu/x.mp3?Expires=123&OSSAccessKeyId=AK&Signature=secret'
  const redacted = redactSecrets(`下载失败 ${url}`)
  assert.ok(!redacted.includes('Signature=secret'))
  assert.ok(!redacted.includes('Expires=123'))
  assert.ok(redacted.includes('https://oss.example.com/tingwu/x.mp3?<redacted>'))
  assert.ok(classifyDwsFailure('network ECONNRESET') === 'dws_network')
  assert.ok(classifyDwsFailure('组织尚未开启CLI数据访问权限') === 'dws_forbidden')
})

test('解析辅助：宽松 JSON、行归一、魔数与扩展名回退', () => {
  assert.deepEqual(parseJsonLoose('log line\n{"a":1}\ntail'), { a: 1 })
  const row = normalizeMinutesRow({ task_uuid: 'u9', title: 't', startTimeISO: '2026-11-10T08:00:00+08:00', durationMicros: 7_434_000_000 })
  assert.equal(row.taskUuid, 'u9')
  assert.equal(row.durationMs, 7_434_000)
  assert.equal(normalizeMinutesRow({ title: 'no id' }), null)

  assert.equal(sniffMedia(Buffer.from('OggSxxxx')).ext, '.ogg')
  assert.equal(sniffMedia(Buffer.from('not-media')), null)
  assert.equal(looksLikeErrorBody(Buffer.from('<Error>'), 'audio/mpeg'), true)
  assert.equal(pickExtension('https://x/a.mp3', 'application/ogg', { ext: '.ogg' }), '.mp3')
  assert.equal(pickExtension('https://x/symLink/abc', 'application/ogg', { ext: '.ogg' }), '.ogg')
  assert.equal(pickExtension('https://x/symLink/abc', '', null), '.bin')
})

test('dws 未安装给 dws_missing；超时给 dws_timeout', async () => {
  const missing = fakeExec(() => ({ code: 127, stdout: '', stderr: '' }))
  await assert.rejects(
    () => clientWith(missing).client.listMinutes({}),
    (error) => error.code === 'dws_missing',
  )
  const timeout = fakeExec(() => ({ code: 124, stdout: '', stderr: '' }))
  const { client, sleeps } = clientWith(timeout, { retry: { attempts: 2, baseDelayMs: 10 } })
  await assert.rejects(
    () => client.listMinutes({}),
    (error) => error.code === 'dws_timeout',
  )
  assert.equal(timeout.calls.length, 2)
  assert.equal(sleeps.length, 1)
})

function response(body, contentType) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    async arrayBuffer() {
      return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
    },
  }
}

test('回归：defaultExec / downloadMedia / runSync 传入 signal: null 不得在 Node 22/26 抛出 AbortSignal TypeError', async () => {
  // 1. 真实子进程验证 defaultExec({ signal: null }) 不抛 TypeError
  const execRes = await defaultExec(process.execPath, ['-e', 'process.stdout.write("ok-signal-null")'], {
    signal: null,
    timeoutMs: 5000,
  })
  assert.equal(execRes.code, 0)
  assert.equal(execRes.stdout, 'ok-signal-null')

  // 2. 验证 createDwsClient.run / downloadMedia 透传 signal: null 时剥离 null
  const seenFetchOpts = []
  const exec = fakeExec(() => ok({ data: { minutes: [{ taskUuid: 'u-sig-1', title: '信号回归会', startTimeISO: '2026-11-19T06:00:00Z' }], complete: true } }))
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dws-sig-'))
  try {
    const { client } = clientWith(exec, {
      fetchImpl: async (_url, opts) => {
        seenFetchOpts.push(opts)
        return response(Buffer.from('OggS\x00\x02OpusHead'), 'audio/ogg')
      },
    })
    const listed = await client.listMinutes({ since: '2026-11-01T00:00:00Z', signal: null })
    assert.equal(listed.rows.length, 1)
    assert.equal('signal' in exec.calls[0].options, false, 'signal: null 不得透传给 exec')

    const dl = await client.downloadMedia({ url: 'https://oss.example.com/a.ogg', dir, base: 'sig', signal: null })
    assert.equal(dl.verified, true)
    assert.equal('signal' in seenFetchOpts[0], false, 'signal: null 不得透传给 fetchImpl')

    // 3. 验证 DWS Provider runSync({ signal: null }) 与真实 defaultExec 配合绝不 degraded
    const store = createMemoryStore({ filePath: ':memory:', logger: { info() {}, warn() {}, error() {} } })
    store.updateSettings({ recordingEnabled: true, recordingTranscriptMode: 'local_asr' })
    let listSignalPassed = 'unset'
    const strictDws = {
      async listMinutes(opts) {
        listSignalPassed = opts.signal
        if (opts.signal === null) throw new TypeError('The "options.signal" property must be an instance of AbortSignal. Received null')
        // 同时用真实 defaultExec 跑一次，双重保证
        const r = await defaultExec(process.execPath, ['-e', 'process.stdout.write("ok")'], { signal: opts.signal })
        assert.equal(r.code, 0)
        return { rows: [{ taskUuid: 'u-sig-2', title: '无信号崩溃验证', occurredAt: '2026-11-19T06:00:00Z', status: 2 }], complete: true }
      },
      async readTranscript(_id, opts) {
        if (opts?.signal === null) throw new TypeError('Received null signal')
        return { segments: [{ index: 0, speaker: '赵老师', text: '团队规划按计划推进。', startMs: 1000, endMs: 4000 }], complete: true }
      },
    }
    const capture = createCapture({
      store,
      dws: strictDws,
      archiveDir: dir,
      defaultA1ConfigPath: '',
      logger: { info() {}, warn() {}, error() {} },
    })
    try {
      await capture.start()
      const hubRes = await capture.audioHub.sync({ providerId: 'dingtalk-dws', signal: null })
      assert.equal(hubRes.ok, true)
      assert.equal(hubRes.scanned, 1)
      const provider = capture.audioHub.getProvider('dingtalk-dws')
      const res = await provider.sync({ signal: null })
      assert.equal(res.ok, true)
      assert.equal(res.scanned, 1)
      assert.equal(listSignalPassed, undefined, 'runSync({ signal: null }) 应归一化为 undefined')
      const st = capture.audioStatus().providers.find((p) => p.id === 'dingtalk-dws')
      assert.notEqual(st.state, 'degraded')
      assert.equal(st.lastError, null)
    } finally {
      await capture.stop()
      store.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DWS 同步扩展：支持 sinceDays（上限 180 天）、本地日期 date（Asia/Shanghai 精准过滤）与单条 taskUuid 直拉', async () => {
  // 校验 Asia/Shanghai 本地日界：2026-11-19 00:00:00+08:00 == 2026-11-18T16:00:00.000Z
  const range = resolveLocalDayRange('2026-11-19', 'Asia/Shanghai')
  assert.equal(range.startIso, '2026-11-18T16:00:00.000Z')
  assert.equal(range.endIso, '2026-11-19T15:59:59.999Z')

  const fixedNow = Date.parse('2026-12-01T09:00:00.000Z')
  const store = createMemoryStore({ filePath: ':memory:', logger: { info() {}, warn() {}, error() {} } })
  store.updateSettings({ recordingEnabled: true, recordingTranscriptMode: 'local_asr', timezone: 'Asia/Shanghai', historyDays: 7 })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dws-hist-'))

  const listCalls = []
  const transcriptsRead = []
  const fakeDws = {
    async listMinutes(opts) {
      listCalls.push(opts)
      return {
        rows: [
          // 北京时间 2026-11-18 23:30（跨界前一日，按 date='2026-11-19' 必须过滤掉）
          { taskUuid: 'rec-nov18-late', title: '11-18 晚间会议', occurredAt: '2026-11-18T15:30:00.000Z', status: 2 },
          // 北京时间 2026-11-19 00:30（当日凌晨，必须命中）
          { taskUuid: 'rec-nov19-early', title: '11-19 凌晨同步', occurredAt: '2026-11-18T16:30:00.000Z', status: 2 },
          // 北京时间 2026-11-19 14:00（团队规划讨论会，必须命中）
          { taskUuid: 'rec-nov19-plan', title: '团队规划讨论会', occurredAt: '2026-11-19T06:00:00.000Z', status: 2 },
          // 北京时间 2026-11-20 00:05（次日，必须过滤掉）
          { taskUuid: 'rec-nov20-early', title: '11-20 晨会', occurredAt: '2026-11-19T16:05:00.000Z', status: 2 },
        ],
        complete: true,
      }
    },
    async readTranscript(taskUuid) {
      transcriptsRead.push(taskUuid)
      if (taskUuid === 'rec-nov19-plan') {
        return {
          complete: true,
          segments: [
            { index: 0, speaker: '赵老师', text: '今年 Q4 团队规划重点放在边缘计算平台重构。', startMs: 1000, endMs: 6000 },
            { index: 1, speaker: '陈老师', text: '同意，数据管线需要优先打通自动化评测回流。', startMs: 7000, endMs: 12000 },
          ],
        }
      }
      if (taskUuid === 'rec-single-old') {
        return {
          complete: true,
          segments: [{ index: 0, speaker: '张老师', text: '单条历史录音直拉验证通过。', startMs: 0, endMs: 3000 }],
        }
      }
      return {
        complete: true,
        segments: [{ index: 0, speaker: '参会人', text: `录音 ${taskUuid} 内容`, startMs: 0, endMs: 2000 }],
      }
    },
  }

  const capture = createCapture({
    store,
    dws: fakeDws,
    archiveDir: dir,
    defaultA1ConfigPath: '',
    now: () => fixedNow,
    logger: { info() {}, warn() {}, error() {} },
  })
  const core = createWorkbenchCore({
    ctx: {},
    store,
    capture,
    logger: { info() {}, warn() {}, error() {} },
  })
  store.setBinding({ sessionId: 'ses:assistant', title: '小助理', cwd: dir, dedicated: true }, 0)
  const registeredTools = new Map()
  const disposeTools = registerWorkbenchTools({
    tools: {
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
  }, core)
  const handler = createWorkbenchHandler(() => core, { archiveDir: dir, logger: { info() {}, warn() {}, error() {} } })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/plugins/dsh-assistant/workbench`

  try {
    // 1. 通过 dsh_assistant_recordings 工具按 date='2026-11-19' 精准拉取
    const recTool = registeredTools.get('dsh_assistant_recordings')
    const dateRes = await recTool.execute(
      { action: 'sync', providerId: 'dingtalk-dws', date: '2026-11-19' },
      { agent: { id: 'ses:assistant' }, callId: 'c1' },
    )
    assert.equal(dateRes.ok, true)
    assert.equal(dateRes.scanned, 2, '应仅保留 Asia/Shanghai 2026-11-19 当日 2 条录音')
    assert.equal(dateRes.reusedTranscripts, 2)
    assert.equal(listCalls[0].since, '2026-11-18T16:00:00.000Z')
    assert.equal(listCalls[0].end, '2026-11-19T15:59:59.999Z')
    assert.ok(store.getSource('recording:rec-nov19-plan'))
    assert.ok(store.getSource('recording:rec-nov19-early'))
    assert.equal(store.getSource('recording:rec-nov18-late'), null, '11-18 晚间录音不得混入 11-19')
    assert.equal(store.getSource('recording:rec-nov20-early'), null, '11-20 凌晨录音不得混入 11-19')

    // 立即检索赵老师/陈老师发言（秒级命中 L1/FTS）
    const hitsWu = store.searchRecordingTranscripts('赵老师')
    const hitsQi = store.searchRecordingTranscripts('陈老师')
    assert.equal(hitsWu.length, 1)
    assert.equal(hitsWu[0].text.includes('边缘计算平台重构'), true)
    assert.equal(hitsQi.length, 1)
    assert.equal(hitsQi[0].text.includes('自动化评测回流'), true)

    // 2. 通过 HTTP POST /audio/sources/dingtalk-dws/sync 测试 sinceDays=300 上限钳位为 180 天
    const sinceRes = await (await fetch(`${base}/audio/sources/dingtalk-dws/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sinceDays: 300 }),
    })).json()
    assert.equal(sinceRes.ok, true)
    const sinceDiffDays = Math.round((fixedNow - Date.parse(listCalls[1].since)) / (24 * 60 * 60 * 1000))
    assert.equal(sinceDiffDays, 180, 'sinceDays 超过 180 应自动钳位至 180 天上限')

    // 3. 通过 POST /recordings/sync 指定单条历史 taskUuid（不在 listMinutes 返回列表里也能直接拉取）
    const singleRes = await (await fetch(`${base}/recordings/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'dingtalk-dws', taskUuid: 'rec-single-old' }),
    })).json()
    assert.equal(singleRes.ok, true)
    assert.equal(singleRes.scanned, 1)
    assert.equal(singleRes.reusedTranscripts, 1)
    assert.equal(store.searchRecordingTranscripts('单条历史录音直拉').length, 1)

    // 4. 非法日期与非正 sinceDays 返回 400
    const badDate = await fetch(`${base}/recordings/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026/11/19' }),
    })
    assert.equal(badDate.status, 400)
    const badDays = await fetch(`${base}/recordings/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sinceDays: 0 }),
    })
    assert.equal(badDays.status, 400)
  } finally {
    disposeTools()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    await capture.stop()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('local_asr 模式智能分流：已有云端逐字稿秒级直入 L1（不阻塞下载音频），无逐字稿或 status=15 硬件原件回退本地 MLX ASR', async () => {
  const store = createMemoryStore({ filePath: ':memory:', logger: { info() {}, warn() {}, error() {} } })
  store.updateSettings({ recordingEnabled: true, recordingTranscriptMode: 'local_asr', archiveAudio: true })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dws-reuse-'))

  const probedIds = []
  const downloadedIds = []
  const fakeDws = {
    async listMinutes() {
      return {
        rows: [
          // 1) 云端已有现成逐字稿的会议录音 -> 探测命中后秒级直入 L1/FTS，不下载大音频、不进 ASR 队列
          { taskUuid: 'has-cloud-tr', title: '已有云端逐字稿会议', occurredAt: '2026-11-19T06:00:00.000Z', status: 2 },
          // 2) 非硬件原件但云端尚无逐字稿 -> 探测未命中，无缝回退下载音频 + 本地 ASR
          { taskUuid: 'no-cloud-tr', title: '无云端逐字稿录音', occurredAt: '2026-11-19T07:00:00.000Z', status: 2 },
          // 3) status=15 未转写 A1 硬件原件 -> 跳过云端探测，直接下载音频 + 本地 ASR
          { taskUuid: 'a1-raw-15', title: '2026-11-19 16:00:00 文件', occurredAt: '2026-11-19T08:00:00.000Z', status: 15, raw: { hardwareFileInfoModel: { deviceId: 1 } } },
        ],
        complete: true,
      }
    },
    async readTranscript(taskUuid) {
      probedIds.push(taskUuid)
      if (taskUuid === 'has-cloud-tr') {
        return {
          complete: true,
          segments: [{ index: 0, speaker: '赵老师', text: '优先复用云端已有逐字稿，秒级检索不耗额度。', startMs: 0, endMs: 5000 }],
        }
      }
      return { complete: true, segments: [] }
    },
    async archiveRecording({ taskUuid, dir: outDir, base }) {
      downloadedIds.push(taskUuid)
      const p = join(outDir, `${base}.ogg`)
      await writeFile(p, Buffer.from(`OggS\x00\x02${taskUuid}`))
      return { status: 'archived', path: p, bytes: 32, ext: '.ogg', mediaType: 'audio/ogg', sha256: `sha-${taskUuid}`, verified: true }
    },
  }

  const localAsr = createLocalAsrRunner({
    store,
    pythonPath: process.execPath,
    execFileImpl: async (_bin, args) => {
      const audioArg = args[args.indexOf('--audio') + 1] || ''
      const tag = audioArg.includes('no-cloud-tr') ? '无云端逐字稿回退本地转写成功' : '硬件原件本地转写成功'
      return {
        stdout: JSON.stringify({
          ok: true,
          engine: 'mlx-audio',
          model: 'fake',
          audioDurationMs: 10_000,
          speechDurationMs: 5_000,
          segments: [{ index: 1, startMs: 0, endMs: 4000, speaker: '发言人', text: tag }],
        }),
        stderr: '',
      }
    },
  })

  const capture = createCapture({
    store,
    dws: fakeDws,
    localAsr,
    archiveDir: dir,
    defaultA1ConfigPath: '',
    logger: { info() {}, warn() {}, error() {} },
  })

  try {
    const res = await capture.captureRecordings({ providerId: 'dingtalk-dws' })
    assert.equal(res.ok, true)
    assert.equal(res.scanned, 3)
    assert.equal(res.reusedTranscripts, 1, '应有 1 条复用已有云端逐字稿')
    assert.equal(res.archived, 2, '仅有 2 条无云端逐字稿的录音需要下载音频归档')
    assert.equal(res.queuedForAsr, 2, '仅有 2 条进入本地 MLX ASR 队列')

    // 确认 probing 行为：status=15 硬件原件不触发 readTranscript
    assert.deepEqual(probedIds, ['has-cloud-tr', 'no-cloud-tr'])
    assert.deepEqual(downloadedIds, ['no-cloud-tr', 'a1-raw-15'])

    // 云端复用条在本地 ASR 完成前即已秒级可检索
    const immediateHits = store.searchRecordingTranscripts('秒级检索不耗额度')
    assert.equal(immediateHits.length, 1)
    assert.equal(store.getSource('recording:has-cloud-tr').metadata.transcriptReusedFromCloud, true)

    // 等待其余 2 条本地 ASR 完成
    await capture.whenAudioIdle()
    assert.equal(store.searchRecordingTranscripts('无云端逐字稿回退本地转写成功').length, 1)
    assert.equal(store.searchRecordingTranscripts('硬件原件本地转写成功').length, 1)

    // 二次同步幂等：已入库文本的条目不再重复探测或下载
    probedIds.length = 0
    downloadedIds.length = 0
    const res2 = await capture.captureRecordings({ providerId: 'dingtalk-dws' })
    assert.equal(res2.ok, true)
    assert.equal(probedIds.length, 0, '已入库文本的录音二次同步不应重复探测云端逐字稿')
    assert.equal(downloadedIds.length, 0, '已入库录音二次同步不应重复下载音频')
  } finally {
    await capture.stop()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
