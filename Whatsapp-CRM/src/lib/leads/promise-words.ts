/**
 * Lead AI step 3, part B - the pure parts of "the customer gave their word".
 *
 * A customer who writes "I'll pay on Friday", "നാളെ വരാം" or "salary
 * kittiyal 5nu adakkam" has made a promise with a day on it. The sweep turns
 * it into a follow-up for the lead's owner (promise-words-store.ts); these
 * functions decide which messages are worth one small AI call, read the
 * AI's answer, and turn the day it names into a time in the business's zone.
 *
 * A request for US to call THEM is not handled here: the customer assistant's
 * schedule_callback tool already books that.
 * No next/server imports.
 */
import { zonedInstant } from '@/lib/agents/zoned-time'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'

export const PROMISE_KINDS = ['pay', 'visit', 'send', 'decide', 'call_us', 'buy', 'other'] as const
export type PromiseKind = (typeof PROMISE_KINDS)[number]

export interface CustomerPromise {
  kind: PromiseKind
  /** Short English phrase: "pay the course fee". */
  what: string
  /** YYYY-MM-DD in the business's zone. */
  date: string
  /** HH:MM, or null when no time of day was said. */
  time: string | null
}

const ASCII_TIME = new RegExp(
  [
    // English
    String.raw`\b(today|tonight|tomorrow|tmrw|tmr|tomo|day after|next (week|month|mon|tue|wed|thu|fri|sat|sun)\w*|this (week|weekend|evening|morning|month)|weekend|month end|end of (the )?month)\b`,
    String.raw`\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b`,
    String.raw`\b(morning|evening|afternoon|night)\b`,
    String.raw`\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*\d{1,2}\b|\b\d{1,2}(st|nd|rd|th)?\s*(of\s*)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b`,
    // Times: "4pm", "4:30", "4.30 pm" - but not a price such as "12.50".
    String.raw`\b\d{1,2}\s*(am|pm)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\.\d{2}\s*(am|pm)\b|\bo'?clock\b`,
    String.raw`\b\d{1,2}(st|nd|rd|th)\b|\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b`,
    String.raw`\b(salary|in (a|one|\d+) (days?|weeks?)|after \d+ days?|within \d+ days?)\b`,
    // Manglish
    String.raw`\b(naale|nale|naaley|nalae|naalekku|nalekku|mattannal|mattanal|innu|adutha|aazhcha|azhcha|maasam|masam|divasam|dhivasam|kazhinju|kazhinj|vaikunneram|vaikitt?u|raavile|ravile|uchakku|thinkal|chovva|budhan|vyazham|velli|velliyazhcha|shani|shaniyazhcha|njayar|njayarazhcha|shambalam|sambalam|\d{1,2}\s*-?\s*(nu|inu|aam thiyathi))\b`,
    // Hindi in Latin letters
    String.raw`\b(kal|parso|agle|subah|shaam)\b`,
  ].join('|'),
  'i',
)

/**
 * Malayalam stems, matched inside words (Malayalam has no \b). Weekdays are
 * cut before the final chillu so both "തിങ്കൾ" and "തിങ്കളാഴ്ച" match, and
 * "ാഴ്ച" (the vowel sign) catches "ഒരാഴ്ച", "തിങ്കളാഴ്ച" and the rest.
 */
const MALAYALAM_TIME = ['നാളെ', 'മറ്റന്നാ', 'ഇന്ന്', 'അടുത്ത', 'ആഴ്ച', 'ാഴ്ച', 'മാസ', 'ദിവസ', 'കഴിഞ്ഞ്', 'വൈകുന്നേരം', 'വൈകിട്ട',
  'രാവിലെ', 'ഉച്ചയ്ക്ക', 'തിങ്ക', 'ചൊവ്വ', 'ബുധ', 'വ്യാഴ', 'വെള്ളി', 'ശനി', 'ഞായ', 'ശമ്പള', 'മണി', 'തീയതി', 'തിയതി']

/** Old-style chillu (consonant + virama + ZWJ) written as the one-letter chillu, so stems match either spelling. */
const LEGACY_CHILLU: Array<[string, string]> = [
  ['\u0d23\u0d4d\u200d', '\u0d7a'], ['\u0d28\u0d4d\u200d', '\u0d7b'], ['\u0d30\u0d4d\u200d', '\u0d7c'],
  ['\u0d32\u0d4d\u200d', '\u0d7d'], ['\u0d33\u0d4d\u200d', '\u0d7e'],
]

function normalMalayalam(t: string): string {
  let out = t.normalize('NFC')
  for (const [old, now] of LEGACY_CHILLU) out = out.split(old).join(now)
  return out.replace(/[\u200c\u200d]/g, '')
}

/** Cheap check before any AI is spent: does the message name a time at all? */
export function hasTimeWord(text: string | null | undefined): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  if (ASCII_TIME.test(t)) return true
  const ml = normalMalayalam(t)
  return MALAYALAM_TIME.some((w) => ml.includes(w))
}

