/**
 * 宠物可替换形象与序列帧动画配置测试：
 *   · pet-settings string 字段（skin / skinPath）归一化与元数据；
 *   · pet-skins 注册表、优先级（DSH_ASSISTANT_ASSET_ROOT > skinPath > skin > builtin）、
 *     extends 继承、零 JSON 子目录扫描、序列帧上传/CRUD、路径防穿越/防符号链接逃逸；
 *   · pet-endpoint 本地回环门禁、/skins* 与 /preview 路由、仅上传接口 25MB 上限；
 *   · pet.js 热切换（不重启 helper）、右键菜单回写设置、自定义台词覆盖、试播预览；
 *   · 真实原生 helper（--headless）接收 skin/skins 热切换与损坏回退。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

import {
  SETTINGS_FIELDS,
  WRITABLE_FIELDS,
  createMemoryScope,
  defaults,
  fallbackSchema,
  fieldMetadata,
  publicConfig,
} from '../src/pet-settings.js'
import {
  BUILTIN_SKIN_ID,
  EXTERNAL_SKIN_ID,
  ENV_SKIN_ID,
  SkinError,
  createSkinManager,
  probeImageBuffer,
  resolveSafeChildPath,
} from '../src/pet-skins.js'
import {
  CONFIG_ENDPOINT,
  PREVIEW_ENDPOINT,
  SKINS_ENDPOINT,
  UPLOAD_BODY_LIMIT,
  createConfigHandler,
} from '../src/pet-endpoint.js'
import { interactionMessage } from '../src/pet-interactions.js'
import { mountPet } from '../src/pet.js'
import { defaultHelperPath, helperAvailable } from '../src/pet-process.js'
import { PetMessageKind, PetState, createMessage, decodeMessage, encodeMessage } from '../src/protocol.js'
import { fakeRequest, fakeResponse } from './helpers/http.mjs'
import { fakeHelper, fakePetContext, helperTuning, quietLogger, waitFor } from './helpers/pet-harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 生成合法的最小 PNG 字节流（指定宽高，纯 JS 零外部依赖）。 */
function makePngBuffer(width = 32, height = 40) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xFFFFFFFF
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
    return (c ^ 0xFFFFFFFF) >>> 0
  }
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii')
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32BE(data.length, 0)
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const rowSize = 1 + width * 4
  const raw = Buffer.alloc(rowSize * height, 255)
  for (let y = 0; y < height; y += 1) raw[y * rowSize] = 0
  const idat = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 构造隔离的临时 builtin 素材根与 skins 目录，互不干扰。 */
function makeSandbox() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-skins-test-'))
  const builtinDir = join(base, 'builtin-pack')
  const skinsDir = join(base, 'skins')
  mkdirSync(join(builtinDir, 'idle'), { recursive: true })
  mkdirSync(join(builtinDir, 'working'), { recursive: true })
  mkdirSync(join(builtinDir, 'pat'), { recursive: true })
  mkdirSync(skinsDir, { recursive: true })

  writeFileSync(join(builtinDir, 'idle', 'b1.png'), makePngBuffer(100, 120))
  writeFileSync(join(builtinDir, 'idle', 'b2.png'), makePngBuffer(100, 120))
  writeFileSync(join(builtinDir, 'working', 'w1.png'), makePngBuffer(110, 120))
  writeFileSync(join(builtinDir, 'pat', 'p1.png'), makePngBuffer(90, 120))

  writeFileSync(join(builtinDir, 'pet-manifest.json'), JSON.stringify({
    formatVersion: 4,
    canvas: { width: 120, height: 120 },
    bubbleBand: 84,
    clips: {
      'idle-1': { file: 'idle/b1.png', width: 100, height: 120, top: 0 },
      'idle-2': { file: 'idle/b2.png', width: 100, height: 120, top: 0 },
      'work-1': { file: 'working/w1.png', width: 110, height: 120, top: 0 },
      'pat-1': { file: 'pat/p1.png', width: 90, height: 120, top: 0 },
    },
    states: {
      IDLE: ['idle-1', 'idle-2'],
      THINKING: ['idle-1', 'idle-2'],
      WORKING: ['work-1'],
      WAITING: ['idle-1'],
      SUCCESS: ['idle-2'],
      ERROR: ['idle-1'],
    },
    actions: {
      pat: ['pat-1'],
      poke: ['pat-1'],
      feed: ['pat-1'],
      praise: ['pat-1'],
    },
  }))

  return {
    base,
    builtinDir,
    skinsDir,
    cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 5 }),
  }
}

