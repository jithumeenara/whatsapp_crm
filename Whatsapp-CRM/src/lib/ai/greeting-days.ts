/**
 * Festival and national-day greetings (human-like AI plan 2b, owner
 * 2026-12-12).
 *
 * On a festival of the business's own region, the first reply of the day
 * opens with "Happy Onam" (in the customer's language) beside the usual
 * time-of-day greeting — never instead of the answer.
 *
 * - The region comes from the Business profile (country and state), never
 *   guessed from an address.
 * - Dates are a list, never computed: many festivals follow the moon and
 *   governments confirm them late. Days whose date may move ("check the
 *   date") stay off until the owner has looked at the date and turned them
 *   on; fixed days (Republic Day, Christmas) are on.
 * - The owner can switch any day off, correct a date, add their own days
 *   (any country, any business), or turn the whole thing off. It starts
 *   off: some businesses do not want religious greetings.
 *
 * Stored in ai_configs.style_settings.festival (JSON, migration 230), so
 * no migration is needed.
 */

export interface GreetingDay {
  key: string
  /** What the owner sees. */
  name: string
  /** What the customer is wished, in English; the model says it in their language. */
  greeting: string
  /** YYYY-MM-DD in the business's zone. */
  date: string
  /** 'IN' all India; 'IN-KL' Kerala, 'IN-TN' Tamil Nadu, 'IN-KA' Karnataka, 'IN-N' North India. */
  regions: string[]
  /** The date can move (moon sighting, late government notice): off until the owner turns it on. */
  checkDate: boolean
}

/** The starting list. Add next year's days here each year. */
export const GREETING_DAYS: GreetingDay[] = [
  { key: 'christmas-2026', name: 'Christmas', greeting: 'Merry Christmas', date: '2026-12-25', regions: ['IN'], checkDate: false },
  { key: 'new-year-2027', name: 'New Year', greeting: 'Happy New Year', date: '2027-01-01', regions: ['IN'], checkDate: false },
  { key: 'pongal-2027', name: 'Pongal', greeting: 'Happy Pongal', date: '2027-01-15', regions: ['IN-TN'], checkDate: true },
  { key: 'republic-day-2027', name: 'Republic Day', greeting: 'Happy Republic Day', date: '2027-01-26', regions: ['IN'], checkDate: false },
  { key: 'eid-ul-fitr-2027', name: 'Eid ul-Fitr', greeting: 'Eid Mubarak', date: '2027-03-10', regions: ['IN'], checkDate: true },
  { key: 'holi-2027', name: 'Holi', greeting: 'Happy Holi', date: '2027-03-23', regions: ['IN-N'], checkDate: true },
  { key: 'easter-2027', name: 'Easter', greeting: 'Happy Easter', date: '2027-03-28', regions: ['IN'], checkDate: true },
  { key: 'vishu-2027', name: 'Vishu', greeting: 'Happy Vishu', date: '2027-04-15', regions: ['IN-KL'], checkDate: true },
  { key: 'bakrid-2027', name: 'Bakrid', greeting: 'Eid Mubarak', date: '2027-05-17', regions: ['IN'], checkDate: true },
  { key: 'independence-day-2027', name: 'Independence Day', greeting: 'Happy Independence Day', date: '2027-08-15', regions: ['IN'], checkDate: false },
  { key: 'onam-2027', name: 'Onam (Thiruvonam)', greeting: 'Happy Onam', date: '2027-09-12', regions: ['IN-KL'], checkDate: true },
  { key: 'dussehra-2027', name: 'Dussehra / Vijayadashami', greeting: 'Happy Dussehra', date: '2027-10-09', regions: ['IN'], checkDate: true },
  { key: 'diwali-2027', name: 'Diwali', greeting: 'Happy Diwali', date: '2027-10-29', regions: ['IN'], checkDate: true },
  { key: 'kerala-piravi-2027', name: 'Kerala Piravi', greeting: 'Happy Kerala Piravi', date: '2027-11-01', regions: ['IN-KL'], checkDate: false },
  { key: 'karnataka-rajyotsava-2027', name: 'Karnataka Rajyotsava', greeting: 'Happy Karnataka Rajyotsava', date: '2027-11-01', regions: ['IN-KA'], checkDate: false },
  { key: 'christmas-2027', name: 'Christmas', greeting: 'Merry Christmas', date: '2027-12-25', regions: ['IN'], checkDate: false },
]

