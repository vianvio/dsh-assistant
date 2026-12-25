/**
 * workbench-system-schedule —— 本机 macOS 日历（Calendar）与提醒事项（Reminders）只读接入层。
 *
 * 设计约束：
 *  1. 走 macOS 原生 EventKit（通过 JXA ObjC 桥接），不启动 Calendar.app / Reminders.app，
 *     被动刷新时先查 authorizationStatusForEntityType，未授权绝不弹系统权限框干扰用户；
 *  2. 仅在用户显式点击「授权并同步」时触发系统 EventKit 授权弹窗；
 *  3. 5 分钟内存缓存 + 同步 peek()，绝不阻塞 snapshot() 渲染；非 macOS 或权限受限时平滑降级；
 *  4. 支持 execFileImpl 注入，单测零外部依赖、跨平台可复现。
 */

import { execFile as nodeExecFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(nodeExecFile)

const DEFAULT_CACHE_TTL_MS = 5 * 60_000
const PASSIVE_TIMEOUT_MS = 8_000
const AUTHORIZE_TIMEOUT_MS = 25_000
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
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const supported = platform === 'darwin'
  let cached = {
    supported,
    calendarStatus: supported ? 'idle' : 'unsupported',
    remindersStatus: supported ? 'idle' : 'unsupported',
    events: [],
    reminders: [],
    lastSyncedAt: null,
    error: null,
  }
  let lastSyncedMs = 0
  let lastKey = ''
  let inFlight = null

  const runExecFile = execFileImpl || ((file, args, opts) => execFileAsync(file, args, opts))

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
      // 查询区间：前 2 小时（覆盖进行中事件）至未来 42 小时（覆盖今日全天 + 明日早间）
      const startEpochSec = Math.floor((curMs - 2 * 3_600_000) / 1000)
      const endEpochSec = Math.floor((curMs + 42 * 3_600_000) / 1000)
      const script = buildSystemScheduleJxaScript({
        includeCalendar,
        includeReminders,
        requestPermission,
        startEpochSec,
        endEpochSec,
      })

      try {
        const res = await runExecFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
          timeout: requestPermission ? AUTHORIZE_TIMEOUT_MS : PASSIVE_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
        })
        const stdout = String(res?.stdout ?? res ?? '').trim()
        const parsed = stdout ? JSON.parse(stdout) : {}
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
          calendarStatus: includeCalendar ? (cached.calendarStatus === 'idle' ? 'error' : cached.calendarStatus) : 'disabled',
          remindersStatus: includeReminders ? (cached.remindersStatus === 'idle' ? 'error' : cached.remindersStatus) : 'disabled',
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