test('设置字段：新增 kind=string 支持及 skin / skinPath 归一化', () => {
  assert.equal(SETTINGS_FIELDS.skin.kind, 'string')
  assert.equal(SETTINGS_FIELDS.skinPath.kind, 'string')
  assert.ok(WRITABLE_FIELDS.includes('skin'))
  assert.ok(WRITABLE_FIELDS.includes('skinPath'))
  assert.equal(defaults.skin, 'builtin')
  assert.equal(defaults.skinPath, '')

  assert.equal(publicConfig({ skin: '  pixel-cat  ' }).skin, 'pixel-cat')
  assert.equal(publicConfig({ skin: '   ' }).skin, 'builtin', '空串回落默认 builtin')
  assert.equal(publicConfig({ skin: 123 }).skin, 'builtin', '非字符串回落默认')
  assert.equal(publicConfig({ skinPath: '  /tmp/my-skin  ' }).skinPath, '/tmp/my-skin')
  assert.equal(publicConfig({ skinPath: '   ' }).skinPath, '', 'skinPath 允许清空')

  const meta = fieldMetadata()
  assert.equal(meta.skin.kind, 'string')
  assert.equal(meta.skin.default, 'builtin')
  assert.equal(fallbackSchema.toJSON().properties.skin.type, 'string')
  assert.equal(fallbackSchema.toJSON().properties.skinPath.type, 'string')
})

test('图片头探针与自定义台词覆盖', () => {
  const png = makePngBuffer(64, 96)
  assert.deepEqual(probeImageBuffer(png), { width: 64, height: 96, format: 'png' })
  assert.equal(probeImageBuffer(Buffer.from('not an image')), null)

  const customLineMsg = interactionMessage('pat', {
    seed: 0,
    lines: { pat: ['呼噜呼噜～'] },
  })
  assert.equal(customLineMsg.message, '呼噜呼噜～')

  const customCelebrate = interactionMessage('pat', {
    seed: 0,
    celebrate: true,
    lines: { celebrate: ['最喜欢铲屎官了！'] },
  })
  assert.equal(customCelebrate.message, '最喜欢铲屎官了！')
})

