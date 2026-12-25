/**
 * pet-skins —— 宠物形象包（Skin Pack + Manifest v4/v5）注册表、校验、合并与管理。
 *
 * 目录规范与优先级：
 *   1. DSH_ASSISTANT_ASSET_ROOT（最高优先级，兼容开发/测试覆盖）
 *   2. settings.skinPath（外部自定义目录）
 *   3. settings.skin（`$DSH_HOME/dsh-assistant/skins/<skinId>/`，默认 `builtin`）
 *   4. 内置兜底 `assets/pack/pet-manifest.json`（永久只读，绝不缺失）
 *
 * 动画格式（序列帧 + 单帧静图）：
 *   · v4 序列帧：`dir` + `prefix` + `count`（可选 `ext`，默认 `webp`，兼容 `png` / `jpg`）
 *   · v5 显式帧列表：`frames: ["frame_001.webp", ...]`
 *   · 单帧静图：`file: "idle/cat.png"`（支持 `.webp` / `.png` / `.jpg` / `.jpeg`）
 *   · 未手写 `width`/`height`/`top` 时自动测算；目录内无 JSON 时按 6 状态 / 4 互动子目录约定自动扫描（兼容旧包 `disconnected/` 自动并入 `IDLE`）。
 *
 * 安全红线：
 *   · 严格校验 skinId / clipId 与所有相对路径，禁止 `..` 与符号链接逃逸目录；
 *   · 任意自定义形象缺失状态/动作或文件损坏均优雅降级，不阻塞宠物启动或运行。
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PetState } from './protocol.js'
import { INTERACTIONS } from './pet-interactions.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

export const BUILTIN_SKIN_ID = 'builtin'
export const EXTERNAL_SKIN_ID = '__external__'
export const ENV_SKIN_ID = '__env__'
export const MANIFEST_FILES = Object.freeze(['pet-skin.json', 'pet-manifest.json'])
export const VALID_STATES = Object.freeze(Object.keys(PetState))
export const VALID_ACTIONS = Object.freeze(Object.keys(INTERACTIONS))
export const VALID_LOOP_MODES = Object.freeze(['loop', 'pingpong', 'once'])
export const VALID_RENDER_MODES = Object.freeze(['smooth', 'pixel'])
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

const IMAGE_MIME = Object.freeze({
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
})
export const SUPPORTED_IMAGE_EXTS = Object.freeze(Object.keys(IMAGE_MIME))
const IMAGE_EXTS = new Set(SUPPORTED_IMAGE_EXTS)
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const STATE_LOOKUP = new Map(VALID_STATES.map((state) => [state.toLowerCase(), state]))
const LEGACY_STATE_ALIASES = Object.freeze({ disconnected: PetState.IDLE })
const ACTION_LOOKUP = new Map(VALID_ACTIONS.map((action) => [action.toLowerCase(), action]))

export function defaultBuiltinRoot() {
  return resolve(packageRoot, 'assets', 'pack')
}

export function defaultSkinsDir(env = process.env) {
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  return resolve(home, 'dsh-assistant', 'skins')
}

/* ------------------------------------------------------------------ *
 * 路径与 ID 安全校验（防路径穿越与符号链接逃逸）
 * ------------------------------------------------------------------ */

export function isValidId(value) {
  if (typeof value !== 'string') return false
  if (!ID_PATTERN.test(value)) return false
  if (value === '.' || value === '..' || value.includes('..')) return false
  return true
}

export function assertWritableSkinId(id) {
  if (!isValidId(id)) {
    throw new SkinError('invalid_skin_id', '形象 ID 仅支持字母、数字、点、下划线与连字符（1-64 位，不能包含 ..）', 400)
  }
  if (id === BUILTIN_SKIN_ID || id === EXTERNAL_SKIN_ID || id === ENV_SKIN_ID) {
    throw new SkinError('reserved_skin_id', `形象 ID「${id}」为系统保留名称`, 400)
  }
  return id
}

export function assertValidClipId(id) {
  if (!isValidId(id)) {
    throw new SkinError('invalid_clip_id', '动画 ID 仅支持字母、数字、点、下划线与连字符（1-64 位，不能包含 ..）', 400)
  }
  return id
}

/**
 * 校验相对路径是否严格停留在 baseDir 内（词法 + realpath 双向防逃逸）。
 * @returns {string} 解析后的绝对路径
 */
export function resolveSafeChildPath(baseDir, relPath, { mustExist = false } = {}) {
  if (typeof relPath !== 'string' || relPath.trim() === '' || relPath.includes('\0')) {
    throw new SkinError('invalid_path', '文件路径非法或为空', 400)
  }
  const normalizedRel = relPath.replace(/\\/gu, '/').trim()
  if (isAbsolute(normalizedRel) || /^[a-zA-Z]:/u.test(normalizedRel)) {
    throw new SkinError('invalid_path', '素材路径必须是相对路径', 400)
  }
  const segments = normalizedRel.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((part) => part === '.' || part === '..')) {
    throw new SkinError('path_traversal', '不允许路径越界（..）', 400)
  }

  const baseAbs = resolve(baseDir)
  const targetAbs = resolve(baseAbs, ...segments)
  if (targetAbs !== baseAbs && !targetAbs.startsWith(baseAbs + sep)) {
    throw new SkinError('path_traversal', '路径超出形象包目录范围', 400)
  }

  if (existsSync(baseAbs)) {
    const realBase = realpathSync(baseAbs)
    let probe = targetAbs
    let checkedLeaf = false
    while (true) {
      let stat
      try {
        stat = lstatSync(probe)
      } catch {
        stat = null
      }
      if (stat) {
        let realProbe
        try {
          realProbe = realpathSync(probe)
        } catch {
          throw new SkinError('path_traversal', '目标路径包含损坏的符号链接', 400)
        }
        if (realProbe !== realBase && !realProbe.startsWith(realBase + sep)) {
          throw new SkinError('path_traversal', '符号链接指向形象包目录之外，已拒绝访问', 403)
        }
        checkedLeaf = true
        break
      }
      if (probe === baseAbs) break
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    if (mustExist && !checkedLeaf) {
      throw new SkinError('not_found', `文件不存在: ${normalizedRel}`, 404)
    }
  } else if (mustExist) {
    throw new SkinError('not_found', `目录不存在: ${baseAbs}`, 404)
  }

  return targetAbs
}

/**
 * 校验外部目录路径（用户指定的 skinPath 或导入源目录）。
 */
export function resolveExternalSkinDir(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new SkinError('invalid_path', '目录路径不能为空', 400)
  }
  const expanded = rawPath.trim().startsWith('~/')
    ? join(homedir(), rawPath.trim().slice(2))
    : rawPath.trim()
  const abs = resolve(expanded)
  if (!existsSync(abs)) {
    throw new SkinError('not_found', `指定路径不存在: ${abs}`, 404)
  }
  const real = realpathSync(abs)
  const stat = statSync(real)
  if (stat.isFile()) {
    const fileName = basename(real)
    if (!MANIFEST_FILES.includes(fileName)) {
      throw new SkinError('invalid_path', '请指定形象包目录，或目录内的 pet-skin.json / pet-manifest.json', 400)
    }
    return { dir: dirname(real), manifestFile: real }
  }
  if (!stat.isDirectory()) {
    throw new SkinError('invalid_path', '指定路径不是有效目录', 400)
  }
  return { dir: real, manifestFile: findManifestFile(real) }
}

export class SkinError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'SkinError'
    this.code = code
    this.status = status
  }
}

/* ------------------------------------------------------------------ *
 * 纯 JS 图片头解析（WebP / PNG / JPEG）
 * ------------------------------------------------------------------ */

/**
 * 探测静图/序列帧尺寸（纯二进制头解析，无额外依赖）。
 * @returns {{ width: number, height: number, format: string } | null}
 */
