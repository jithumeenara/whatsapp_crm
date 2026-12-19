/**
 * Finds END dates in the text of a knowledge entry: "offer valid till
 * 31 March 2027", "അവസാന തീയതി 15/02/2027", "31/03/2027 vare". A date is
 * reported only when an end marker sits right next to it; a date with no
 * marker (a start date, a founding year, a phone number) is never reported
 * and nothing is ever guessed. Pure: the caller decides what to do with
 * the answer (the owner reviews it; nothing is applied by itself).
 *
 * Day first for all-number dates, as in India: 04/05/2027 is 4 May. A date
 * with no year is its next occurrence on or after today in the business
 * zone, except a day that went by in the last 60 days, which is that day
 * this year (already passed). The end is the last millisecond of that day in that zone
 * (parseValidityInput), never the server clock's zone.
 */
import { parseValidityInput } from '@/lib/ai/knowledge-validity'

export interface FoundValidityDate {
  /** The last moment the entry should still be used. */
  until: Date
  /** The sentence the date was found in, at most 300 characters. */
  evidence: string
}

export const EVIDENCE_MAX = 300
/** Reading stops after this many different dates (the scan skips an entry with more than a handful anyway). */
export const MAX_FOUND = 50
const YEARS_AHEAD_MAX = 3
const YEARS_BACK_MAX = 2
const DAY_MS = 86_400_000
/** A year-less day that went by this many days ago or fewer is this year's date, already passed. */
const RECENT_PAST_DAYS = 60

const EN_MONTHS: Array<[string, number]> = [
  ['january', 1], ['jan', 1], ['february', 2], ['feb', 2], ['march', 3], ['mar', 3], ['april', 4], ['apr', 4],
  ['may', 5], ['june', 6], ['jun', 6], ['july', 7], ['jul', 7], ['august', 8], ['aug', 8],
  ['september', 9], ['sept', 9], ['sep', 9], ['october', 10], ['oct', 10], ['november', 11], ['nov', 11],
  ['december', 12], ['dec', 12],
]
// Malayalam month names, longest spelling first where one contains another.
const ML_MONTHS: Array<[string, number]> = [
  ['ജനുവരി', 1], ['ഫെബ്രുവരി', 2], ['മാർച്ച്', 3], ['ഏപ്രിൽ', 4], ['മെയ്', 5], ['മേയ്', 5], ['ജൂൺ', 6], ['ജൂലൈ', 7],
  ['ഓഗസ്റ്റ്', 8], ['ആഗസ്റ്റ്', 8], ['സെപ്റ്റംബർ', 9], ['ഒക്ടോബർ', 10], ['നവംബർ', 11], ['ഡിസംബർ', 12],
]
const MONTH_NUMBER = new Map<string, number>([...EN_MONTHS, ...ML_MONTHS])
const MONTH_ALT =
  `(?:(?<![\\p{L}])(?:${EN_MONTHS.map(([n]) => n).join('|')})(?![\\p{L}])|${ML_MONTHS.map(([n]) => n).join('|')})`

/** Old-style Malayalam chillu (consonant + virama + ZWJ) to the single-letter form, so spellings match. */
function normalize(text: string): string {
  return text
    // Squeeze runs of white space (one space, or one newline for a line break) so a huge run cannot slow the patterns.
    // Both patterns are single-pass: no overlapping repeats.
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .replace(/ണ്‍/g, 'ൺ')
    .replace(/ന്‍/g, 'ൻ')
    .replace(/ര്‍/g, 'ർ')
    .replace(/ല്‍/g, 'ൽ')
    .replace(/ള്‍/g, 'ൾ')
    .replace(/‍/g, '')
}

interface RawDate { start: number; end: number; day: number; month: number; year: number | null }

const SUFFIX = '(?:st|nd|rd|th)?'
const YEAR2_OR_4 = '(\\d{4}(?!\\d)|\\d{2}(?![\\d:])(?!\\s*\\p{L}))'

