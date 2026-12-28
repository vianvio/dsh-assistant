/**
 * workbench-system-schedule —— 本机 macOS 日历（Calendar）与提醒事项（Reminders）只读接入层。
 *
 * 设计约束：
 *  1. 优先走内置原生 Swift EventKit Helper（`runtime/bin/darwin/dsh-assistant-schedule.app`），
 *     经 LaunchServices（`/usr/bin/open -n -W -a`）以独立 Bundle ID 与 Info.plist 权限描述运行，
 *     彻底避免宿主 App 缺少日历/提醒隐私描述键与 JXA/osascript 桥接崩溃问题；
 *     被动刷新时先查 authorizationStatusForEntityType，未授权绝不弹系统权限框干扰用户；
 *  2. 仅在用户显式点击「授权并同步」时触发系统 EventKit 授权弹窗；
 *  3. 5 分钟内存缓存 + 同步 peek()，绝不阻塞 snapshot() 渲染；非 macOS 或权限受限时平滑降级；
 *  4. 支持 execFileImpl 注入，单测零外部依赖、跨平台可复现。
 */

import { execFile as nodeExecFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(nodeExecFile)
const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

export const SCHEDULE_HELPER_APP_NAME = 'DSH Assistant Schedule'

export const defaultScheduleHelperAppPath = resolve(
  packageRoot,
  'runtime',
  'bin',
  'darwin',
  'dsh-assistant-schedule.app',
)

export const defaultScheduleHelperBinPath = resolve(
  defaultScheduleHelperAppPath,
  'Contents',
  'MacOS',
  'dsh-assistant-schedule',
)

export function resolveScheduleHelperAppPath(explicit) {
  return explicit || process.env.DSH_ASSISTANT_SCHEDULE_HELPER_APP || defaultScheduleHelperAppPath
}

export function resolveScheduleHelperBinPath(explicitAppPath) {
  const appPath = resolveScheduleHelperAppPath(explicitAppPath)
  return appPath.endsWith('.app')
    ? join(appPath, 'Contents', 'MacOS', 'dsh-assistant-schedule')
    : appPath
}

export function scheduleHelperAvailable(appPath = resolveScheduleHelperAppPath()) {
  const binPath = resolveScheduleHelperBinPath(appPath)
  return Boolean(binPath) && existsSync(binPath)
}

export async function probeScheduleHelper(
  appOrBinPath = resolveScheduleHelperAppPath(),
  { timeoutMs = 15_000, execFileImpl = null } = {},
) {
  const binPath = resolveScheduleHelperBinPath(appOrBinPath)
  if (!binPath || !existsSync(binPath)) {
    return { ok: false, reason: 'helper-missing' }
  }
  const runExecFile = execFileImpl || ((file, args, opts) => execFileAsync(file, args, opts))
  try {
    const res = await runExecFile(binPath, ['--probe'], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    })
    const stdout = String(res?.stdout ?? res ?? '').trim()
    const parsed = stdout ? JSON.parse(stdout) : null
    if (parsed?.ok === true && parsed?.protocolVersion === 'schedule-v1') {
      return { ok: true, protocolVersion: parsed.protocolVersion, helper: parsed.helper || 'dsh-assistant-schedule' }
    }
    return { ok: false, reason: 'invalid-probe-payload', raw: stdout.slice(0, 120) }
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) }
  }
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000
const PASSIVE_TIMEOUT_MS = 10_000
const AUTHORIZE_TIMEOUT_MS = 50_000
const MAX_EVENTS = 30
const MAX_REMINDERS = 30