export function probeImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null

  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
    && buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height, format: 'png' } : null
  }

  // WebP (RIFF....WEBP)
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length >= 26) {
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2F) {
      const bits = buf.readUInt32LE(21)
      const width = (bits & 0x3FFF) + 1
      const height = ((bits >> 14) & 0x3FFF) + 1
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9D && buf[24] === 0x01 && buf[25] === 0x2A) {
      const width = buf.readUInt16LE(26) & 0x3FFF
      const height = buf.readUInt16LE(28) & 0x3FFF
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null
    }
  }

  // JPEG
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    let offset = 2
    while (offset + 4 < buf.length) {
      while (offset < buf.length && buf[offset] !== 0xFF) offset += 1
      while (offset < buf.length && buf[offset] === 0xFF) offset += 1
      if (offset >= buf.length) break
      const marker = buf[offset]
      offset += 1
      if (marker === 0xD9 || marker === 0xDA) break
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue
      if (offset + 2 > buf.length) break
      const segLen = buf.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > buf.length) break
      const isSof = (marker >= 0xC0 && marker <= 0xC3)
        || (marker >= 0xC5 && marker <= 0xC7)
        || (marker >= 0xC9 && marker <= 0xCB)
        || (marker >= 0xCD && marker <= 0xCF)
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3)
        const width = buf.readUInt16BE(offset + 5)
        return width > 0 && height > 0 ? { width, height, format: 'jpeg' } : null
      }
      offset += segLen
    }
  }

  return null
}

export function probeImageFile(filePath) {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UPLOAD_BYTES * 2) return null
    return probeImageBuffer(readFileSync(filePath))
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * 清单读取、目录约定自动扫描、规范化与 extends 合并
 * ------------------------------------------------------------------ */

export function findManifestFile(dir) {
  if (!dir || !existsSync(dir)) return null
  for (const name of MANIFEST_FILES) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function normalizeLoopMode(entry) {
  if (typeof entry?.loopMode === 'string') {
    const mode = entry.loopMode.trim().toLowerCase()
    if (VALID_LOOP_MODES.includes(mode)) return mode
  }
  if (entry?.loop === false) return 'once'
  return 'loop'
}

function normalizePositiveNumber(value, fallback, { min = 0.01, max = 10000 } = {}) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

function normalizeClickZones(raw) {
  const head = normalizePositiveNumber(raw?.head ?? raw?.headRatio, 0.45, { min: 0.05, max: 0.95 })
  const tail = normalizePositiveNumber(raw?.tail ?? raw?.tailRatio, 0.72, { min: 0.05, max: 0.95 })
  return { headRatio: Number(head.toFixed(2)), tailRatio: Number(tail.toFixed(2)) }
}

function normalizeLines(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const key of [...VALID_ACTIONS, 'celebrate']) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim()) {
      out[key] = [val.trim()]
    } else if (Array.isArray(val)) {
      const cleaned = val.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 32)
      if (cleaned.length > 0) out[key] = cleaned
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function clampFrameMsFromEntry(entry, defaultMs = 90) {
  if (entry?.frameMs !== undefined && Number.isFinite(Number(entry.frameMs)) && Number(entry.frameMs) > 0) {
    return Math.max(16, Math.min(5000, Math.round(Number(entry.frameMs))))
  }
  if (entry?.fps !== undefined && Number.isFinite(Number(entry.fps)) && Number(entry.fps) > 0) {
    const fps = Math.max(1, Math.min(60, Number(entry.fps)))
    return Math.max(16, Math.round(1000 / fps))
  }
  return defaultMs
}

function sanitizeStem(fileName) {
  const stem = basename(fileName, extname(fileName))
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/^[^a-zA-Z0-9]+/u, '')
    .slice(0, 48)
  return stem || 'clip'
}

function uniqueClipId(existing, preferred) {
  const base = sanitizeStem(preferred)
  if (!existing.has(base)) return base
  for (let i = 2; i < 999; i += 1) {
    const candidate = `${base.slice(0, 56)}-${i}`
    if (!existing.has(candidate)) return candidate
  }
  return `clip-${Date.now()}`
}

/**
 * 目录内没有 JSON 清单时，按 6 状态 / 4 互动子目录约定自动扫描生成 v5 清单。
 * 兼容旧版外部包的 `disconnected/` 目录或 `disconnected.*` 文件（自动并入 `IDLE`）。
 * 支持子目录内按序列帧文件分组，或单张静图。
 */