test('形象注册表：克隆、序列帧上传、extends 合并、目录扫描导入与优先级回退', async () => {
  const sb = makeSandbox()
  try {
    const env = {}
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env,
      logger: quietLogger,
    })

    // 1) 初始仅有 builtin
    assert.deepEqual(manager.listSkins().map((s) => s.id), [BUILTIN_SKIN_ID])

    // 2) 克隆内置形象（轻量 extends: builtin）
    const cloned = manager.cloneSkin({ sourceId: BUILTIN_SKIN_ID, id: 'my-cat', name: '像素小猫' })
    assert.equal(cloned.id, 'my-cat')
    assert.equal(cloned.extends, BUILTIN_SKIN_ID)
    assert.equal(cloned.inheritedStates.WORKING, true)
    assert.ok(cloned.states.WORKING.includes('work-1'))

    // 3) 上传多帧 PNG 序列帧并绑定到 IDLE（自动自然序排列）
    const f1 = makePngBuffer(48, 64).toString('base64')
    const f2 = makePngBuffer(48, 64).toString('base64')
    const f10 = makePngBuffer(48, 64).toString('base64')
    const uploaded = await manager.uploadClip('my-cat', {
      clipId: 'cat-blink',
      fps: 10,
      loopMode: 'pingpong',
      weight: 2.5,
      targetType: 'state',
      targetKey: 'IDLE',
      files: [
        { filename: 'blink_10.png', data: f10 },
        { filename: 'blink_2.png', data: f2 },
        { filename: 'blink_1.png', data: f1 },
      ],
    })
    assert.equal(uploaded.clipId, 'cat-blink')
    const blinkClip = uploaded.detail.clips['cat-blink']
    assert.equal(blinkClip.type, 'sequence')
    assert.equal(blinkClip.frameCount, 3)
    assert.equal(blinkClip.loopMode, 'pingpong')
    assert.equal(blinkClip.frameMs, 100)
    assert.equal(blinkClip.weight, 2.5)
    assert.equal(blinkClip.width, 48)
    assert.equal(blinkClip.height, 64)
    assert.deepEqual(uploaded.detail.states.IDLE, ['cat-blink'])
    assert.equal(uploaded.detail.inheritedStates.IDLE, false)
    assert.equal(uploaded.detail.inheritedStates.WORKING, true, '未覆盖状态仍继承内置')

    // 4) 拒绝非序列帧/静图格式（如 gif / mp4）
    await assert.rejects(
      () => manager.uploadClip('my-cat', {
        files: [{ filename: 'bad.gif', data: Buffer.from('GIF89a').toString('base64') }],
      }),
      (err) => err instanceof SkinError && err.code === 'unsupported_format',
    )
    await assert.rejects(
      () => manager.uploadClip('my-cat', {
        files: [{ filename: 'bad.mp4', data: Buffer.from('0000').toString('base64') }],
      }),
      (err) => err instanceof SkinError && err.code === 'unsupported_format',
    )

    // 5) 更新元信息（renderMode / selfName / lines）
    const updated = manager.updateSkin('my-cat', {
      renderMode: 'pixel',
      selfName: '小橘',
      lines: { pat: ['喵呜～'] },
      clips: { 'cat-blink': { fps: 15, loopMode: 'once', scale: 1.5 } },
    })
    assert.equal(updated.renderMode, 'pixel')
    assert.equal(updated.selfName, '小橘')
    assert.deepEqual(updated.lines.pat, ['喵呜～'])
    assert.equal(updated.clips['cat-blink'].loopMode, 'once')
    assert.equal(updated.clips['cat-blink'].scale, 1.5)

    // 6) 无 JSON 外部目录约定自动扫描 + 导入
    const externalDir = join(sb.base, 'ext-folder')
    mkdirSync(join(externalDir, 'idle'), { recursive: true })
    mkdirSync(join(externalDir, 'pat'), { recursive: true })
    writeFileSync(join(externalDir, 'idle', 'walk_001.png'), makePngBuffer(60, 60))
    writeFileSync(join(externalDir, 'idle', 'walk_002.png'), makePngBuffer(60, 60))
    writeFileSync(join(externalDir, 'pat', 'pet.png'), makePngBuffer(60, 60))
    writeFileSync(join(externalDir, 'readme.txt'), 'ignored')

    const imported = manager.importSkinDirectory({ sourcePath: externalDir, id: 'ext-cat', name: '导入小猫' })
    assert.equal(imported.id, 'ext-cat')
    assert.equal(imported.valid, true)
    assert.equal(imported.states.IDLE.length, 1)
    assert.equal(imported.clips[imported.states.IDLE[0]].frameCount, 2, '自动聚合同前缀序列帧')
    assert.equal(imported.actions.pat.length, 1)

    // 7) 优先级验证：DSH_ASSISTANT_ASSET_ROOT > skinPath > skin > builtin 回退
    const bySkin = manager.resolveActiveSkin({ skin: 'my-cat', skinPath: '' })
    assert.equal(bySkin.id, 'my-cat')
    assert.equal(bySkin.resolutionSource, 'skin')

    const byPath = manager.resolveActiveSkin({ skin: 'my-cat', skinPath: externalDir })
    assert.equal(byPath.id, EXTERNAL_SKIN_ID)
    assert.equal(byPath.resolutionSource, 'skinPath')

    env.DSH_ASSISTANT_ASSET_ROOT = sb.builtinDir
    const byEnv = manager.resolveActiveSkin({ skin: 'my-cat', skinPath: externalDir })
    assert.equal(byEnv.resolutionSource, 'env')
    assert.equal(byEnv.id, BUILTIN_SKIN_ID)
    delete env.DSH_ASSISTANT_ASSET_ROOT

    env.DSH_ASSISTANT_ASSET_ROOT = externalDir
    const byEnvCustom = manager.resolveActiveSkin({ skin: 'my-cat', skinPath: '' })
    assert.equal(byEnvCustom.resolutionSource, 'env')
    assert.equal(byEnvCustom.id, ENV_SKIN_ID)
    delete env.DSH_ASSISTANT_ASSET_ROOT

    // 缺失形象自动回退 builtin
    const missing = manager.resolveActiveSkin({ skin: 'nonexistent-skin', skinPath: '' })
    assert.equal(missing.id, BUILTIN_SKIN_ID)
    assert.equal(missing.fellBack, true)
    assert.ok(missing.diagnostics.length > 0)

    // 8) 删除动画与删除自定义形象（内置不可删）
    assert.throws(() => manager.deleteSkin(BUILTIN_SKIN_ID), (err) => err instanceof SkinError)
    const afterClipDel = manager.deleteClip('my-cat', 'cat-blink')
    assert.equal(afterClipDel.clips['cat-blink'], undefined)
    manager.deleteSkin('my-cat')
    assert.equal(manager.listSkins().some((s) => s.id === 'my-cat'), false)
  } finally {
    sb.cleanup()
  }
})