function clip(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

export function mapEventKitAuthCode(code) {
  const n = Number(code)
  if (n === 0) return 'permission_required'
  if (n === 1) return 'restricted'
  if (n === 2) return 'denied'
  if (n === 3) return 'authorized'
  if (n === 4) return 'write_only'
  return 'unknown'
}

export function buildSystemScheduleJxaScript({
  includeCalendar = true,
  includeReminders = true,
  requestPermission = false,
  startEpochSec,
  endEpochSec,
  maxEvents = MAX_EVENTS,
  maxReminders = MAX_REMINDERS,
}) {
  const cfg = JSON.stringify({
    includeCalendar: Boolean(includeCalendar),
    includeReminders: Boolean(includeReminders),
    requestPermission: Boolean(requestPermission),
    startEpochSec: Number(startEpochSec),
    endEpochSec: Number(endEpochSec),
    maxEvents: Math.max(1, Math.min(80, Number(maxEvents) || MAX_EVENTS)),
    maxReminders: Math.max(1, Math.min(80, Number(maxReminders) || MAX_REMINDERS)),
  })
  return `
ObjC.import("Foundation");
ObjC.import("EventKit");
const CFG = ${cfg};
const out = {
  evAuth: Number($.EKEventStore.authorizationStatusForEntityType(0)),
  remAuth: Number($.EKEventStore.authorizationStatusForEntityType(1)),
  events: [],
  reminders: [],
  errors: [],
};
const needsStore = (CFG.includeCalendar && (out.evAuth === 3 || (CFG.requestPermission && out.evAuth === 0)))
  || (CFG.includeReminders && (out.remAuth === 3 || (CFG.requestPermission && out.remAuth === 0)));

function runLoopWait(doneFn, maxSec) {
  const deadline = Date.now() + maxSec * 1000;
  const loop = $.NSRunLoop.currentRunLoop;
  while (!doneFn() && Date.now() < deadline) {
    loop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
}

function toStr(obj) {
  if (!obj || obj.isNil()) return "";
  try { return ObjC.unwrap(obj) + ""; } catch (e) { return ""; }
}

function dateToIso(nsDate) {
  if (!nsDate || nsDate.isNil()) return null;
  try {
    const sec = Number(nsDate.timeIntervalSince1970);
    if (!Number.isFinite(sec)) return null;
    return new Date(sec * 1000).toISOString();
  } catch (e) {
    return null;
  }
}

if (needsStore) {
  const store = $.EKEventStore.alloc.init;
  if (CFG.includeCalendar && CFG.requestPermission && out.evAuth === 0) {
    let done = false;
    try {
      const cb = (granted, err) => { done = true; };
      if (store.respondsToSelector("requestFullAccessToEventsWithCompletion:")) {
        store.requestFullAccessToEventsWithCompletion(cb);
      } else {
        store.requestAccessToEntityTypeCompletion(0, cb);
      }
      runLoopWait(() => done, 18);
      out.evAuth = Number($.EKEventStore.authorizationStatusForEntityType(0));
    } catch (e) {
      out.errors.push("calendar_auth:" + String(e));
    }
  }
  if (CFG.includeReminders && CFG.requestPermission && out.remAuth === 0) {
    let done = false;
    try {
      const cb = (granted, err) => { done = true; };
      if (store.respondsToSelector("requestFullAccessToRemindersWithCompletion:")) {
        store.requestFullAccessToRemindersWithCompletion(cb);
      } else {
        store.requestAccessToEntityTypeCompletion(1, cb);
      }
      runLoopWait(() => done, 18);
      out.remAuth = Number($.EKEventStore.authorizationStatusForEntityType(1));
    } catch (e) {
      out.errors.push("reminders_auth:" + String(e));
    }
  }

  if (CFG.includeCalendar && out.evAuth === 3) {
    try {
      const startDate = $.NSDate.dateWithTimeIntervalSince1970(CFG.startEpochSec);
      const endDate = $.NSDate.dateWithTimeIntervalSince1970(CFG.endEpochSec);
      const evCals = store.calendarsForEntityType(0);
      if (evCals && !evCals.isNil() && Number(evCals.count) > 0) {
        const pred = store.predicateForEventsWithStartDateEndDateCalendars(startDate, endDate, evCals);
        const list = store.eventsMatchingPredicate(pred);
        const count = list && !list.isNil() ? Number(list.count) : 0;
        for (let i = 0; i < count; i += 1) {
          const ev = list.objectAtIndex(i);
          const cal = ev.calendar;
          out.events.push({
            id: toStr(ev.eventIdentifier),
            title: toStr(ev.title),
            calendarName: cal && !cal.isNil() ? toStr(cal.title) : "",
            startAt: dateToIso(ev.startDate),
            endAt: dateToIso(ev.endDate),
            isAllDay: Boolean(ev.allDay),
            location: toStr(ev.location),
            notes: toStr(ev.notes).slice(0, 180),
          });
        }
        out.events.sort((a, b) => String(a.startAt || "").localeCompare(String(b.startAt || "")));
        if (out.events.length > CFG.maxEvents) out.events = out.events.slice(0, CFG.maxEvents);
      }
    } catch (e) {
      out.errors.push("calendar_read:" + String(e));
    }
  }

  if (CFG.includeReminders && out.remAuth === 3) {
    try {
      const remCals = store.calendarsForEntityType(1);
      if (remCals && !remCals.isNil() && Number(remCals.count) > 0) {
        const pred = store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), remCals);
        let fetched = null;
        let done = false;
        store.fetchRemindersMatchingPredicateCompletion(pred, (items) => {
          fetched = items;
          done = true;
        });
        runLoopWait(() => done, 6);
        const count = fetched && !fetched.isNil() ? Number(fetched.count) : 0;
        for (let i = 0; i < count; i += 1) {
          const rem = fetched.objectAtIndex(i);
          const cal = rem.calendar;
          let dueAt = null;
          try {
            const dc = rem.dueDateComponents;
            if (dc && !dc.isNil()) {
              const nsCal = $.NSCalendar.currentCalendar;
              const dt = nsCal.dateFromComponents(dc);
              dueAt = dateToIso(dt);
            }
          } catch (e) {
            dueAt = null;
          }
          out.reminders.push({
            id: toStr(rem.calendarItemIdentifier),
            title: toStr(rem.title),
            listName: cal && !cal.isNil() ? toStr(cal.title) : "",
            dueAt,
            priority: Number(rem.priority) || 0,
            notes: toStr(rem.notes).slice(0, 180),
          });
        }
        if (out.reminders.length > CFG.maxReminders) {
          out.reminders.sort((a, b) => {
            const da = a.dueAt || "9999";
            const db = b.dueAt || "9999";
            if (da !== db) return da.localeCompare(db);
            return (a.priority || 9) - (b.priority || 9);
          });
          out.reminders = out.reminders.slice(0, CFG.maxReminders);
        }
      }
    } catch (e) {
      out.errors.push("reminders_read:" + String(e));
    }
  }
}
JSON.stringify(out);
`
}

export function classifyCalendarEventTiming(ev, nowMs) {
  const startMs = ev?.startAt ? Date.parse(ev.startAt) : NaN
  const endMs = ev?.endAt ? Date.parse(ev.endAt) : NaN
  if (!Number.isFinite(startMs)) return { state: 'upcoming', minutesUntil: null }
  if (ev?.isAllDay) {
    const isToday = startMs <= nowMs && (!Number.isFinite(endMs) || endMs >= nowMs)
    return { state: isToday ? 'all_day_today' : 'upcoming', minutesUntil: isToday ? 0 : Math.round((startMs - nowMs) / 60_000) }
  }
  if (Number.isFinite(endMs) && nowMs >= startMs && nowMs <= endMs) {
    return { state: 'ongoing', minutesUntil: 0 }
  }
  if (Number.isFinite(endMs) && nowMs > endMs) {
    return { state: 'ended', minutesUntil: Math.round((endMs - nowMs) / 60_000) }
  }
  const minutesUntil = Math.round((startMs - nowMs) / 60_000)
  if (minutesUntil <= 45 && minutesUntil >= 0) return { state: 'starting_soon', minutesUntil }
  if (minutesUntil > 45 && minutesUntil <= 16 * 60) return { state: 'later_today', minutesUntil }
  return { state: 'upcoming', minutesUntil }
}

export function classifyReminderTiming(rem, nowMs) {
  const dueMs = rem?.dueAt ? Date.parse(rem.dueAt) : NaN
  // EventKit priority: 1-4 high, 5 medium, 6-9 low, 0 none
  const highPriority = Number(rem?.priority) >= 1 && Number(rem?.priority) <= 4
  if (!Number.isFinite(dueMs)) {
    return { state: highPriority ? 'high_no_due' : 'open', minutesUntil: null, highPriority }
  }
  const minutesUntil = Math.round((dueMs - nowMs) / 60_000)
  if (minutesUntil < 0) return { state: 'overdue', minutesUntil, highPriority }
  if (minutesUntil <= 90) return { state: 'due_soon', minutesUntil, highPriority }
  if (minutesUntil <= 18 * 60) return { state: 'due_today', minutesUntil, highPriority }
  return { state: 'upcoming', minutesUntil, highPriority }
}

function normalizeEvents(rawEvents, nowMs) {
  const out = []
  for (const raw of Array.isArray(rawEvents) ? rawEvents : []) {
    const title = clip(raw?.title, 120)
    if (!title) continue
    const timing = classifyCalendarEventTiming(raw, nowMs)
    if (timing.state === 'ended') continue
    out.push({
      id: clip(raw?.id || `${title}:${raw?.startAt || ''}`, 160),
      title,
      calendarName: clip(raw?.calendarName, 60),
      startAt: raw?.startAt ? String(raw.startAt) : null,
      endAt: raw?.endAt ? String(raw.endAt) : null,
      isAllDay: Boolean(raw?.isAllDay),
      location: clip(raw?.location, 100),
      notes: clip(raw?.notes, 180),
      timingState: timing.state,
      minutesUntil: timing.minutesUntil,
    })
  }
  return out.slice(0, MAX_EVENTS)
}

function normalizeReminders(rawReminders, nowMs) {
  const out = []
  for (const raw of Array.isArray(rawReminders) ? rawReminders : []) {
    const title = clip(raw?.title, 120)
    if (!title) continue
    const timing = classifyReminderTiming(raw, nowMs)
    out.push({
      id: clip(raw?.id || `${title}:${raw?.dueAt || ''}`, 160),
      title,
      listName: clip(raw?.listName, 60),
      dueAt: raw?.dueAt ? String(raw.dueAt) : null,
      priority: Number(raw?.priority) || 0,
      highPriority: timing.highPriority,
      notes: clip(raw?.notes, 180),
      timingState: timing.state,
      minutesUntil: timing.minutesUntil,
    })
  }
  out.sort((a, b) => {
    const rank = (s) => (s === 'overdue' ? 0 : s === 'due_soon' ? 1 : s === 'due_today' ? 2 : s === 'high_no_due' ? 3 : 4)
    return rank(a.timingState) - rank(b.timingState)
      || String(a.dueAt || '9999').localeCompare(String(b.dueAt || '9999'))
  })
  return out.slice(0, MAX_REMINDERS)
}

export function createSystemScheduleProvider({
  platform = process.platform,
  execFileImpl = null,
  helperAppPath = '',
  backend = 'auto',
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const supported = platform === 'darwin'
  let cached = {
    supported,
    calendarStatus: supported ? 'idle' : 'unsupported',
    remindersStatus: supported ? 'idle' : 'unsupported',
    calendarCount: 0,
    reminderListCount: 0,
    backend: supported ? 'idle' : 'unsupported',
    helperAppName: SCHEDULE_HELPER_APP_NAME,
    events: [],
    reminders: [],
    lastSyncedAt: null,
    error: null,
  }
  let lastSyncedMs = 0
  let lastKey = ''
  let inFlight = null

  const runExecFile = execFileImpl || ((file, args, opts) => execFileAsync(file, args, opts))
  const resolvedAppPath = resolveScheduleHelperAppPath(helperAppPath)
  const resolvedBinPath = resolveScheduleHelperBinPath(resolvedAppPath)

  function shouldUseNativeBackend() {
    if (backend === 'jxa') return false
    if (backend === 'native') return true
    // 仅注入 execFileImpl 且未指定 native helper 时，保留既有 JXA 单测兼容路径
    if (execFileImpl && !helperAppPath) return false
    return scheduleHelperAvailable(resolvedAppPath)
  }

  function buildNativeArgs({ includeCalendar, includeReminders, requestPermission, startEpochSec, endEpochSec }) {
    return [
      '--include-calendar', includeCalendar ? '1' : '0',
      '--include-reminders', includeReminders ? '1' : '0',
      '--request-permission', requestPermission ? '1' : '0',
      '--start-epoch', String(startEpochSec),
      '--end-epoch', String(endEpochSec),
      '--max-events', String(MAX_EVENTS),
      '--max-reminders', String(MAX_REMINDERS),
    ]
  }

  async function runNativeDirect(cliArgs, timeoutMs) {
    const res = await runExecFile(resolvedBinPath, cliArgs, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    })
    const stdout = String(res?.stdout ?? res ?? '').trim()
    return stdout ? JSON.parse(stdout) : {}
  }

  async function runNativeViaOpen(cliArgs, { requestPermission, timeoutMs }) {
    const outPath = join(tmpdir(), `dsh-schedule-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
    const openArgs = [
      '-n',
      '-W',
      ...(requestPermission ? [] : ['-g']),
      '-a',
      resolvedAppPath,
      '--args',
      '--out',
      outPath,
      ...cliArgs,
    ]
    try {
      await runExecFile('/usr/bin/open', openArgs, {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      })
      const text = await readFile(outPath, 'utf8')
      return text.trim() ? JSON.parse(text) : null
    } finally {
      try {
        await unlink(outPath)
      } catch (cleanupErr) {
        if (cleanupErr?.code !== 'ENOENT') {
          logger?.debug?.(`dsh-assistant: 清理本机日程临时文件跳过: ${cleanupErr?.message ?? cleanupErr}`)
        }
      }
    }
  }

  async function queryNativeSchedule({ includeCalendar, includeReminders, requestPermission, startEpochSec, endEpochSec }) {
    const timeoutMs = requestPermission ? AUTHORIZE_TIMEOUT_MS : PASSIVE_TIMEOUT_MS
    const cliArgs = buildNativeArgs({ includeCalendar, includeReminders, requestPermission, startEpochSec, endEpochSec })
    const isAppBundle = resolvedAppPath.endsWith('.app')

    let parsed = null
    let backendUsed = 'native-app'
    if (isAppBundle) {
      try {
        parsed = await runNativeViaOpen(cliArgs, { requestPermission, timeoutMs })
      } catch (openErr) {
        logger?.debug?.(`dsh-assistant: LaunchServices 启动日程 Helper 失败，降级直启原生二进制: ${openErr?.message ?? openErr}`)
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      backendUsed = 'native-bin'
      parsed = await runNativeDirect(cliArgs, timeoutMs)
      return { parsed, backendUsed }
    }

    // 被动探测时：若独立 .app 尚未授予权限，但当前终端/宿主环境已拥有 EventKit 读取权限（如 DSH CLI 终端），
    // 做一次零弹窗直启探活，仅在直启明确为 authorized(3) 时合并数据；若宿主本身未授权/被拒，仍保留独立 .app 的待授权态。
    if (!requestPermission) {
      const calNeedsFallback = includeCalendar && Number(parsed.evAuth) !== 3
      const remNeedsFallback = includeReminders && Number(parsed.remAuth) !== 3
      if (calNeedsFallback || remNeedsFallback) {
        try {
          const direct = await runNativeDirect(cliArgs, PASSIVE_TIMEOUT_MS)
          if (direct && typeof direct === 'object') {
            let mergedAny = false
            if (calNeedsFallback && Number(direct.evAuth) === 3) {
              parsed.evAuth = 3
              parsed.events = direct.events ?? []
              parsed.calendarCount = direct.calendarCount ?? parsed.calendarCount ?? 0
              mergedAny = true
            }
            if (remNeedsFallback && Number(direct.remAuth) === 3) {
              parsed.remAuth = 3
              parsed.reminders = direct.reminders ?? []
              parsed.reminderListCount = direct.reminderListCount ?? parsed.reminderListCount ?? 0
              mergedAny = true
            }
            if (mergedAny) backendUsed = 'native-bin'
          }
        } catch (directErr) {
          logger?.debug?.(`dsh-assistant: 日程原生二进制只读探活跳过: ${directErr?.message ?? directErr}`)
        }
      }
    }

    return { parsed, backendUsed }
  }

  function peek() {
    const curMs = now()
    // 同步视图读取时动态刷新相对分钟数（不触发子进程）
    return {
      ...cached,
      events: normalizeEvents(cached.events, curMs),
      reminders: normalizeReminders(cached.reminders, curMs),
    }
  }

  function clearCache() {
    lastSyncedMs = 0
    lastKey = ''
  }

  async function refresh({
    includeCalendar = true,
    includeReminders = true,
    requestPermission = false,
    force = false,
  } = {}) {
    const curMs = now()
    const isoNow = new Date(curMs).toISOString()

    if (!supported) {
      cached = {
        supported: false,
        calendarStatus: 'unsupported',
        remindersStatus: 'unsupported',
        events: [],
        reminders: [],
        lastSyncedAt: isoNow,
        error: null,
      }
      return peek()
    }

    if (!includeCalendar && !includeReminders) {
      cached = {
        supported: true,
        calendarStatus: 'disabled',
        remindersStatus: 'disabled',
        events: [],
        reminders: [],
        lastSyncedAt: isoNow,
        error: null,
      }
      lastSyncedMs = curMs
      lastKey = 'off'
      return peek()
    }

    const reqKey = `${includeCalendar ? 1 : 0}:${includeReminders ? 1 : 0}`
    if (!force && !requestPermission && lastKey === reqKey && lastSyncedMs > 0 && (curMs - lastSyncedMs) < cacheTtlMs) {
      return peek()
    }

    if (inFlight && !requestPermission) return inFlight

    const work = (async () => {
      try {
        // 查询区间：当日零点（或前 2 小时较早者，确保覆盖今日全天与跨时段进行中日程）至未来 48 小时（覆盖今明两天）
        const dayStart = new Date(curMs)
        dayStart.setHours(0, 0, 0, 0)
        const startEpochSec = Math.floor(Math.min(dayStart.getTime(), curMs - 2 * 3_600_000) / 1000)
        const endEpochSec = Math.floor((curMs + 48 * 3_600_000) / 1000)

        let parsed = {}
        let backendUsed = 'jxa'
        if (shouldUseNativeBackend()) {
          const nativeRes = await queryNativeSchedule({
            includeCalendar,
            includeReminders,
            requestPermission,
            startEpochSec,
            endEpochSec,
          })
          parsed = nativeRes.parsed ?? {}
          backendUsed = nativeRes.backendUsed
        } else {
          const script = buildSystemScheduleJxaScript({
            includeCalendar,
            includeReminders,
            requestPermission,
            startEpochSec,
            endEpochSec,
          })
          const res = await runExecFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
            timeout: requestPermission ? AUTHORIZE_TIMEOUT_MS : PASSIVE_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
          })
          const stdout = String(res?.stdout ?? res ?? '').trim()
          parsed = stdout ? JSON.parse(stdout) : {}
        }
        const calendarStatus = includeCalendar ? mapEventKitAuthCode(parsed.evAuth) : 'disabled'
        const remindersStatus = includeReminders ? mapEventKitAuthCode(parsed.remAuth) : 'disabled'
        const events = includeCalendar ? normalizeEvents(parsed.events, curMs) : []
        const reminders = includeReminders ? normalizeReminders(parsed.reminders, curMs) : []
        const errText = Array.isArray(parsed.errors) && parsed.errors.length ? parsed.errors.join('; ') : null
        if (errText) {
          logger?.debug?.(`dsh-assistant: 读取本机日历/提醒事项部分告警: ${errText}`)
        }
        cached = {
          supported: true,
          calendarStatus,
          remindersStatus,
          calendarCount: Number.isFinite(Number(parsed.calendarCount)) ? Number(parsed.calendarCount) : 0,
          reminderListCount: Number.isFinite(Number(parsed.reminderListCount)) ? Number(parsed.reminderListCount) : 0,
          backend: backendUsed,
          helperAppName: SCHEDULE_HELPER_APP_NAME,
          events,
          reminders,
          lastSyncedAt: new Date(now()).toISOString(),
          error: errText,
        }
        lastSyncedMs = now()
        lastKey = reqKey
        return peek()
      } catch (err) {
        const msg = err?.message ?? String(err)
        logger?.warn?.(`dsh-assistant: 读取本机 macOS 日历与提醒事项失败（已安全降级）: ${msg}`)
        cached = {
          ...cached,
          supported: true,
          calendarStatus: includeCalendar ? 'error' : 'disabled',
          remindersStatus: includeReminders ? 'error' : 'disabled',
          lastSyncedAt: new Date(now()).toISOString(),
          error: clip(msg, 200),
        }
        lastSyncedMs = now()
        lastKey = reqKey
        return peek()
      } finally {
        if (inFlight === work) inFlight = null
      }
    })()

    if (!requestPermission) inFlight = work
    return work
  }

  return {
    supported,
    peek,
    refresh,
    clearCache,
  }
}