const PATTERNS: Array<{ re: RegExp; read: (m: RegExpExecArray) => Omit<RawDate, 'start' | 'end'> | null }> = [
  {
    // 2027-03-31
    re: /(?<![\d])(\d{4})-(\d{2})-(\d{2})(?![\d])/gu,
    read: (m) => ({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }),
  },
  {
    // 31/03/2027, 31-03-27, 31.03.2027 (day first)
    re: /(?<![\d])(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}(?![\d])|\d{2}(?![\d]))/gu,
    read: (m) => ({ day: Number(m[1]), month: Number(m[2]), year: m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]) }),
  },
  {
    // 31 March 2027, 31st Mar 27, 31 March, 31 മാർച്ച് 2027
    re: new RegExp(`(?<![\\d\\p{L}])(\\d{1,2})${SUFFIX}[\\s-]*(?:of\\s+)?(${MONTH_ALT})\\.?(?:[\\s,'-]+${YEAR2_OR_4})?`, 'giu'),
    read: (m) => ({ day: Number(m[1]), month: MONTH_NUMBER.get(m[2].toLowerCase()) ?? 0, year: m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null }),
  },
  {
    // March 31, 2027 / March 31st / മാർച്ച് 31
    re: new RegExp(`(${MONTH_ALT})\\.?[\\s-]*(\\d{1,2})(?!\\d)${SUFFIX}(?:\\s*(?:,\\s*)?(\\d{4})(?!\\d))?`, 'giu'),
    read: (m) => ({ day: Number(m[2]), month: MONTH_NUMBER.get(m[1].toLowerCase()) ?? 0, year: m[3] ? Number(m[3]) : null }),
  },
]

// A marker right before the date. Strong ones may have a few plain words in
// between ("last date to apply is"); weak ones only a little filler.
const SEP = '[\\s:,\\-\\u2013\\u2014]'
const STRONG_BEFORE =
  '(?<![\\p{L}])(?:valid\\s+(?:till|until|upto|up\\s+to|through|thru)|valid\\s+on\\s+or\\s+before|offers?\\s+(?:ends?|expires?|closes?)|ends?(?:\\s+on)?|expires?(?:\\s+on)?|expiry(?:\\s+date)?|last\\s+date|closes?(?:\\s+on)?|closing\\s+date|deadline)' +
  `|അവസാന\\s*(?:തീയതി|തിയതി|ദിവസം)`
const STRONG_BEFORE_TAIL = new RegExp(`(?:${STRONG_BEFORE})(?:${SEP}+[\\p{L}]+){0,4}${SEP}*$`, 'iu')
const WEAK_BEFORE_TAIL = new RegExp(`(?<![\\p{L}])(?:till|until|upto|up\\s+to|before)${SEP}*(?:(?:on|the|date|is|of)${SEP}+){0,2}$`, 'iu')
// A marker right after the date.
const AFTER_HEAD = new RegExp(
  `^[\\s,.:)\\-\\u2013\\u2014]*(?:(?:is|was)?\\s*(?:the\\s+)?(?:last\\s+date|deadline)(?![\\p{L}])|വരെ|വരേ|vare(?![\\p{L}])|അവസാന\\s*തീയതി|അവസാനിക്കും|(?:ends|expires)(?![\\p{L}]))`,
  'iu',
)

function todayIn(zone: string, now: Date): { y: number; m: number; d: number } {
  let parts: string
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  }
  const [y, m, d] = parts.split('-').map(Number)
  return { y, m, d }
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return false
  const c = new Date(Date.UTC(y, m - 1, d))
  return c.getUTCFullYear() === y && c.getUTCMonth() === m - 1 && c.getUTCDate() === d
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** The sentence around [start, end), cut to EVIDENCE_MAX characters around the date if it is very long. */
function sentenceAround(text: string, start: number, end: number): string {
  // Look only a little way each side: the cut below never keeps more than this, and a whole-text scan per
  // date would be quadratic on a text with thousands of dates.
  const reach = EVIDENCE_MAX * 2
  let a = Math.max(0, start - reach)
  const before = text.slice(a, start)
  const backRe = /[\n!?।]|\.(?=\s)/g
  let bm: RegExpExecArray | null
  while ((bm = backRe.exec(before))) a = Math.max(0, start - reach) + bm.index + 1
  let b = Math.min(text.length, end + reach)
  const fwd = /[\n!?।]|\.(?=\s|$)/.exec(text.slice(end, b))
  if (fwd) b = end + fwd.index + 1
  if (b - a > EVIDENCE_MAX * 2) {
    // Collapse first so spaces do not eat the budget.
    a = Math.max(a, start - 140)
    b = Math.min(b, end + 140)
  }
  let out = text.slice(a, b).replace(/\s+/g, ' ').trim()
  if (out.length > EVIDENCE_MAX) {
    const at = out.indexOf(text.slice(start, end).replace(/\s+/g, ' '))
    const from = Math.max(0, Math.min(at - 100, out.length - EVIDENCE_MAX))
    out = out.slice(from, from + EVIDENCE_MAX).trim()
  }
  return out
}