export const MAX_CUSTOM_DAYS = 20
export const MAX_NAME = 60

export interface CustomDay {
  key: string
  name: string
  date: string
  on: boolean
}

export interface FestivalSettings {
  on: boolean
  /** Owner's changes to the listed days, by key. */
  days: Record<string, { on?: boolean; date?: string }>
  custom: CustomDay[]
}

export const NO_FESTIVALS: FestivalSettings = { on: false, days: {}, custom: [] }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f<>"“”]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) : ''
}

/** Whatever is stored, read safely. Anything odd is dropped, never thrown. */
export function parseFestivalSettings(raw: unknown): FestivalSettings {
  if (!raw || typeof raw !== 'object') return NO_FESTIVALS
  const o = raw as Record<string, unknown>
  const days: FestivalSettings['days'] = {}
  if (o.days && typeof o.days === 'object') {
    for (const [key, v] of Object.entries(o.days as Record<string, unknown>)) {
      if (!GREETING_DAYS.some((d) => d.key === key) || !v || typeof v !== 'object') continue
      const e = v as Record<string, unknown>
      days[key] = {
        ...(typeof e.on === 'boolean' ? { on: e.on } : {}),
        ...(isIsoDate(e.date) ? { date: e.date } : {}),
      }
    }
  }
  const custom: CustomDay[] = Array.isArray(o.custom)
    ? o.custom
        .map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>) : null))
        .filter((c): c is Record<string, unknown> => Boolean(c))
        .map((c) => ({ key: typeof c.key === 'string' ? c.key.slice(0, 40) : '', name: cleanName(c.name), date: c.date, on: c.on !== false }))
        .filter((c): c is CustomDay => Boolean(c.key && c.name) && isIsoDate(c.date))
        .slice(0, MAX_CUSTOM_DAYS)
    : []
  return { on: o.on === true, days, custom }
}

// ── Region ────────────────────────────────────────────────────────────

const STATE_REGIONS: Array<{ test: RegExp; region: string; label: string }> = [
  { test: /\bkerala\b|^kl$/i, region: 'IN-KL', label: 'Kerala' },
  { test: /\btamil\s*nadu\b|^tn$/i, region: 'IN-TN', label: 'Tamil Nadu' },
  { test: /\bkarnataka\b|^ka$/i, region: 'IN-KA', label: 'Karnataka' },
  {
    test: /\b(uttar\s*pradesh|delhi|bihar|rajasthan|madhya\s*pradesh|haryana|punjab|uttarakhand|himachal|jharkhand|chhattisgarh|gujarat|maharashtra|chandigarh|jammu)\b/i,
    region: 'IN-N',
    label: 'North India',
  },
]

/** The regions whose days apply, from the Business profile. */
export function regionsFor(profile: { country?: string | null; state?: string | null; timezone?: string | null } | null): { regions: string[]; label: string | null } {
  const country = profile?.country?.trim() ?? ''
  const zone = profile?.timezone?.trim() ?? ''
  const india = /^(india|in|ind|bharat)$/i.test(country) || (!country && /^Asia\/(Kolkata|Calcutta)$/.test(zone))
  if (!india) return { regions: [], label: null }
  const state = STATE_REGIONS.find((s) => s.test.test(profile?.state?.trim() ?? ''))
  return { regions: state ? ['IN', state.region] : ['IN'], label: state ? `${state.label}, India` : 'India' }
}

// ── The list the owner sees, and today's greeting ─────────────────────

export interface ListedDay {
  key: string
  name: string
  greeting: string
  date: string
  on: boolean
  checkDate: boolean
  custom: boolean
}