/**
 * A rough superset of hasTimeWord for SQL (Postgres ~*), so the newest-first
 * candidate list is not filled up by messages that name no time at all.
 */
export const SQL_TIME_HINT = [
  '[0-9]', 'today', 'tonight', 'tomorrow', 'tmr', 'tomo', 'day after', 'week', 'month', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun',
  'morning', 'evening', 'afternoon', 'night', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
  'clock', 'salary', 'days', 'naal', 'nale', 'nalae', 'mattan', 'innu', 'adutha', 'azhcha', 'masam', 'maasam', 'divas', 'dhivas',
  'kazhinj', 'vaiku', 'vaikit', 'ravile', 'raavile', 'uchak', 'thinkal', 'chovva', 'budhan', 'vyazham', 'velli', 'shani', 'njayar',
  'shambal', 'sambal', 'kal', 'parso', 'agle', 'subah', 'shaam', ...MALAYALAM_TIME,
].join('|')

export function promiseSystemPrompt(): string {
  return [
    "You read the newest message a CUSTOMER wrote to a business, with a little of the chat before it.",
    'Decide whether, in that newest message, the customer commits to doing something themselves on a day they name or clearly mean: pay, come or visit, send something (documents, details), decide or confirm, call the business, buy.',
    'Not a promise: a question; something the business promised; a request that the business call them (kind "call_back"); a vague time ("later", "soon", "some day"); something that already happened.',
    'Work the day out from the message date you are given ("tomorrow", "Friday", "on the 5th", "next week" = the Monday after). Malayalam, Manglish, Hindi and English all count.',
    'Reply with ONE JSON object and nothing else:',
    '{"found":true|false,"kind":"pay|visit|send|decide|call_us|buy|call_back|other","what":"a short English phrase, e.g. pay the course fee","date":"YYYY-MM-DD" or null,"time":"HH:MM" (24h) or null}',
    'If no day can be worked out, found is false. Never copy phone numbers or ID numbers.',
  ].join('\n')
}

export type PromiseAnswer =
  | { status: 'promise'; value: CustomerPromise }
  /** The AI read it and there is no usable promise: a real "no". */
  | { status: 'none' }
  /** Empty, cut off or not JSON: nothing was learned, ask again later. */
  | { status: 'unreadable' }

const LINK_OR_HANDLE = /https?:|www\.|\.(com|in|net|org|io|me|ly)\b|@\w/i

/** The AI's answer, telling a real "no" apart from an answer that could not be read. */
export function readPromiseAnswer(raw: string): PromiseAnswer {
  const m = /\{[\s\S]*\}/.exec(raw ?? '')
  if (!m) return { status: 'unreadable' }
  let o: Record<string, unknown>
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>
  } catch {
    return { status: 'unreadable' }
  }
  if (typeof o.found !== 'boolean') return { status: 'unreadable' }
  if (o.found !== true) return { status: 'none' }
  const kind = typeof o.kind === 'string' ? o.kind.trim().toLowerCase() : ''
  // call_back: the customer assistant's schedule_callback books that one.
  if (!(PROMISE_KINDS as readonly string[]).includes(kind)) return { status: 'none' }
  const what = typeof o.what === 'string' ? cleanLine(maskPhones(o.what.replace(/\s+/g, ' ')), 100) : ''
  // A link or @handle never goes into a title that staff alerts carry.
  if (!what || LINK_OR_HANDLE.test(what)) return { status: 'none' }
  const date = typeof o.date === 'string' ? o.date.trim() : ''
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)) return { status: 'none' }
  // A time it cannot read is dropped; the day still holds (10:00 is used).
  const t = typeof o.time === 'string' ? o.time.trim() : ''
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/.test(t) ? t : null
  return { status: 'promise', value: { kind: kind as PromiseKind, what, date, time } }
}

/** The AI's answer, or null when it is not a usable promise. */
export function parsePromise(raw: string): CustomerPromise | null {
  const a = readPromiseAnswer(raw)
  return a.status === 'promise' ? a.value : null
}

/** No time said: this hour of the morning on that day. */
export const DEFAULT_TIME = '10:00'
const YEAR_MS = 365 * 86_400_000
const HOUR_MS = 3_600_000

/**
 * When the follow-up is due, in the business's zone. Null when it has
 * passed or is more than a year away. "Today" with no time, said after ten
 * in the morning, is an hour from now.
 */
export function dueFromPromise(p: CustomerPromise, tz: string, now: Date): Date | null {
  const at = zonedInstant(tz, p.date, p.time ?? DEFAULT_TIME)
  if (!at) return null
  if (at.getTime() > now.getTime() + YEAR_MS) return null
  if (at.getTime() > now.getTime()) return at
  if (p.time === null) {
    const later = new Date(now.getTime() + HOUR_MS)
    const endOfDay = zonedInstant(tz, p.date, '23:59')
    if (endOfDay && later.getTime() <= endOfDay.getTime()) return later
  }
  return null
}

export function promiseTitle(p: CustomerPromise): string {
  return cleanLine(`Customer said they would ${p.what}`, 120)
}