test('路径安全：严防 .. 穿越、绝对路径与符号链接逃逸', () => {
  const sb = makeSandbox()
  try {
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env: {},
      logger: quietLogger,
    })
    manager.createSkin({ id: 'safe-skin', name: '安全测试' })
    const secret = join(sb.base, 'outside.png')
    writeFileSync(secret, makePngBuffer(16, 16))
    const skinDir = join(sb.skinsDir, 'safe-skin')
    symlinkSync(secret, join(skinDir, 'clips', 'evil-link.png'))

    assert.throws(() => resolveSafeChildPath(skinDir, '../outside.png'), (err) => err instanceof SkinError)
    assert.throws(() => resolveSafeChildPath(skinDir, '/etc/passwd'), (err) => err instanceof SkinError)
    assert.throws(() => resolveSafeChildPath(skinDir, 'clips/evil-link.png', { mustExist: true }), (err) => err instanceof SkinError)
    assert.throws(() => manager.readAssetFile('safe-skin', 'clips/evil-link.png'), (err) => err instanceof SkinError)
    assert.throws(() => manager.readAssetFile('safe-skin', 'pet-skin.json'), (err) => err instanceof SkinError && err.code === 'unsupported_media')
    assert.throws(() => manager.createSkin({ id: '../evil' }), (err) => err instanceof SkinError)
  } finally {
    sb.cleanup()
  }
})