/** Upcoming days for these regions (today included), owner's changes applied, by date. */
export function daysFor(settings: FestivalSettings, regions: readonly string[], today: string): ListedDay[] {
  const listed: ListedDay[] = GREETING_DAYS.filter((d) => d.regions.some((r) => regions.includes(r))).map((d) => {
    const change = settings.days[d.key] ?? {}
    return {
      key: d.key,
      name: d.name,
      greeting: d.greeting,
      date: change.date ?? d.date,
      on: change.on ?? !d.checkDate,
      checkDate: d.checkDate,
      custom: false,
    }
  })
  const own: ListedDay[] = settings.custom.map((c) => ({ key: c.key, name: c.name, greeting: `Happy ${c.name}`, date: c.date, on: c.on, checkDate: false, custom: true }))
  return [...listed, ...own].filter((d) => d.date >= today).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name))
}

/** The greeting for today, or null: switched on, a day of this region, and turned on. */
export function greetingToday(settings: FestivalSettings, regions: readonly string[], today: string): string | null {
  if (!settings.on) return null
  const hits = daysFor(settings, regions, today).filter((d) => d.on && d.date === today)
  return hits.length ? hits.map((d) => d.greeting).join(' and ') : null
}

/** One line for the prompt, used only in the first reply of the day. */
export function festivalBlock(greeting: string): string {
  return `TODAY IS A FESTIVAL OR NATIONAL DAY for this business: wish the customer "${greeting}" in their language, in one short phrase together with the greeting, then answer in the same message. Do not make the reply about the festival.`
}

// ── Settings sent from the screen (PUT /api/ai-config/festival) ─────

export type FestivalCheck = { ok: true; value: FestivalSettings } | { ok: false; error: string }

/** The body, field by field. Days not sent keep what was saved. */
export function checkFestivalBody(body: unknown, saved: FestivalSettings): FestivalCheck {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Nothing to save.' }
  const b = body as Record<string, unknown>
  if (typeof b.on !== 'boolean') return { ok: false, error: 'Say whether greetings are on or off.' }

  const days: FestivalSettings['days'] = { ...saved.days }
  if (b.days !== undefined) {
    if (!Array.isArray(b.days) || b.days.length > GREETING_DAYS.length) return { ok: false, error: 'The list of days is not valid.' }
    for (const raw of b.days) {
      const d = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
      if (!d || typeof d.key !== 'string' || !GREETING_DAYS.some((g) => g.key === d.key)) return { ok: false, error: 'One of the days is not on the list.' }
      if (typeof d.on !== 'boolean') return { ok: false, error: 'Say whether each day is on or off.' }
      if (d.date !== undefined && !isIsoDate(d.date)) return { ok: false, error: 'Use a real date for each day.' }
      days[d.key] = { on: d.on, ...(typeof d.date === 'string' ? { date: d.date } : {}) }
    }
  }

  let custom = saved.custom
  if (b.custom !== undefined) {
    if (!Array.isArray(b.custom) || b.custom.length > MAX_CUSTOM_DAYS) return { ok: false, error: `Add at most ${MAX_CUSTOM_DAYS} days of your own.` }
    custom = []
    const used = new Set<string>()
    for (const raw of b.custom) {
      const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
      const name = typeof c?.name === 'string' ? c.name.replace(/[\u0000-\u001f<>"“”]/g, '').replace(/\s+/g, ' ').trim() : ''
      if (!name) return { ok: false, error: 'Give each of your own days a name.' }
      if (name.length > MAX_NAME) return { ok: false, error: `Keep each name under ${MAX_NAME} characters.` }
      if (!isIsoDate(c?.date)) return { ok: false, error: `Use a real date for "${name}".` }
      if (c?.on !== undefined && typeof c.on !== 'boolean') return { ok: false, error: 'Say whether each day is on or off.' }
      const key = typeof c?.key === 'string' && /^own-[a-z0-9]{1,36}$/.test(c.key) && !used.has(c.key) ? c.key : `own-${crypto.randomUUID().slice(0, 8)}`
      used.add(key)
      custom.push({ key, name, date: c!.date as string, on: c?.on !== false })
    }
  }
  return { ok: true, value: { on: b.on, days, custom } }
}
