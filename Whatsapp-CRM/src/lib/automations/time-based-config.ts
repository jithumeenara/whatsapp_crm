/**
 * Schedule settings of a "Time-based" automation (trigger_config).
 *
 * Stored shape:
 *   { schedule: { kind: 'daily', time } | { kind: 'weekly', days, time }
 *               | { kind: 'cron', expr },
 *     audience: { kind: 'none' } | { kind: 'tag', tag_id } }
 *
 * The old builder stored one plain string ("HH:mm" or a cron line); that is
 * still read. Times are in the business time zone. No next/server here:
 * server.ts loads this through the sweep.
 */

export type TimeBasedSchedule =
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; days: number[]; time: string }
  | { kind: 'cron'; expr: string }

export type TimeBasedAudience = { kind: 'none' } | { kind: 'tag'; tag_id: string }

export interface TimeBasedConfig {
  schedule: TimeBasedSchedule
  audience: TimeBasedAudience
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** How far back a slot still counts as "just due" (covers a restart). */
export const SLOT_WINDOW_MINUTES = 5

export function isValidTime(t: unknown): t is string {
  return typeof t === 'string' && TIME_RE.test(t)
}

function parseField(raw: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>()
  for (const part of raw.split(',')) {
    if (part === '') return null
    const [rangePart, stepPart, extra] = part.split('/')
    if (extra !== undefined) return null
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null
      step = Number(stepPart)
      if (step < 1) return null
    }
    let lo: number
    let hi: number
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (/^\d+-\d+$/.test(rangePart)) {
      const [a, b] = rangePart.split('-').map(Number)
      lo = a
      hi = b
    } else if (/^\d+$/.test(rangePart)) {
      lo = Number(rangePart)
      hi = stepPart !== undefined ? max : lo
    } else return null
    if (lo < min || hi > max || lo > hi) return null
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out.size > 0 ? out : null
}

export interface ParsedCron {
  minute: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
  domStar: boolean
  dowStar: boolean
}

/** Five fields: minute hour day-of-month month day-of-week. Null if invalid. */
export function parseCron(expr: unknown): ParsedCron | null {
  if (typeof expr !== 'string') return null
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) return null
  const minute = parseField(f[0], 0, 59)
  const hour = parseField(f[1], 0, 23)
  const dom = parseField(f[2], 1, 31)
  const month = parseField(f[3], 1, 12)
  const dowRaw = parseField(f[4], 0, 7)
  if (!minute || !hour || !dom || !month || !dowRaw) return null
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)))
  // As in Vixie cron, a field starting with "*" (e.g. "*/2") counts as unrestricted for the day-of-month / day-of-week OR rule.
  return { minute, hour, dom, month, dow, domStar: f[2].startsWith('*'), dowStar: f[4].startsWith('*') }
}

const DEFAULT_AUDIENCE: TimeBasedAudience = { kind: 'none' }

/** Reads stored trigger_config (new or legacy) into the normal shape, or null. */
export function normalizeTimeBasedConfig(raw: unknown): TimeBasedConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const cfg = raw as { schedule?: unknown; audience?: unknown }
  let schedule: TimeBasedSchedule | null = null
  const s = cfg.schedule
  if (typeof s === 'string') {
    const t = s.trim()
    if (isValidTime(t)) schedule = { kind: 'daily', time: t }
    else if (parseCron(t)) schedule = { kind: 'cron', expr: String(t).split(/\s+/).join(' ') }
  } else if (s && typeof s === 'object') {
    const o = s as { kind?: unknown; time?: unknown; days?: unknown; expr?: unknown }
    if (o.kind === 'daily' && isValidTime(o.time)) schedule = { kind: 'daily', time: o.time }
    else if (o.kind === 'weekly' && isValidTime(o.time) && Array.isArray(o.days)) {
      const days = [...new Set(o.days)].filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6).sort()
      if (days.length > 0 && days.length === new Set(o.days).size) schedule = { kind: 'weekly', days, time: o.time }
    } else if (o.kind === 'cron' && typeof o.expr === 'string' && parseCron(o.expr)) {
      schedule = { kind: 'cron', expr: o.expr.trim().split(/\s+/).join(' ') }
    }
  }
  if (!schedule) return null
  let audience: TimeBasedAudience = DEFAULT_AUDIENCE
  const a = cfg.audience
  if (a && typeof a === 'object') {
    const ao = a as { kind?: unknown; tag_id?: unknown }
    if (ao.kind === 'tag') {
      if (typeof ao.tag_id !== 'string' || !UUID_RE.test(ao.tag_id)) return null
      audience = { kind: 'tag', tag_id: ao.tag_id }
    }
  }
  return { schedule, audience }
}

/** Does this schedule fire more than once in some hour? (cron minute field not a single number) */
export function firesMoreThanHourly(s: unknown): boolean {
  const expr = typeof s === 'string' ? s.trim() : s && typeof s === 'object' && (s as { kind?: unknown }).kind === 'cron' ? String((s as { expr?: unknown }).expr ?? '') : null
  if (!expr) return false
  const line: string = expr
  if (isValidTime(String(line))) return false // (a copy, so the type guard does not narrow `line` to never)
  const minute = line.split(/\s+/)[0] ?? ''
  return !/^\d{1,2}$/.test(minute)
}