test('HTTP 端点：/skins CRUD、资产预览、/preview 试播、本地门禁与仅上传放宽 25MB', async () => {
  const sb = makeSandbox()
  try {
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env: {},
      logger: quietLogger,
    })
    const settings = createMemoryScope(defaults)
    const previews = []
    let reloads = 0
    const fakePet = {
      isRunning: true,
      skins: manager,
      reloadSkin: () => { reloads += 1 },
      preview: (payload) => { previews.push(payload); return { delivered: true, ...payload } },
    }
    const handler = createConfigHandler(settings, () => fakePet, quietLogger)

    // 1) 非回环请求一律 403
    const remoteRes = fakeResponse()
    await handler(fakeRequest({ address: '192.168.1.9', url: SKINS_ENDPOINT }), remoteRes)
    assert.equal(remoteRes.state.status, 403)

    // 2) GET /skins
    const listRes = fakeResponse()
    await handler(fakeRequest({ method: 'GET', url: SKINS_ENDPOINT }), listRes)
    assert.equal(listRes.state.status, 200)
    const listBody = JSON.parse(listRes.state.body)
    assert.equal(listBody.skins.length, 1)
    assert.equal(listBody.skins[0].id, BUILTIN_SKIN_ID)

    // 3) POST /skins/clone
    const cloneRes = fakeResponse()
    await handler(fakeRequest({
      method: 'POST',
      url: `${SKINS_ENDPOINT}/clone`,
      body: { sourceId: BUILTIN_SKIN_ID, id: 'http-cat', name: 'HTTP小猫' },
    }), cloneRes)
    assert.equal(cloneRes.state.status, 201)
    assert.ok(reloads >= 1)

    // 4) 非上传接口依然受 8KB body 限制，上传接口放宽至 25MB
    assert.equal(UPLOAD_BODY_LIMIT, 25 * 1024 * 1024)
    const bigNonUpload = fakeResponse()
    await handler(fakeRequest({
      method: 'POST',
      url: SKINS_ENDPOINT,
      body: { id: 'too-big', name: 'x'.repeat(10_000) },
    }), bigNonUpload)
    assert.equal(bigNonUpload.state.status, 413)

    // 上传 > 10KB 的序列帧（突破 8KB 但远小于 25MB）必须成功
    const pngBig = makePngBuffer(64, 64).toString('base64')
    const bigFrames = Array.from({ length: 12 }, (_, idx) => ({ filename: `f_${idx + 1}.png`, data: pngBig }))
    const uploadRes = fakeResponse()
    await handler(fakeRequest({
      method: 'POST',
      url: `${SKINS_ENDPOINT}/http-cat/clips`,
      body: { clipId: 'jump', fps: 12, loopMode: 'pingpong', targetType: 'state', targetKey: 'IDLE', files: bigFrames },
    }), uploadRes)
    assert.equal(uploadRes.state.status, 201)
    assert.equal(JSON.parse(uploadRes.state.body).clipId, 'jump')

    // 5) GET /skins/:id/asset 安全流式返回图片，越界返回 400/403
    const assetRes = fakeResponse()
    await handler(fakeRequest({
      method: 'GET',
      url: `${SKINS_ENDPOINT}/http-cat/asset?file=${encodeURIComponent('clips/jump/jump_001.png')}`,
    }), assetRes)
    assert.equal(assetRes.state.status, 200)
    assert.ok(Buffer.isBuffer(assetRes.state.body) && assetRes.state.body.length > 20)

    const evilAsset = fakeResponse()
    await handler(fakeRequest({
      method: 'GET',
      url: `${SKINS_ENDPOINT}/http-cat/asset?file=${encodeURIComponent('../pet-skin.json')}`,
    }), evilAsset)
    assert.equal(evilAsset.state.status, 400)

    // 6) POST /preview 触发桌宠试播
    const previewRes = fakeResponse()
    await handler(fakeRequest({
      method: 'POST',
      url: PREVIEW_ENDPOINT,
      body: { skinId: 'http-cat', clip: 'jump', message: '试播跳跃' },
    }), previewRes)
    assert.equal(previewRes.state.status, 200)
    assert.equal(previews.length, 1)
    assert.equal(previews[0].clip, 'jump')

    // 7) 删除正在使用的自定义形象时自动把 settings.skin 恢复为 builtin
    await settings.update({ skin: 'http-cat' })
    const delRes = fakeResponse()
    await handler(fakeRequest({ method: 'DELETE', url: `${SKINS_ENDPOINT}/http-cat` }), delRes)
    assert.equal(delRes.state.status, 200)
    assert.equal(settings.get().skin, BUILTIN_SKIN_ID)
  } finally {
    sb.cleanup()
  }
})