export function scanDirectoryAsManifest(dir, { id, name } = {}) {
  const realDir = realpathSync(dir)
  const skinId = id || sanitizeStem(basename(realDir)) || 'custom'
  const clips = {}
  const usedIds = new Set()
  const states = {}
  const actions = {}

  const bindClip = (bucket, key, clipId) => {
    if (!bucket[key]) bucket[key] = []
    if (!bucket[key].includes(clipId)) bucket[key].push(clipId)
  }

  const registerImageFile = (absPath, bucket, key, preferredPrefix) => {
    const rel = relative(realDir, absPath).replace(/\\/gu, '/')
    const info = probeImageFile(absPath)
    if (!info) return null
    const clipId = uniqueClipId(usedIds, preferredPrefix ? `${preferredPrefix}-${sanitizeStem(absPath)}` : sanitizeStem(absPath))
    usedIds.add(clipId)
    clips[clipId] = {
      file: rel,
      width: info.width,
      height: info.height,
      top: 0,
      loopMode: 'loop',
      weight: 1,
      enabled: true,
      scale: 1,
    }
    if (bucket && key) bindClip(bucket, key, clipId)
    return clipId
  }

  const registerSequenceDir = (subDirAbs, bucket, key, preferredPrefix) => {
    const entries = readdirSync(subDirAbs, { withFileTypes: true })
      .filter((e) => !e.isSymbolicLink() && e.isFile() && IMAGE_EXTS.has(extname(e.name).toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    if (entries.length === 0) return null
    const firstAbs = join(subDirAbs, entries[0])
    const info = probeImageFile(firstAbs)
    if (!info) return null
    const relFrames = entries.map((f) => relative(realDir, join(subDirAbs, f)).replace(/\\/gu, '/'))
    const clipId = uniqueClipId(usedIds, preferredPrefix ? `${preferredPrefix}-${sanitizeStem(basename(subDirAbs))}` : sanitizeStem(basename(subDirAbs)))
    usedIds.add(clipId)
    clips[clipId] = {
      file: relFrames[0],
      ...(relFrames.length > 1 ? { frames: relFrames, frameMs: 83 } : {}),
      width: info.width,
      height: info.height,
      top: 0,
      loopMode: 'loop',
      weight: 1,
      enabled: true,
      scale: 1,
    }
    if (bucket && key) bindClip(bucket, key, clipId)
    return clipId
  }

  const topEntries = readdirSync(realDir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))

  for (const entry of topEntries) {
    const abs = join(realDir, entry.name)
    const lower = entry.name.toLowerCase()
    if (entry.isDirectory()) {
      const stateKey = STATE_LOOKUP.get(lower) ?? LEGACY_STATE_ALIASES[lower]
      const actionKey = ACTION_LOOKUP.get(lower)
      if (!stateKey && !actionKey) continue
      const bucket = stateKey ? states : actions
      const key = stateKey ?? actionKey
      const subEntries = readdirSync(abs, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink())
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
      const subDirs = subEntries.filter((e) => e.isDirectory())
      const subImgs = subEntries.filter((e) => e.isFile() && IMAGE_EXTS.has(extname(e.name).toLowerCase()))
      for (const sd of subDirs) {
        registerSequenceDir(join(abs, sd.name), bucket, key, lower)
      }
      if (subImgs.length > 0) {
        const grouped = groupPotentialSequences(subImgs.map((e) => e.name))
        for (const group of grouped) {
          if (group.files.length > 1) {
            const relFrames = group.files.map((f) => relative(realDir, join(abs, f)).replace(/\\/gu, '/'))
            const info = probeImageFile(join(abs, group.files[0]))
            if (!info) continue
            const clipId = uniqueClipId(usedIds, `${lower}-${group.prefix}`)
            usedIds.add(clipId)
            clips[clipId] = {
              file: relFrames[0],
              frames: relFrames,
              frameMs: 83,
              width: info.width,
              height: info.height,
              top: 0,
              loopMode: 'loop',
              weight: 1,
              enabled: true,
              scale: 1,
            }
            bindClip(bucket, key, clipId)
          } else {
            registerImageFile(join(abs, group.files[0]), bucket, key, lower)
          }
        }
      }
    } else if (entry.isFile() && IMAGE_EXTS.has(extname(entry.name).toLowerCase())) {
      const stemLower = basename(entry.name, extname(entry.name)).toLowerCase()
      const stateKey = STATE_LOOKUP.get(stemLower) ?? LEGACY_STATE_ALIASES[stemLower]
      const actionKey = ACTION_LOOKUP.get(stemLower)
      if (stateKey) registerImageFile(abs, states, stateKey, '')
      else if (actionKey) registerImageFile(abs, actions, actionKey, '')
      else registerImageFile(abs, states, PetState.IDLE, '')
    }
  }

  if (!states[PetState.IDLE]?.length) {
    const firstClip = Object.keys(clips)[0]
    if (firstClip) states[PetState.IDLE] = [firstClip]
  }

  const maxW = Math.max(240, ...Object.values(clips).map((c) => c.width || 0))
  const maxH = Math.max(240, ...Object.values(clips).map((c) => c.height || 0))

  return {
    formatVersion: 5,
    id: skinId,
    name: name || skinId,
    renderMode: 'smooth',
    bubbleBand: 84,
    canvas: { width: maxW, height: maxH },
    clips,
    states,
    actions,
    autoScanned: true,
  }
}

function groupPotentialSequences(fileNames) {
  const byPrefix = new Map()
  const singles = []
  for (const fileName of fileNames) {
    const ext = extname(fileName)
    const stem = basename(fileName, ext)
    const match = /^(.+?)[_-](\d{2,4})$/u.exec(stem)
    if (match) {
      const key = `${match[1].toLowerCase()}${ext.toLowerCase()}`
      if (!byPrefix.has(key)) byPrefix.set(key, { prefix: match[1], files: [] })
      byPrefix.get(key).files.push(fileName)
    } else {
      singles.push({ prefix: stem, files: [fileName] })
    }
  }
  const result = []
  for (const group of byPrefix.values()) {
    group.files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    result.push(group)
  }
  result.push(...singles)
  return result
}

function resolveSequenceExt(entry) {
  if (typeof entry.ext === 'string' && entry.ext.trim()) {
    const clean = entry.ext.trim().replace(/^\./u, '').toLowerCase()
    if (IMAGE_EXTS.has(`.${clean}`)) return clean
  }
  if (typeof entry.file === 'string' && entry.file.trim()) {
    const fileExt = extname(entry.file.trim()).toLowerCase()
    if (IMAGE_EXTS.has(fileExt)) return fileExt.slice(1)
  }
  return 'webp'
}

/**
 * 校验单条序列帧 / 静图 clip 定义（包含路径安全与文件存在检查）。
 */
function inspectClip(clipId, entry, dir, { source = 'own' } = {}) {
  const diagnostics = []
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { clip: null, diagnostics: [`动画 ${clipId} 配置不是对象`] }
  }

  let type = 'static'
  let file = typeof entry.file === 'string' ? entry.file.trim() : ''
  let frames = []
  let frameCount = 1
  let measured = null

  if (Array.isArray(entry.frames) && entry.frames.length > 0) {
    type = entry.frames.length > 1 ? 'sequence' : 'static'
    frames = entry.frames.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 512)
    if (!file && frames.length > 0) file = frames[0]
    frameCount = Math.max(1, frames.length)
    let missingCount = 0
    for (const rel of frames) {
      const ext = extname(rel).toLowerCase()
      if (!IMAGE_EXTS.has(ext)) {
        missingCount += 1
        if (missingCount === 1) diagnostics.push(`动画 ${clipId} 帧格式不受支持 (${rel})，仅支持 WebP / PNG / JPG`)
        continue
      }
      try {
        const abs = resolveSafeChildPath(dir, rel, { mustExist: true })
        if (!measured) measured = probeImageFile(abs)
      } catch (err) {
        missingCount += 1
        if (missingCount === 1) diagnostics.push(`动画 ${clipId} 序列帧异常 (${rel}): ${err.message}`)
      }
    }
    if (missingCount > 1) diagnostics.push(`动画 ${clipId} 共有 ${missingCount} 帧缺失或越界`)
  } else if (typeof entry.dir === 'string' && typeof entry.prefix === 'string' && Number(entry.count) > 1) {
    type = 'sequence'
    const count = Math.min(512, Math.trunc(Number(entry.count)))
    const ext = resolveSequenceExt(entry)
    for (let idx = 1; idx <= count; idx += 1) {
      frames.push(`${entry.dir}/${entry.prefix}_${String(idx).padStart(3, '0')}.${ext}`)
    }
    if (!file) file = frames[0]
    frameCount = count
    try {
      const firstAbs = resolveSafeChildPath(dir, frames[0], { mustExist: true })
      measured = probeImageFile(firstAbs)
      if (!measured) diagnostics.push(`动画 ${clipId} 首帧无法解析: ${frames[0]}`)
    } catch (err) {
      diagnostics.push(`动画 ${clipId} 首帧异常: ${err.message}`)
    }
  } else if (file) {
    const ext = extname(file).toLowerCase()
    if (!IMAGE_EXTS.has(ext)) {
      diagnostics.push(`动画 ${clipId} 图片格式不受支持 (${file})，仅支持 WebP / PNG / JPG`)
    } else {
      try {
        const abs = resolveSafeChildPath(dir, file, { mustExist: true })
        measured = probeImageFile(abs)
        if (!measured) diagnostics.push(`动画 ${clipId} 图片无法解析: ${file}`)
      } catch (err) {
        diagnostics.push(`动画 ${clipId} 图片路径异常: ${err.message}`)
      }
    }
  } else {
    diagnostics.push(`动画 ${clipId} 缺少 file 或 frames 序列帧定义`)
  }

  let width = Number(entry.width)
  let height = Number(entry.height)
  if (!(width > 0) || !(height > 0)) {
    if (measured) {
      width = measured.width
      height = measured.height
    } else {
      width = 240
      height = 240
    }
  }

  const hasExplicitTiming = entry.frameMs !== undefined || entry.fps !== undefined
  const frameMs = hasExplicitTiming
    ? clampFrameMsFromEntry(entry, 90)
    : (type === 'sequence' ? 90 : undefined)
  const fps = entry.fps !== undefined
    ? normalizePositiveNumber(entry.fps, 12, { min: 1, max: 60 })
    : (frameMs ? Number((1000 / frameMs).toFixed(1)) : undefined)

  const clip = {
    id: clipId,
    source,
    type,
    file,
    width: Math.round(width),
    height: Math.round(height),
    top: Number.isFinite(Number(entry.top)) && Number(entry.top) >= 0 ? Math.round(Number(entry.top)) : 0,
    scale: normalizePositiveNumber(entry.scale, 1, { min: 0.1, max: 8 }),
    weight: normalizePositiveNumber(entry.weight, 1, { min: 0.01, max: 100 }),
    enabled: entry.enabled !== false,
    loopMode: normalizeLoopMode(entry),
    frameCount,
    ...(frameMs !== undefined ? { frameMs } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(frames.length > 0 ? { frames } : {}),
    ...(entry.dir ? { dir: entry.dir, prefix: entry.prefix, count: Number(entry.count), ext: resolveSequenceExt(entry) } : {}),
    valid: diagnostics.length === 0 && Boolean(file),
  }
  return { clip, diagnostics }
}

/**
 * 读取并校验一个形象包目录（支持 pet-skin.json / pet-manifest.json / 无 JSON 自动扫描）。
 */
