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
    String.raw`\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day)?\b`,
    String.raw`\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*\d{1,2}\b|\b\d{1,2}(st|nd|rd|th)?\s*(of\s*)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b`,
    String.raw`\b\d{1,2}\s*(am|pm)\b|\b\d{1,2}[:.]\d{2}\s*(am|pm)?\b|\bo'?clock\b`,
    String.raw`\b\d{1,2}(st|nd|rd|th)\b|\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b`,
    String.raw`\b(salary|in \d+ days?|after \d+ days?)\b`,
    // Manglish
    String.raw`\b(naale|nale|naaley|nalae|mattannal|mattanal|innu|adutha|aazhcha|azhcha|maasam|masam|vaikunneram|vaikitt?u|raavile|ravile|uchakku|thinkal|chovva|budhan|vyazham|velli|velliyazhcha|shani|shaniyazhcha|njayar|njayarazhcha|shambalam|sambalam|\d{1,2}(nu|inu|aam thiyathi))\b`,
    // Hindi in Latin letters
    String.raw`\b(kal|parso|agle|subah|shaam)\b`,
  ].join('|'),
  'i',
)

const MALAYALAM_TIME = ['നാളെ', 'മറ്റന്നാൾ', 'ഇന്ന്', 'അടുത്ത', 'ആഴ്ച', 'മാസം', 'വൈകുന്നേരം', 'വൈകിട്ട്', 'രാവിലെ', 'ഉച്ചയ്ക്ക്',
  'തിങ്കൾ', 'ചൊവ്വ', 'ബുധൻ', 'വ്യാഴ', 'വെള്ളി', 'ശനി', 'ഞായർ', 'ശമ്പളം', 'മണി', 'തീയതി', 'തിയതി']

/** Cheap check before any AI is spent: does the message name a time at all? */
export function hasTimeWord(text: string | null | undefined): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  if (ASCII_TIME.test(t)) return true
  return MALAYALAM_TIME.some((w) => t.includes(w))
}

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

/** The AI's answer, or null when it is not a usable promise. */
export function parsePromise(raw: string): CustomerPromise | null {
  const m = /\{[\s\S]*\}/.exec(raw ?? '')
  if (!m) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>
  } catch {
    return null
  }
  if (o.found !== true) return null
  const kind = typeof o.kind === 'string' ? o.kind.trim().toLowerCase() : ''
  if (!(PROMISE_KINDS as readonly string[]).includes(kind)) return null
  const what = typeof o.what === 'string' ? cleanLine(maskPhones(o.what.replace(/\s+/g, ' ')), 100) : ''
  if (!what) return null
  const date = typeof o.date === 'string' ? o.date.trim() : ''
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)) return null
  let time: string | null = null
  if (o.time !== null && o.time !== undefined && o.time !== '') {
    const t = typeof o.time === 'string' ? o.time.trim() : ''
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) return null
    time = t
  }
  return { kind: kind as PromiseKind, what, date, time }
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