export function validateTimeBasedConfig(cfg: unknown): Array<{ path: string; message: string }> {
  const errors: Array<{ path: string; message: string }> = []
  if (!cfg || typeof cfg !== 'object') {
    return [{ path: 'trigger_config.schedule', message: 'Choose when this should run.' }]
  }
  const c = cfg as { schedule?: unknown; audience?: unknown }
  const s = c.schedule
  if (s === undefined || s === null || s === '') {
    errors.push({ path: 'trigger_config.schedule', message: 'Choose when this should run.' })
  } else if (typeof s === 'string') {
    const t = s.trim()
    if (!isValidTime(t) && !parseCron(t)) {
      errors.push({
        path: 'trigger_config.schedule',
        message: 'Use a time like 09:30 or a 5-part cron line like 0 9 * * 1.',
      })
    }
  } else if (typeof s === 'object') {
    const o = s as { kind?: unknown; time?: unknown; days?: unknown; expr?: unknown }
    if (o.kind === 'daily') {
      if (!isValidTime(o.time)) errors.push({ path: 'trigger_config.schedule.time', message: 'Pick a time like 09:30.' })
    } else if (o.kind === 'weekly') {
      if (!isValidTime(o.time)) errors.push({ path: 'trigger_config.schedule.time', message: 'Pick a time like 09:30.' })
      const days = o.days
      if (
        !Array.isArray(days) ||
        days.length === 0 ||
        days.some((d) => !Number.isInteger(d) || d < 0 || d > 6) ||
        new Set(days).size !== days.length
      ) {
        errors.push({ path: 'trigger_config.schedule.days', message: 'Pick at least one day of the week.' })
      }
    } else if (o.kind === 'cron') {
      if (typeof o.expr === 'string' && o.expr.length > 100) {
        errors.push({ path: 'trigger_config.schedule.expr', message: 'That cron line is too long.' })
      } else if (!parseCron(o.expr)) {
        errors.push({
          path: 'trigger_config.schedule.expr',
          message: 'Use 5 parts: minute hour day month weekday, for example 0 9 * * 1.',
        })
      }
    } else {
      errors.push({ path: 'trigger_config.schedule.kind', message: 'Choose how often this should run.' })
    }
  } else {
    errors.push({ path: 'trigger_config.schedule', message: 'Choose when this should run.' })
  }

  // Sending to everyone with a tag at most once an hour: a cron line that
  // fires every minute would message up to 2000 people each minute.
  const audKind = (c.audience as { kind?: unknown } | null | undefined)?.kind
  if (audKind === 'tag' && !errors.length && firesMoreThanHourly(s)) {
    errors.push({ path: 'trigger_config.schedule', message: 'When it runs for everyone with a tag, it can run at most once an hour. Use a single minute (for example 0 9 * * *).' })
  }

  const a = c.audience
  if (a !== undefined && a !== null) {
    if (typeof a !== 'object') {
      errors.push({ path: 'trigger_config.audience', message: 'Choose who this should run for.' })
    } else {
      const ao = a as { kind?: unknown; tag_id?: unknown }
      if (ao.kind === 'tag') {
        if (typeof ao.tag_id !== 'string' || !UUID_RE.test(ao.tag_id)) {
          errors.push({ path: 'trigger_config.audience.tag_id', message: 'Pick a tag.' })
        }
      } else if (ao.kind !== 'none') {
        errors.push({ path: 'trigger_config.audience.kind', message: 'Choose who this should run for.' })
      }
    }
  }
  return errors
}

interface LocalParts {
  minute: number
  hour: number
  day: number
  month: number
  dow: number
}

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const fmtCache = new Map<string, Intl.DateTimeFormat>()

function localParts(at: Date, timeZone: string): LocalParts {
  let fmt = fmtCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
    fmtCache.set(timeZone, fmt)
  }
  const p: Record<string, string> = {}
  for (const part of fmt.formatToParts(at)) p[part.type] = part.value
  return {
    minute: Number(p.minute),
    hour: Number(p.hour) % 24,
    day: Number(p.day),
    month: Number(p.month),
    dow: DOW[p.weekday] ?? 0,
  }
}

function slotMatches(schedule: TimeBasedSchedule, l: LocalParts): boolean {
  if (schedule.kind === 'daily' || schedule.kind === 'weekly') {
    const [h, m] = schedule.time.split(':').map(Number)
    if (l.hour !== h || l.minute !== m) return false
    return schedule.kind === 'daily' || schedule.days.includes(l.dow)
  }
  const c = parseCron(schedule.expr)
  if (!c) return false
  if (!c.minute.has(l.minute) || !c.hour.has(l.hour) || !c.month.has(l.month)) return false
  const domOk = c.dom.has(l.day)
  const dowOk = c.dow.has(l.dow)
  // Classic cron: when both day fields are restricted, either one matches.
  if (!c.domStar && !c.dowStar) return domOk || dowOk
  return domOk && dowOk
}

/**
 * The scheduled minute (a UTC instant) that came due in the last
 * SLOT_WINDOW_MINUTES, in the business time zone; the most recent one. Null
 * when none did. The same slot returns the same Date on every call, so the
 * sweep can dedupe on it.
 */
export function dueSlot(cfg: TimeBasedConfig, now: Date, timeZone: string): Date | null {
  const base = Math.floor(now.getTime() / 60_000) * 60_000
  for (let k = 0; k < SLOT_WINDOW_MINUTES; k++) {
    const at = new Date(base - k * 60_000)
    if (slotMatches(cfg.schedule, localParts(at, timeZone))) return at
  }
  return null
}