export function loadSkinDirectory(dir, {
  id,
  builtin = false,
  source = 'custom',
  resolveBase = null,
  depth = 0,
} = {}) {
  const diagnostics = []
  const realDir = realpathSync(dir)
  const manifestFile = findManifestFile(realDir)

  let raw
  let autoScanned = false
  if (manifestFile) {
    try {
      raw = JSON.parse(readFileSync(manifestFile, 'utf8'))
    } catch (err) {
      return {
        valid: false,
        id: id || basename(realDir),
        name: id || basename(realDir),
        builtin,
        source,
        rootDir: realDir,
        manifestPath: manifestFile,
        diagnostics: [`清单 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`],
        raw: null,
        effective: null,
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        valid: false,
        id: id || basename(realDir),
        name: id || basename(realDir),
        builtin,
        source,
        rootDir: realDir,
        manifestPath: manifestFile,
        diagnostics: ['清单根节点必须是 JSON 对象'],
        raw: null,
        effective: null,
      }
    }
    const ver = raw.formatVersion
    if (ver !== undefined && ver !== 4 && ver !== 5) {
      diagnostics.push(`不支持的 formatVersion=${String(ver)}（仅支持 4 或 5）`)
      return {
        valid: false,
        id: id || basename(realDir),
        name: String(raw.name || id || basename(realDir)),
        builtin,
        source,
        rootDir: realDir,
        manifestPath: manifestFile,
        diagnostics,
        raw,
        effective: null,
      }
    }
  } else {
    raw = scanDirectoryAsManifest(realDir, { id })
    autoScanned = true
  }

  const skinId = id || (typeof raw.id === 'string' && isValidId(raw.id) ? raw.id : sanitizeStem(basename(realDir)))
  const extendsId = typeof raw.extends === 'string' && raw.extends.trim() ? raw.extends.trim() : ''
  let baseLoaded = null
  if (extendsId && depth < 2 && typeof resolveBase === 'function') {
    baseLoaded = resolveBase(extendsId, depth + 1)
    if (!baseLoaded || !baseLoaded.valid) {
      diagnostics.push(`继承的基础形象「${extendsId}」不可用，已忽略 extends`)
      baseLoaded = null
    }
  }

  const ownClips = {}
  for (const [clipId, entry] of Object.entries(raw.clips ?? {})) {
    const inspected = inspectClip(clipId, entry, realDir, { source: builtin ? 'builtin' : 'own' })
    if (inspected.clip) ownClips[clipId] = inspected.clip
    diagnostics.push(...inspected.diagnostics)
  }

  const mergedClips = {
    ...(baseLoaded?.effective?.clips
      ? Object.fromEntries(Object.entries(baseLoaded.effective.clips).map(([k, v]) => [k, { ...v, inherited: true }]))
      : {}),
    ...Object.fromEntries(Object.entries(ownClips).map(([k, v]) => [k, { ...v, inherited: false }])),
  }

  const mergeTable = (keys, ownTable, baseTable) => {
    const out = {}
    const inheritedKeys = {}
    for (const key of keys) {
      const ownList = Array.isArray(ownTable?.[key])
        ? ownTable[key].filter((clipId) => Boolean(mergedClips[clipId]))
        : []
      if (ownList.length > 0) {
        out[key] = [...new Set(ownList)]
        inheritedKeys[key] = false
      } else if (Array.isArray(baseTable?.[key]) && baseTable[key].length > 0) {
        out[key] = baseTable[key].filter((clipId) => Boolean(mergedClips[clipId]))
        inheritedKeys[key] = true
      } else {
        out[key] = []
        inheritedKeys[key] = false
      }
    }
    return { table: out, inheritedKeys }
  }

  // 兼容旧版外部形象包里残留的 DISCONNECTED 状态键：自动并入 IDLE，不报错不丢图
  const normalizedOwnStates = raw.states && typeof raw.states === 'object' && !Array.isArray(raw.states)
    ? { ...raw.states }
    : raw.states
  const legacyIdleClips = []
  if (normalizedOwnStates && typeof normalizedOwnStates === 'object') {
    for (const [rawKey, rawList] of Object.entries(normalizedOwnStates)) {
      const alias = LEGACY_STATE_ALIASES[rawKey.toLowerCase()]
      if (!alias) continue
      if (Array.isArray(rawList)) {
        for (const clipId of rawList) {
          if (mergedClips[clipId] && !legacyIdleClips.includes(clipId)) legacyIdleClips.push(clipId)
        }
      }
      delete normalizedOwnStates[rawKey]
    }
  }

  const mergedStates = mergeTable(VALID_STATES, normalizedOwnStates, baseLoaded?.effective?.states)
  if (legacyIdleClips.length > 0) {
    const existingIdle = mergedStates.table[PetState.IDLE] ?? []
    mergedStates.table[PetState.IDLE] = [...new Set([...existingIdle, ...legacyIdleClips])]
    mergedStates.inheritedKeys[PetState.IDLE] = false
  }
  const mergedActions = mergeTable(VALID_ACTIONS, raw.actions, baseLoaded?.effective?.actions)

  const renderMode = VALID_RENDER_MODES.includes(raw.renderMode)
    ? raw.renderMode
    : (baseLoaded?.effective?.renderMode ?? 'smooth')
  const bubbleBand = Number.isFinite(Number(raw.bubbleBand)) && Number(raw.bubbleBand) >= 34
    ? Math.round(Number(raw.bubbleBand))
    : (baseLoaded?.effective?.bubbleBand ?? 84)
  const defaultScale = raw.defaultScale !== undefined && Number.isFinite(Number(raw.defaultScale))
    ? Math.min(2, Math.max(0.15, Number(Number(raw.defaultScale).toFixed(2))))
    : baseLoaded?.effective?.defaultScale
  const clickZones = raw.clickZones
    ? normalizeClickZones(raw.clickZones)
    : (baseLoaded?.effective?.clickZones ?? { headRatio: 0.45, tailRatio: 0.72 })
  const lines = normalizeLines(raw.lines) ?? baseLoaded?.effective?.lines
  const selfName = typeof raw.selfName === 'string' && raw.selfName.trim()
    ? raw.selfName.trim().slice(0, 32)
    : (baseLoaded?.effective?.selfName ?? '')

  const validClips = Object.values(mergedClips).filter((c) => c.valid)
  const canvasWidth = Number(raw.canvas?.width) > 0
    ? Math.round(Number(raw.canvas.width))
    : Math.max(240, baseLoaded?.effective?.canvas?.width ?? 0, ...validClips.map((c) => Math.round(c.width * c.scale)))
  const canvasHeight = Number(raw.canvas?.height) > 0
    ? Math.round(Number(raw.canvas.height))
    : Math.max(240, baseLoaded?.effective?.canvas?.height ?? 0, ...validClips.map((c) => Math.round(c.height * c.scale)))

  const valid = validClips.length > 0
  if (!valid) {
    diagnostics.push('形象包没有任何可解码的有效序列帧或静图素材')
  }

  const previewClipId = mergedStates.table[PetState.IDLE]?.find((cid) => mergedClips[cid]?.valid)
    ?? validClips[0]?.id
    ?? null
  const previewClip = previewClipId ? mergedClips[previewClipId] : null

  const effective = {
    formatVersion: raw.formatVersion ?? 5,
    id: skinId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : (builtin ? '内置默认（鲸鱼娘）' : skinId),
    author: typeof raw.author === 'string' ? raw.author.trim().slice(0, 64) : (builtin ? 'Sutera-Diffusus' : ''),
    description: typeof raw.description === 'string'
      ? raw.description.trim().slice(0, 240)
      : (builtin ? '内置默认宠物形象包（88 段序列帧微动作，永久兜底不可删除）' : ''),
    selfName,
    extends: extendsId,
    renderMode,
    bubbleBand,
    ...(defaultScale !== undefined ? { defaultScale } : {}),
    clickZones,
    ...(lines ? { lines } : {}),
    canvas: { width: canvasWidth, height: canvasHeight },
    clips: mergedClips,
    states: mergedStates.table,
    actions: mergedActions.table,
    inheritedStates: mergedStates.inheritedKeys,
    inheritedActions: mergedActions.inheritedKeys,
    autoScanned,
    previewClip: previewClip ? { id: previewClip.id, file: previewClip.file, source: previewClip.source } : null,
  }

  return {
    valid,
    id: skinId,
    name: effective.name,
    builtin,
    editable: !builtin && source === 'custom',
    source,
    rootDir: realDir,
    manifestPath: manifestFile ?? realDir,
    diagnostics,
    raw,
    effective,
  }
}