export function detectValidityDates(text: string, opts: { timeZone: string; now: Date }): FoundValidityDate[] {
  if (typeof text !== 'string' || !text.trim()) return []
  const src = normalize(text)
  const today = todayIn(opts.timeZone, opts.now)
  const maxMs = opts.now.getTime() + YEARS_AHEAD_MAX * 365.25 * DAY_MS
  const minMs = opts.now.getTime() - YEARS_BACK_MAX * 365.25 * DAY_MS

  const raw: RawDate[] = []
  for (const { re, read } of PATTERNS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(src))) {
      if (m[0].length === 0) { re.lastIndex++; continue }
      const r = read(m)
      if (r && r.month >= 1) raw.push({ start: m.index, end: m.index + m[0].length, ...r })
    }
  }
  // Earlier first, longer first; drop anything that overlaps one already taken.
  raw.sort((p, q) => p.start - q.start || (q.end - q.start) - (p.end - p.start))
  const taken: RawDate[] = []
  for (const r of raw) {
    if (taken.length && r.start < taken[taken.length - 1].end) continue
    taken.push(r)
  }

  const found = new Map<number, FoundValidityDate>()
  const untilByDay = new Map<string, Date | null>()
  for (const r of taken) {
    const head = src.slice(Math.max(0, r.start - 90), r.start).replace(/^[\s\S]*\n/, '')
    const tail = src.slice(r.end, r.end + 40)
    const marked = STRONG_BEFORE_TAIL.test(head) || WEAK_BEFORE_TAIL.test(head) || AFTER_HEAD.test(tail)
    if (!marked) continue

    let year = r.year
    if (year === null) {
      // A day that went by in the last 60 days is this year's date, already passed ("offer ends 10 December",
      // read on 19 December). Otherwise the next time this day comes round, today included. 29 February waits
      // for a leap year.
      const todayDay = Date.UTC(today.y, today.m - 1, today.d) / DAY_MS
      let recent: number | null = null
      for (const y of [today.y, today.y - 1]) {
        if (!isRealDate(y, r.month, r.day)) continue
        const back = todayDay - Date.UTC(y, r.month - 1, r.day) / DAY_MS
        if (back >= 1 && back <= RECENT_PAST_DAYS) { recent = y; break }
      }
      if (recent !== null) {
        year = recent
      } else {
        year = today.y
        for (let i = 0; i < 9; i++, year++) {
          if (!isRealDate(year, r.month, r.day)) continue
          if (year > today.y || r.month > today.m || (r.month === today.m && r.day >= today.d)) break
        }
      }
    }
    if (!isRealDate(year, r.month, r.day)) continue
    const key = `${pad(year, 4)}-${pad(r.month)}-${pad(r.day)}`
    // The zone lookup is slow, and a long list repeats the same date: do it once per date.
    let until = untilByDay.get(key)
    if (until === undefined) {
      until = parseValidityInput(key, 'until', opts.timeZone)
      untilByDay.set(key, until)
    }
    if (!until) continue
    const ms = until.getTime()
    if (ms > maxMs || ms < minMs) continue
    if (found.has(ms)) continue
    found.set(ms, { until, evidence: sentenceAround(src, r.start, r.end) })
    // A list this long is a timetable; the caller skips it, so reading on only costs time.
    if (found.size > MAX_FOUND) break
  }
  return [...found.values()]
}