test('宿主热切换：切形象不重启 helper，右键菜单回写设置并同步自定义台词与试播', async () => {
  const sb = makeSandbox()
  const receivedLog = join(sb.base, 'received.jsonl')
  const helper = fakeHelper(`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const logPath = ${JSON.stringify(receivedLog)}
process.stdout.write(JSON.stringify({ v: 1, kind: 'ready' }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  appendFileSync(logPath, line + '\\n')
  const msg = JSON.parse(line)
  if (msg.kind === 'command' && msg.action === 'simulate-menu-switch') {
    process.stdout.write(JSON.stringify({ v: 1, kind: 'settings', skin: 'builtin' }) + '\\n')
  }
  if (msg.kind === 'shutdown') process.exit(0)
})
`)
  try {
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env: {},
      logger: quietLogger,
    })
    manager.cloneSkin({ sourceId: BUILTIN_SKIN_ID, id: 'hot-cat', name: '热切换小猫' })
    manager.updateSkin('hot-cat', { selfName: '小橘', lines: { pat: ['热切换摸头台词'] } })

    const settings = createMemoryScope(defaults)
    const { ctx } = fakePetContext()
    const pet = mountPet({
      ctx,
      settings,
      eventCtx: ctx,
      logger: quietLogger,
      tuning: {
        skinManager: manager,
        ...helperTuning(helper.script),
      },
    })
    try {
      assert.ok(await waitFor(() => pet.isRunning, 5000), '假 helper 应就绪')
      const readMessages = () => (existsSync(receivedLog)
        ? readFileSync(receivedLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [])

      // 1) 热切换形象：发 skin + skins 消息，不重启 helper
      await settings.update({ skin: 'hot-cat' })
      assert.ok(await waitFor(() => readMessages().some((m) => m.kind === PetMessageKind.SKIN && m.id === 'hot-cat'), 3000))
      assert.equal(pet.isRunning, true, '热切换期间 helper 保持运行不重启')

      // 2) 自定义台词生效
      pet.act('pat')
      assert.ok(await waitFor(() => readMessages().some((m) => m.kind === PetMessageKind.OVERLAY && m.message === '热切换摸头台词'), 3000))

      // 3) 试播预览
      const prev = pet.preview({ skinId: 'hot-cat', clip: 'idle-1', message: '试播一下', ttlMs: 1200 })
      assert.equal(prev.delivered, true)
      assert.ok(await waitFor(() => readMessages().some((m) => m.kind === PetMessageKind.OVERLAY && m.clip === 'idle-1' && m.message === '试播一下'), 3000))
    } finally {
      pet.stop()
    }
  } finally {
    helper.cleanup()
    sb.cleanup()
  }
})

test('外部旧包兼容：states.DISCONNECTED 与 disconnected/ 子目录自动并入 IDLE，不报错不丢图', () => {
  const sb = makeSandbox()
  try {
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env: {},
      logger: quietLogger,
    })

    // 1) JSON 清单含旧版 DISCONNECTED 状态（独立包）
    const legacyJsonDir = join(sb.base, 'legacy-json-skin')
    mkdirSync(join(legacyJsonDir, 'disconnected'), { recursive: true })
    mkdirSync(join(legacyJsonDir, 'idle'), { recursive: true })
    writeFileSync(join(legacyJsonDir, 'idle', 'a.png'), makePngBuffer(64, 64))
    writeFileSync(join(legacyJsonDir, 'disconnected', 'sleep.png'), makePngBuffer(64, 64))
    writeFileSync(join(legacyJsonDir, 'pet-skin.json'), JSON.stringify({
      formatVersion: 5,
      id: 'legacy-json',
      name: '旧版外部包',
      clips: {
        'own-idle': { file: 'idle/a.png' },
        'legacy-sleep': { file: 'disconnected/sleep.png' },
      },
      states: {
        IDLE: ['own-idle'],
        DISCONNECTED: ['legacy-sleep'],
      },
    }))
    const importedJson = manager.importSkinDirectory({ sourcePath: legacyJsonDir, id: 'legacy-json' })
    assert.equal(importedJson.states.DISCONNECTED, undefined, '不再暴露 DISCONNECTED 槽位')
    assert.deepEqual(importedJson.states.IDLE, ['own-idle', 'legacy-sleep'], '原 DISCONNECTED 动画自动并入 IDLE')
    assert.equal(importedJson.diagnostics.length, 0, '旧包兼容回落不应报错')

    // 2) JSON 清单含 extends: builtin 且仅写了 DISCONNECTED（无自定义 IDLE）
    const legacyExtDir = join(sb.base, 'legacy-ext-skin')
    mkdirSync(join(legacyExtDir, 'disconnected'), { recursive: true })
    writeFileSync(join(legacyExtDir, 'disconnected', 'nap.png'), makePngBuffer(64, 64))
    writeFileSync(join(legacyExtDir, 'pet-skin.json'), JSON.stringify({
      formatVersion: 5,
      id: 'legacy-ext',
      name: '旧版继承包',
      extends: 'builtin',
      clips: {
        'legacy-nap': { file: 'disconnected/nap.png' },
      },
      states: {
        DISCONNECTED: ['legacy-nap'],
      },
    }))
    const importedExt = manager.importSkinDirectory({ sourcePath: legacyExtDir, id: 'legacy-ext' })
    assert.ok(importedExt.states.IDLE.includes('idle-1') && importedExt.states.IDLE.includes('idle-2'), '保留继承的内置 IDLE 动画')
    assert.ok(importedExt.states.IDLE.includes('legacy-nap'), '保留旧包 DISCONNECTED 动画并入 IDLE')

    // 3) 零 JSON 目录包含 disconnected/ 子目录与根目录 disconnected.png
    const legacyDirScan = join(sb.base, 'legacy-scan-skin')
    mkdirSync(join(legacyDirScan, 'disconnected'), { recursive: true })
    writeFileSync(join(legacyDirScan, 'disconnected', 'zzz_001.png'), makePngBuffer(48, 48))
    writeFileSync(join(legacyDirScan, 'disconnected', 'zzz_002.png'), makePngBuffer(48, 48))
    writeFileSync(join(legacyDirScan, 'disconnected.png'), makePngBuffer(48, 48))
    const importedScan = manager.importSkinDirectory({ sourcePath: legacyDirScan, id: 'legacy-scan' })
    assert.equal(importedScan.states.DISCONNECTED, undefined)
    assert.equal(importedScan.states.IDLE.length, 2, 'disconnected/ 序列帧与 disconnected.png 均自动并入 IDLE')
  } finally {
    sb.cleanup()
  }
})