/* ------------------------------------------------------------------ *
 * 原子写入 JSON 与安全文件复制
 * ------------------------------------------------------------------ */

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, filePath)
}

function copyDirectorySafely(srcDir, dstDir, {
  maxFiles = 600,
  maxBytes = 120 * 1024 * 1024,
  allowedExts = new Set([...IMAGE_EXTS, '.json']),
} = {}) {
  const realSrc = realpathSync(srcDir)
  let filesCopied = 0
  let bytesCopied = 0

  const walk = (currentSrc, currentDst) => {
    mkdirSync(currentDst, { recursive: true })
    for (const entry of readdirSync(currentSrc, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const from = join(currentSrc, entry.name)
      const to = join(currentDst, entry.name)
      if (entry.isDirectory()) {
        walk(from, to)
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase()
        if (!allowedExts.has(ext)) continue
        const stat = statSync(from)
        filesCopied += 1
        bytesCopied += stat.size
        if (filesCopied > maxFiles) {
          throw new SkinError('import_limit', `导入目录文件数量超过上限（${maxFiles} 个）`, 400)
        }
        if (bytesCopied > maxBytes) {
          throw new SkinError('import_limit', `导入目录素材总大小超过上限（${Math.round(maxBytes / 1024 / 1024)} MB）`, 400)
        }
        copyFileSync(from, to)
      }
    }
  }

  walk(realSrc, dstDir)
  return { filesCopied, bytesCopied }
}

function decodeBase64Payload(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new SkinError('invalid_upload', '上传内容为空', 400)
  }
  const stripped = raw.replace(/^data:[^;]+;base64,/iu, '').replace(/\s+/gu, '')
  const buf = Buffer.from(stripped, 'base64')
  if (buf.length === 0) throw new SkinError('invalid_upload', '上传文件数据解码为空', 400)
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new SkinError('payload_too_large', `单个文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB 上限`, 413)
  }
  return buf
}

/* ------------------------------------------------------------------ *
 * 形象包管理器（核心门面）
 * ------------------------------------------------------------------ */

export function createSkinManager({
  skinsDir,
  builtinRoot = defaultBuiltinRoot(),
  env = process.env,
  logger = console,
} = {}) {
  const resolveSkinsDir = () => (skinsDir ? resolve(skinsDir) : defaultSkinsDir(env))
  const rawBuiltinRoot = resolve(builtinRoot)
  const resolvedBuiltinRoot = existsSync(rawBuiltinRoot) ? realpathSync(rawBuiltinRoot) : rawBuiltinRoot
  const builtinManifestPath = () => findManifestFile(resolvedBuiltinRoot) ?? join(resolvedBuiltinRoot, 'pet-manifest.json')

  const loadBuiltin = () => loadSkinDirectory(resolvedBuiltinRoot, {
    id: BUILTIN_SKIN_ID,
    builtin: true,
    source: 'builtin',
  })

  const loadById = (id, depth = 0) => {
    if (id === BUILTIN_SKIN_ID) return loadBuiltin()
    if (!isValidId(id)) return null
    const root = resolveSkinsDir()
    if (!existsSync(root)) return null
    let targetDir
    try {
      targetDir = resolveSafeChildPath(root, id, { mustExist: true })
    } catch {
      return null
    }
    let stat
    try {
      stat = lstatSync(targetDir)
    } catch {
      return null
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    return loadSkinDirectory(targetDir, {
      id,
      builtin: false,
      source: 'custom',
      resolveBase: (baseId, nextDepth) => loadById(baseId, nextDepth),
      depth,
    })
  }

  const summarize = (loaded) => {
    const eff = loaded.effective
    const stateCounts = Object.fromEntries(
      VALID_STATES.map((s) => [s, eff?.states?.[s]?.length ?? 0]),
    )
    const actionCounts = Object.fromEntries(
      VALID_ACTIONS.map((a) => [a, eff?.actions?.[a]?.length ?? 0]),
    )
    return {
      id: loaded.id,
      name: loaded.name,
      author: eff?.author ?? '',
      description: eff?.description ?? '',
      selfName: eff?.selfName ?? '',
      extends: eff?.extends ?? '',
      builtin: loaded.builtin,
      editable: loaded.editable,
      source: loaded.source,
      renderMode: eff?.renderMode ?? 'smooth',
      bubbleBand: eff?.bubbleBand ?? 84,
      defaultScale: eff?.defaultScale,
      clipCount: Object.keys(eff?.clips ?? {}).length,
      ownClipCount: Object.values(eff?.clips ?? {}).filter((c) => !c.inherited).length,
      stateCounts,
      actionCounts,
      previewClip: eff?.previewClip ?? null,
      autoScanned: Boolean(eff?.autoScanned),
      valid: loaded.valid,
      diagnostics: loaded.diagnostics,
    }
  }

  const listSkins = () => {
    const list = [summarize(loadBuiltin())]
    const root = resolveSkinsDir()
    if (existsSync(root)) {
      const entries = readdirSync(root, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink() && e.isDirectory() && isValidId(e.name) && e.name !== BUILTIN_SKIN_ID)
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const loaded = loadById(entry.name)
        if (loaded) list.push(summarize(loaded))
      }
    }
    return list
  }

  /**
   * 按优先级解析当前生效的形象包：
   *   1. DSH_ASSISTANT_ASSET_ROOT（最高优先级）
   *   2. settings.skinPath（外部目录）
   *   3. settings.skin（内置或自定义形象 ID）
   *   4. 任何步骤失败自动回退 builtin 并记录诊断。
   */
  const resolveActiveSkin = (settingsValue = {}) => {
    const fallbackPath = builtinManifestPath()
    const envRoot = typeof env.DSH_ASSISTANT_ASSET_ROOT === 'string' ? env.DSH_ASSISTANT_ASSET_ROOT.trim() : ''
    if (envRoot) {
      try {
        const { dir } = resolveExternalSkinDir(envRoot)
        const loaded = loadSkinDirectory(dir, {
          id: dir === resolvedBuiltinRoot ? BUILTIN_SKIN_ID : ENV_SKIN_ID,
          builtin: dir === resolvedBuiltinRoot,
          source: 'env',
          resolveBase: (baseId, nextDepth) => loadById(baseId, nextDepth),
        })
        if (loaded.valid) {
          return {
            ...loaded,
            requestedId: loaded.id,
            resolutionSource: 'env',
            fallbackManifestPath: fallbackPath,
            lines: loaded.effective?.lines,
            selfName: loaded.effective?.selfName || '',
            fellBack: false,
          }
        }
        logger?.warn?.(`dsh-assistant: DSH_ASSISTANT_ASSET_ROOT (${envRoot}) 无有效素材（${loaded.diagnostics.join('; ')}），已回退内置形象`)
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 无法读取 DSH_ASSISTANT_ASSET_ROOT (${envRoot}): ${err.message}，已回退内置形象`)
      }
    }

    const skinPath = typeof settingsValue?.skinPath === 'string' ? settingsValue.skinPath.trim() : ''
    if (skinPath) {
      try {
        const { dir } = resolveExternalSkinDir(skinPath)
        const loaded = loadSkinDirectory(dir, {
          id: EXTERNAL_SKIN_ID,
          builtin: false,
          source: 'skinPath',
          resolveBase: (baseId, nextDepth) => loadById(baseId, nextDepth),
        })
        if (loaded.valid) {
          return {
            ...loaded,
            requestedId: EXTERNAL_SKIN_ID,
            resolutionSource: 'skinPath',
            fallbackManifestPath: fallbackPath,
            lines: loaded.effective?.lines,
            selfName: loaded.effective?.selfName || '',
            fellBack: false,
          }
        }
        const reason = `外部形象目录 ${skinPath} 校验未通过（${loaded.diagnostics.join('; ')}），已回退内置形象`
        logger?.warn?.(`dsh-assistant: ${reason}`)
        const fallback = loadBuiltin()
        return {
          ...fallback,
          requestedId: EXTERNAL_SKIN_ID,
          resolutionSource: 'fallback',
          fallbackManifestPath: fallbackPath,
          lines: fallback.effective?.lines,
          selfName: fallback.effective?.selfName || '',
          fellBack: true,
          diagnostics: [reason, ...fallback.diagnostics],
        }
      } catch (err) {
        const reason = `外部形象目录 ${skinPath} 不可用（${err.message}），已回退内置形象`
        logger?.warn?.(`dsh-assistant: ${reason}`)
        const fallback = loadBuiltin()
        return {
          ...fallback,
          requestedId: EXTERNAL_SKIN_ID,
          resolutionSource: 'fallback',
          fallbackManifestPath: fallbackPath,
          lines: fallback.effective?.lines,
          selfName: fallback.effective?.selfName || '',
          fellBack: true,
          diagnostics: [reason, ...fallback.diagnostics],
        }
      }
    }

    const requested = typeof settingsValue?.skin === 'string' && settingsValue.skin.trim()
      ? settingsValue.skin.trim()
      : BUILTIN_SKIN_ID

    if (requested !== BUILTIN_SKIN_ID) {
      const loaded = loadById(requested)
      if (loaded?.valid) {
        return {
          ...loaded,
          requestedId: requested,
          resolutionSource: 'skin',
          fallbackManifestPath: fallbackPath,
          lines: loaded.effective?.lines,
          selfName: loaded.effective?.selfName || '',
          fellBack: false,
        }
      }
      const reason = loaded
        ? `自定义形象「${requested}」无有效素材（${loaded.diagnostics.join('; ')}），已回退内置形象`
        : `自定义形象「${requested}」不存在，已回退内置形象`
      logger?.warn?.(`dsh-assistant: ${reason}`)
      const fallback = loadBuiltin()
      return {
        ...fallback,
        requestedId: requested,
        resolutionSource: 'fallback',
        fallbackManifestPath: fallbackPath,
        lines: fallback.effective?.lines,
        selfName: fallback.effective?.selfName || '',
        fellBack: true,
        diagnostics: [reason, ...fallback.diagnostics],
      }
    }

    const builtin = loadBuiltin()
    return {
      ...builtin,
      requestedId: BUILTIN_SKIN_ID,
      resolutionSource: 'skin',
      fallbackManifestPath: fallbackPath,
      lines: builtin.effective?.lines,
      selfName: builtin.effective?.selfName || '',
      fellBack: false,
    }
  }

  const getSkinDetail = (skinId) => {
    const loaded = loadById(skinId)
    if (!loaded) throw new SkinError('not_found', `找不到形象「${skinId}」`, 404)
    return {
      ...summarize(loaded),
      rootDir: loaded.rootDir,
      manifestPath: loaded.manifestPath,
      clickZones: loaded.effective?.clickZones ?? { headRatio: 0.45, tailRatio: 0.72 },
      lines: loaded.effective?.lines ?? {},
      canvas: loaded.effective?.canvas ?? { width: 549, height: 400 },
      clips: loaded.effective?.clips ?? {},
      states: loaded.effective?.states ?? {},
      actions: loaded.effective?.actions ?? {},
      inheritedStates: loaded.effective?.inheritedStates ?? {},
      inheritedActions: loaded.effective?.inheritedActions ?? {},
      raw: loaded.raw,
    }
  }

  const createSkin = ({
    id,
    name,
    author = '',
    description = '',
    selfName = '',
    extends: extendsId = BUILTIN_SKIN_ID,
    renderMode = 'smooth',
    bubbleBand = 84,
    defaultScale,
    clickZones,
    lines,
  } = {}) => {
    const skinId = assertWritableSkinId(id)
    const root = resolveSkinsDir()
    mkdirSync(root, { recursive: true })
    const skinDir = resolveSafeChildPath(root, skinId)
    if (existsSync(skinDir)) {
      throw new SkinError('already_exists', `形象「${skinId}」已存在`, 409)
    }
    const manifest = {
      formatVersion: 5,
      id: skinId,
      name: String(name || skinId).trim().slice(0, 64) || skinId,
      ...(author ? { author: String(author).trim().slice(0, 64) } : {}),
      ...(description ? { description: String(description).trim().slice(0, 240) } : {}),
      ...(selfName ? { selfName: String(selfName).trim().slice(0, 32) } : {}),
      ...(extendsId === BUILTIN_SKIN_ID || (extendsId && loadById(extendsId)) ? { extends: extendsId } : {}),
      renderMode: VALID_RENDER_MODES.includes(renderMode) ? renderMode : 'smooth',
      bubbleBand: Math.max(34, Math.min(200, Math.round(Number(bubbleBand) || 84))),
      ...(defaultScale !== undefined && Number.isFinite(Number(defaultScale))
        ? { defaultScale: Math.min(2, Math.max(0.15, Number(Number(defaultScale).toFixed(2)))) }
        : {}),
      ...(clickZones ? { clickZones: normalizeClickZones(clickZones) } : {}),
      ...(normalizeLines(lines) ? { lines: normalizeLines(lines) } : {}),
      clips: {},
      states: {},
      actions: {},
    }
    mkdirSync(join(skinDir, 'clips'), { recursive: true })
    writeJsonAtomic(join(skinDir, 'pet-skin.json'), manifest)
    return getSkinDetail(skinId)
  }

  const cloneSkin = ({ sourceId = BUILTIN_SKIN_ID, id, name } = {}) => {
    const targetId = assertWritableSkinId(id)
    const source = loadById(sourceId)
    if (!source) throw new SkinError('not_found', `源形象「${sourceId}」不存在`, 404)
    const root = resolveSkinsDir()
    mkdirSync(root, { recursive: true })
    const dstDir = resolveSafeChildPath(root, targetId)
    if (existsSync(dstDir)) throw new SkinError('already_exists', `形象「${targetId}」已存在`, 409)

    if (source.builtin) {
      return createSkin({
        id: targetId,
        name: String(name || `${source.name} 副本`).trim().slice(0, 64),
        description: '基于内置形象克隆，可在下方替换任意状态或互动的序列帧动画',
        extends: BUILTIN_SKIN_ID,
        renderMode: source.effective?.renderMode ?? 'smooth',
        bubbleBand: source.effective?.bubbleBand ?? 84,
      })
    }

    mkdirSync(dstDir, { recursive: true })
    try {
      copyDirectorySafely(source.rootDir, dstDir)
      const baseManifest = source.raw && typeof source.raw === 'object'
        ? { ...source.raw }
        : scanDirectoryAsManifest(dstDir, { id: targetId })
      baseManifest.formatVersion = 5
      baseManifest.id = targetId
      baseManifest.name = String(name || `${source.name} 副本`).trim().slice(0, 64)
      delete baseManifest.autoScanned
      writeJsonAtomic(join(dstDir, 'pet-skin.json'), baseManifest)
      return getSkinDetail(targetId)
    } catch (err) {
      try {
        rmSync(dstDir, { recursive: true, force: true })
      } catch (cleanupErr) {
        logger?.debug?.(`dsh-assistant: 操作失败回滚清理目录异常: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
      }
      throw err
    }
  }

  const importSkinDirectory = ({ sourcePath, id, name } = {}) => {
    const { dir: srcDir } = resolveExternalSkinDir(sourcePath)
    const suggestedId = id || sanitizeStem(basename(srcDir))
    const targetId = assertWritableSkinId(suggestedId)
    const root = resolveSkinsDir()
    mkdirSync(root, { recursive: true })
    const dstDir = resolveSafeChildPath(root, targetId)
    if (existsSync(dstDir)) throw new SkinError('already_exists', `形象「${targetId}」已存在`, 409)

    mkdirSync(dstDir, { recursive: true })
    try {
      const copied = copyDirectorySafely(srcDir, dstDir)
      const existingManifest = findManifestFile(dstDir)
      let manifest
      if (existingManifest) {
        manifest = JSON.parse(readFileSync(existingManifest, 'utf8'))
        manifest.formatVersion = manifest.formatVersion === 4 ? 4 : 5
        manifest.id = targetId
        if (name) manifest.name = String(name).trim().slice(0, 64)
      } else {
        manifest = scanDirectoryAsManifest(dstDir, { id: targetId, name: name || targetId })
        delete manifest.autoScanned
      }
      writeJsonAtomic(join(dstDir, 'pet-skin.json'), manifest)
      const detail = getSkinDetail(targetId)
      if (!detail.valid) {
        throw new SkinError('empty_skin', `导入目录中没有检测到可用 WebP/PNG/JPG 序列帧或静图（${detail.diagnostics.join('；')}）`, 400)
      }
      return { ...detail, importedFiles: copied.filesCopied }
    } catch (err) {
      try {
        rmSync(dstDir, { recursive: true, force: true })
      } catch (cleanupErr) {
        logger?.debug?.(`dsh-assistant: 操作失败回滚清理目录异常: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
      }
      throw err
    }
  }

  const ensureEditableSkinRaw = (skinId) => {
    assertWritableSkinId(skinId)
    const loaded = loadById(skinId)
    if (!loaded) throw new SkinError('not_found', `自定义形象「${skinId}」不存在`, 404)
    const manifestPath = join(loaded.rootDir, 'pet-skin.json')
    const raw = loaded.raw && typeof loaded.raw === 'object'
      ? structuredClone(loaded.raw)
      : { formatVersion: 5, id: skinId, name: skinId, clips: {}, states: {}, actions: {} }
    delete raw.autoScanned
    raw.formatVersion = 5
    raw.id = skinId
    raw.clips = raw.clips && typeof raw.clips === 'object' ? raw.clips : {}
    raw.states = raw.states && typeof raw.states === 'object' ? raw.states : {}
    raw.actions = raw.actions && typeof raw.actions === 'object' ? raw.actions : {}
    return { loaded, manifestPath, raw }
  }

  const updateSkin = (skinId, patch = {}) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new SkinError('invalid_patch', '更新数据必须是 JSON 对象', 400)
    }
    const { manifestPath, raw } = ensureEditableSkinRaw(skinId)

    if (patch.name !== undefined) raw.name = String(patch.name ?? '').trim().slice(0, 64) || skinId
    if (patch.author !== undefined) raw.author = String(patch.author ?? '').trim().slice(0, 64)
    if (patch.description !== undefined) raw.description = String(patch.description ?? '').trim().slice(0, 240)
    if (patch.selfName !== undefined) {
      const sn = String(patch.selfName ?? '').trim().slice(0, 32)
      if (sn) raw.selfName = sn
      else delete raw.selfName
    }
    if (patch.extends !== undefined) {
      const ext = String(patch.extends ?? '').trim()
      if (!ext) delete raw.extends
      else if (ext === BUILTIN_SKIN_ID || (ext !== skinId && loadById(ext))) raw.extends = ext
      else throw new SkinError('invalid_extends', `无效的继承目标「${ext}」`, 400)
    }
    if (patch.renderMode !== undefined) {
      if (!VALID_RENDER_MODES.includes(patch.renderMode)) {
        throw new SkinError('invalid_render_mode', `不支持的渲染模式: ${String(patch.renderMode)}`, 400)
      }
      raw.renderMode = patch.renderMode
    }
    if (patch.bubbleBand !== undefined) {
      raw.bubbleBand = Math.max(34, Math.min(200, Math.round(Number(patch.bubbleBand) || 84)))
    }
    if (patch.defaultScale !== undefined) {
      if (patch.defaultScale === null || patch.defaultScale === '') {
        delete raw.defaultScale
      } else {
        const num = Number(patch.defaultScale)
        if (Number.isFinite(num)) raw.defaultScale = Math.min(2, Math.max(0.15, Number(num.toFixed(2))))
      }
    }
    if (patch.clickZones !== undefined) {
      raw.clickZones = normalizeClickZones(patch.clickZones)
    }
    if (patch.lines !== undefined) {
      const normalized = normalizeLines(patch.lines)
      if (normalized) raw.lines = normalized
      else delete raw.lines
    }

    if (patch.clips && typeof patch.clips === 'object' && !Array.isArray(patch.clips)) {
      for (const [clipId, clipPatch] of Object.entries(patch.clips)) {
        assertValidClipId(clipId)
        if (!clipPatch || typeof clipPatch !== 'object') continue
        const existing = raw.clips[clipId]
        if (!existing) continue
        const next = { ...existing }
        if (clipPatch.frameMs !== undefined) {
          if (clipPatch.frameMs === null || clipPatch.frameMs === '') delete next.frameMs
          else next.frameMs = Math.max(16, Math.min(5000, Math.round(Number(clipPatch.frameMs))))
        }
        if (clipPatch.fps !== undefined) {
          if (clipPatch.fps === null || clipPatch.fps === '') {
            delete next.fps
          } else {
            const fps = normalizePositiveNumber(clipPatch.fps, 12, { min: 1, max: 60 })
            next.fps = Number(fps.toFixed(1))
            next.frameMs = Math.max(16, Math.round(1000 / fps))
          }
        }
        if (clipPatch.loopMode !== undefined) {
          if (!VALID_LOOP_MODES.includes(clipPatch.loopMode)) {
            throw new SkinError('invalid_loop_mode', `不支持的循环模式: ${String(clipPatch.loopMode)}`, 400)
          }
          next.loopMode = clipPatch.loopMode
          next.loop = clipPatch.loopMode !== 'once'
        }
        if (clipPatch.weight !== undefined) {
          next.weight = Number(normalizePositiveNumber(clipPatch.weight, 1, { min: 0.01, max: 100 }).toFixed(2))
        }
        if (clipPatch.enabled !== undefined) {
          next.enabled = clipPatch.enabled !== false
        }
        if (clipPatch.scale !== undefined) {
          next.scale = Number(normalizePositiveNumber(clipPatch.scale, 1, { min: 0.1, max: 8 }).toFixed(2))
        }
        if (clipPatch.top !== undefined) {
          const topNum = Number(clipPatch.top)
          if (Number.isFinite(topNum) && topNum >= 0) next.top = Math.round(topNum)
        }
        raw.clips[clipId] = next
      }
    }

    if (patch.states && typeof patch.states === 'object' && !Array.isArray(patch.states)) {
      for (const [state, list] of Object.entries(patch.states)) {
        if (!VALID_STATES.includes(state)) throw new SkinError('invalid_state', `未知状态: ${state}`, 400)
        if (list === null) {
          delete raw.states[state]
        } else if (Array.isArray(list)) {
          raw.states[state] = [...new Set(list.map((c) => String(c ?? '').trim()).filter(Boolean))]
        }
      }
    }
    if (patch.actions && typeof patch.actions === 'object' && !Array.isArray(patch.actions)) {
      for (const [action, list] of Object.entries(patch.actions)) {
        if (!VALID_ACTIONS.includes(action)) throw new SkinError('invalid_action', `未知动作: ${action}`, 400)
        if (list === null) {
          delete raw.actions[action]
        } else if (Array.isArray(list)) {
          raw.actions[action] = [...new Set(list.map((c) => String(c ?? '').trim()).filter(Boolean))]
        }
      }
    }

    writeJsonAtomic(manifestPath, raw)
    return getSkinDetail(skinId)
  }

  /**
   * 上传新序列帧或单帧静图到自定义形象（支持 .webp / .png / .jpg / .jpeg）。
   */
  const uploadClip = async (skinId, payload = {}) => {
    const { loaded, manifestPath, raw } = ensureEditableSkinRaw(skinId)
    const filesInput = Array.isArray(payload.files) && payload.files.length > 0
      ? payload.files
      : (payload.data ? [{ filename: payload.filename || 'clip.png', data: payload.data }] : [])
    if (filesInput.length === 0) {
      throw new SkinError('invalid_upload', '请至少选择一张序列帧或静图文件（WebP / PNG / JPG）', 400)
    }
    if (filesInput.length > 240) {
      throw new SkinError('too_many_files', '单次最多上传 240 帧序列图', 400)
    }

    const orderedFiles = filesInput.length > 1 && payload.preserveOrder !== true
      ? [...filesInput].sort((a, b) => String(a?.filename ?? '').localeCompare(String(b?.filename ?? ''), undefined, { numeric: true, sensitivity: 'base' }))
      : filesInput

    const firstName = String(orderedFiles[0]?.filename || 'clip.png')
    const existingSet = new Set(Object.keys(raw.clips))
    const clipId = payload.clipId
      ? assertValidClipId(String(payload.clipId).trim())
      : uniqueClipId(existingSet, sanitizeStem(firstName))

    const clipDirRel = `clips/${clipId}`
    const clipDirAbs = resolveSafeChildPath(loaded.rootDir, clipDirRel)
    const loopMode = VALID_LOOP_MODES.includes(payload.loopMode) ? payload.loopMode : 'loop'
    const weight = Number(normalizePositiveNumber(payload.weight, 1, { min: 0.01, max: 100 }).toFixed(2))
    const scale = Number(normalizePositiveNumber(payload.scale, 1, { min: 0.1, max: 8 }).toFixed(2))
    const top = Number.isFinite(Number(payload.top)) && Number(payload.top) >= 0 ? Math.round(Number(payload.top)) : 0
    const explicitFps = payload.fps !== undefined && payload.fps !== '' && Number.isFinite(Number(payload.fps))
      ? normalizePositiveNumber(payload.fps, 12, { min: 1, max: 60 })
      : undefined
    const explicitFrameMs = payload.frameMs !== undefined && payload.frameMs !== '' && Number.isFinite(Number(payload.frameMs))
      ? Math.max(16, Math.min(5000, Math.round(Number(payload.frameMs))))
      : (explicitFps !== undefined ? Math.max(16, Math.round(1000 / explicitFps)) : undefined)

    const decodedFrames = []
    let totalBytes = 0
    for (let i = 0; i < orderedFiles.length; i += 1) {
      const f = orderedFiles[i]
      const ext = extname(String(f?.filename || '')).toLowerCase()
      if (!IMAGE_EXTS.has(ext)) {
        throw new SkinError(
          'unsupported_format',
          `文件「${String(f?.filename || `#${i + 1}`)}」格式不受支持，仅支持 WebP / PNG / JPG 序列帧或静图`,
          400,
        )
      }
      const buf = decodeBase64Payload(f.data)
      totalBytes += buf.length
      if (totalBytes > MAX_UPLOAD_BYTES) {
        throw new SkinError('payload_too_large', '序列帧总大小超过 25 MB 上限', 413)
      }
      const info = probeImageBuffer(buf)
      if (!info) {
        throw new SkinError('invalid_image', `第 ${i + 1} 张图片（${String(f?.filename || '')}）文件损坏或格式无效`, 400)
      }
      decodedFrames.push({ ext, buf, info })
    }

    if (existsSync(clipDirAbs)) rmSync(clipDirAbs, { recursive: true, force: true })
    mkdirSync(clipDirAbs, { recursive: true })

    let clipEntry
    if (decodedFrames.length > 1) {
      const savedFrames = []
      for (let i = 0; i < decodedFrames.length; i += 1) {
        const { ext, buf } = decodedFrames[i]
        const outRel = `${clipDirRel}/${clipId}_${String(i + 1).padStart(3, '0')}${ext}`
        writeFileSync(resolveSafeChildPath(loaded.rootDir, outRel), buf)
        savedFrames.push(outRel)
      }
      const frameMs = explicitFrameMs ?? 83
      clipEntry = {
        file: savedFrames[0],
        frames: savedFrames,
        width: decodedFrames[0].info.width,
        height: decodedFrames[0].info.height,
        top,
        frameMs,
        fps: explicitFps ?? Number((1000 / frameMs).toFixed(1)),
        loopMode,
        loop: loopMode !== 'once',
        weight,
        scale,
        enabled: true,
      }
    } else {
      const { ext, buf, info } = decodedFrames[0]
      const outRel = `${clipDirRel}/${clipId}${ext}`
      writeFileSync(resolveSafeChildPath(loaded.rootDir, outRel), buf)
      clipEntry = {
        file: outRel,
        width: info.width,
        height: info.height,
        top,
        ...(explicitFrameMs !== undefined ? { frameMs: explicitFrameMs } : {}),
        ...(explicitFps !== undefined ? { fps: Number(explicitFps.toFixed(1)) } : {}),
        loopMode,
        loop: loopMode !== 'once',
        weight,
        scale,
        enabled: true,
      }
    }

    raw.clips[clipId] = clipEntry

    const targetType = String(payload.targetType || '').trim()
    const targetKey = String(payload.targetKey || '').trim()
    if (targetType === 'state' && VALID_STATES.includes(targetKey)) {
      const list = Array.isArray(raw.states[targetKey]) ? raw.states[targetKey] : []
      if (!list.includes(clipId)) raw.states[targetKey] = [...list, clipId]
    } else if (targetType === 'action' && VALID_ACTIONS.includes(targetKey)) {
      const list = Array.isArray(raw.actions[targetKey]) ? raw.actions[targetKey] : []
      if (!list.includes(clipId)) raw.actions[targetKey] = [...list, clipId]
    }

    writeJsonAtomic(manifestPath, raw)
    return { clipId, detail: getSkinDetail(skinId) }
  }

  const deleteClip = (skinId, clipId) => {
    assertValidClipId(clipId)
    const { loaded, manifestPath, raw } = ensureEditableSkinRaw(skinId)
    if (!raw.clips[clipId]) throw new SkinError('not_found', `找不到动画「${clipId}」`, 404)

    delete raw.clips[clipId]
    for (const state of Object.keys(raw.states)) {
      if (Array.isArray(raw.states[state])) {
        raw.states[state] = raw.states[state].filter((id) => id !== clipId)
        if (raw.states[state].length === 0) delete raw.states[state]
      }
    }
    for (const action of Object.keys(raw.actions)) {
      if (Array.isArray(raw.actions[action])) {
        raw.actions[action] = raw.actions[action].filter((id) => id !== clipId)
        if (raw.actions[action].length === 0) delete raw.actions[action]
      }
    }

    try {
      const managedDir = resolveSafeChildPath(loaded.rootDir, `clips/${clipId}`)
      if (existsSync(managedDir)) rmSync(managedDir, { recursive: true, force: true })
    } catch (cleanupErr) {
      logger?.debug?.(`dsh-assistant: 清理动画目录 ${clipId} 跳过: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
    }

    writeJsonAtomic(manifestPath, raw)
    return getSkinDetail(skinId)
  }

  const deleteSkin = (skinId) => {
    assertWritableSkinId(skinId)
    const root = resolveSkinsDir()
    const dir = resolveSafeChildPath(root, skinId, { mustExist: true })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new SkinError('invalid_path', '目标不是有效的自定义形象目录', 400)
    }
    rmSync(dir, { recursive: true, force: true })
    return { deleted: skinId }
  }

  const readAssetFile = (skinId, relPath, { source = 'own' } = {}) => {
    let baseDir
    if (skinId === BUILTIN_SKIN_ID || source === 'builtin') {
      baseDir = resolvedBuiltinRoot
    } else {
      const loaded = loadById(skinId)
      if (!loaded) throw new SkinError('not_found', `找不到形象「${skinId}」`, 404)
      baseDir = loaded.rootDir
    }
    const abs = resolveSafeChildPath(baseDir, relPath, { mustExist: true })
    const ext = extname(abs).toLowerCase()
    const contentType = IMAGE_MIME[ext]
    if (!contentType) {
      throw new SkinError('unsupported_media', '仅允许预览 WebP / PNG / JPG 图片资源', 403)
    }
    const stat = statSync(abs)
    if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES) {
      throw new SkinError('not_found', '资源不可读取', 404)
    }
    return { buffer: readFileSync(abs), contentType }
  }

  return {
    get skinsDir() { return resolveSkinsDir() },
    get builtinRoot() { return resolvedBuiltinRoot },
    get builtinManifestPath() { return builtinManifestPath() },
    listSkins,
    resolveActiveSkin,
    getSkinDetail,
    createSkin,
    cloneSkin,
    importSkinDirectory,
    updateSkin,
    uploadClip,
    deleteClip,
    deleteSkin,
    readAssetFile,
  }
}