test('自动互动分发：纯状态 clip 轻量透传不改任务文案，互动动作附带台词，兼容无 clip 旧协议', async () => {
  const sb = makeSandbox()
  const receivedLog = join(sb.base, 'auto-received.jsonl')
  const helper = fakeHelper(`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const logPath = ${JSON.stringify(receivedLog)}
process.stdout.write(JSON.stringify({ v: 1, kind: 'ready' }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  appendFileSync(logPath, line + '\\n')
  const msg = JSON.parse(line)
  if (msg.kind === 'command' && msg.action === 'home') {
    // ① 纯状态动画：不覆盖任务气泡文案
    process.stdout.write(JSON.stringify({ v: 1, kind: 'interaction', source: 'auto', action: 'auto', clip: 'work-1' }) + '\\n')
    // ② 互动动作（含 poke）带精确 clip
    process.stdout.write(JSON.stringify({ v: 1, kind: 'interaction', source: 'auto', action: 'poke', clip: 'pat-1' }) + '\\n')
    // ③ 兼容旧版无 clip 互动上报
    process.stdout.write(JSON.stringify({ v: 1, kind: 'interaction', source: 'auto', action: 'pat' }) + '\\n')
  }
  if (msg.kind === 'shutdown') process.exit(0)
})
`)
  try {
    const manager = createSkinManager({
      skinsDir: sb.skinsDir,
      builtinRoot: sb.builtinDir,
      env: {},
      logger: quietLogger,
    })
    const settings = createMemoryScope(defaults)
    const { ctx } = fakePetContext()
    const pet = mountPet({
      ctx,
      settings,
      eventCtx: ctx,
      logger: quietLogger,
      tuning: {
        skinManager: manager,
        ...helperTuning(helper.script),
      },
    })
    try {
      assert.ok(await waitFor(() => pet.isRunning, 5000))
      const readMessages = () => (existsSync(receivedLog)
        ? readFileSync(receivedLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [])

      pet.act('home')
      assert.ok(
        await waitFor(() => readMessages().filter((m) => m.kind === PetMessageKind.OVERLAY).length >= 3, 3000),
        '三条自动互动都应下发 OVERLAY',
      )
      const overlays = readMessages().filter((m) => m.kind === PetMessageKind.OVERLAY)

      const stateAuto = overlays.find((m) => m.clip === 'work-1')
      assert.ok(stateAuto, '纯状态自动互动透传 clip')
      assert.equal(stateAuto.message, undefined, '纯状态自动互动不覆盖当前任务状态气泡文案')
      assert.ok(stateAuto.ttlMs >= 4000)

      const pokeAuto = overlays.find((m) => m.action === 'poke' && m.clip === 'pat-1')
      assert.ok(pokeAuto, 'poke 自动互动带出 action 与精确 clip')
      assert.ok(typeof pokeAuto.message === 'string' && pokeAuto.message.length > 0, '互动动作带俏皮台词')

      const legacyAuto = overlays.find((m) => m.action === 'pat' && m.clip === undefined)
      assert.ok(legacyAuto, '向后兼容无 clip 的自动互动消息')
      assert.ok(typeof legacyAuto.message === 'string' && legacyAuto.message.length > 0)
    } finally {
      pet.stop()
    }
  } finally {
    helper.cleanup()
    sb.cleanup()
  }
})

test('真实原生 helper（--headless）：热切换自定义 v5 序列帧形象与损坏路径自动回退', {
  skip: !(process.platform === 'darwin' && helperAvailable()),
}, async () => {
  const sb = makeSandbox()
  try {
    const customDir = join(sb.base, 'native-v5-cat')
    mkdirSync(join(customDir, 'clips'), { recursive: true })
    writeFileSync(join(customDir, 'clips', 'f1.png'), makePngBuffer(40, 40))
    writeFileSync(join(customDir, 'clips', 'f2.png'), makePngBuffer(40, 40))
    const customManifest = join(customDir, 'pet-skin.json')
    writeFileSync(customManifest, JSON.stringify({
      formatVersion: 5,
      id: 'native-v5-cat',
      name: '原生测试猫',
      extends: 'builtin',
      renderMode: 'pixel',
      clips: {
        'cat-wave': {
          frames: ['clips/f1.png', 'clips/f2.png'],
          fps: 12,
          loopMode: 'pingpong',
          weight: 2,
        },
      },
      states: { IDLE: ['cat-wave'] },
    }))

    const child = spawn(defaultHelperPath, ['--headless'], {
      env: { ...process.env, DSH_ASSISTANT_ASSET_ROOT: resolve(root, 'assets', 'pack') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const replies = []
    await new Promise((done) => {
      const timer = setTimeout(done, 12_000)
      createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = decodeMessage(line)
        if (!msg) return
        replies.push(msg)
        if (msg.kind === PetMessageKind.READY) {
          const builtinManifest = resolve(root, 'assets', 'pack', 'pet-manifest.json')
          child.stdin.write(encodeMessage(createMessage(PetMessageKind.SKINS, {
            active: 'native-v5-cat',
            skins: [
              { id: 'builtin', name: '内置默认', builtin: true },
              { id: 'native-v5-cat', name: '原生测试猫', builtin: false },
            ],
          })))
          child.stdin.write(encodeMessage(createMessage(PetMessageKind.SKIN, {
            id: 'native-v5-cat',
            manifestPath: customManifest,
            fallbackManifestPath: builtinManifest,
          })))
          // 触发一次损坏路径热切换，应优雅回退而不崩溃、不报 error
          child.stdin.write(encodeMessage(createMessage(PetMessageKind.SKIN, {
            id: 'broken',
            manifestPath: join(sb.base, 'does-not-exist', 'pet-skin.json'),
            fallbackManifestPath: builtinManifest,
          })))
          child.stdin.write(encodeMessage(createMessage(PetMessageKind.PING)))
        }
        if (msg.kind === PetMessageKind.PONG) {
          child.stdin.write(encodeMessage(createMessage(PetMessageKind.SHUTDOWN, { reason: 'skin-test' })))
        }
        if (msg.kind === PetMessageKind.CLOSED) {
          clearTimeout(timer)
          done()
        }
      })
    })
    child.kill()
    assert.ok(replies.some((m) => m.kind === PetMessageKind.READY))
    assert.ok(replies.some((m) => m.kind === PetMessageKind.PONG))
    assert.equal(replies.filter((m) => m.kind === PetMessageKind.ERROR).length, 0, 'skin/skins 热切换与回退不应触发协议错误')
  } finally {
    sb.cleanup()
  }
})
