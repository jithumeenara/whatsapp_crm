/**
 * What the assistant already knows about one conversation
 * (conversation-intelligence plan, S2). Pure: no database, no model.
 *
 * Each reply used to see only the last few messages, so a customer who had
 * given their name, the date they wanted or who it was for could be asked
 * again a few turns later — the single most common way an assistant stops
 * sounding like a person who is listening. After each reply a small model
 * writes down what is known (conversation-memory-update.ts); this file
 * decides what of that is kept, and how the next reply is told about it.
 *
 * The model proposes, code decides:
 *  - a fact is kept only if its evidence — the customer's own words — is
 *    found in what the customer actually wrote (never the business's side);
 *  - a fact checked once is kept after it scrolls out of the recent window,
 *    and a newer checked fact with the same key replaces it;
 *  - ID and card numbers are masked; every string is capped; keys are plain
 *    lower-case words.
 *
 * Any business, any language: keys are whatever the conversation is about
 * (name, preferred_day, budget, licence_type, size…). Only `asksForKnown`
 * knows a handful of common keys, to catch a draft that asks again.
 */

import { fence } from './prompt-fence'
import { maskSensitiveNumbers } from './image-reading'

export const MEMORY_MODES = ['off', 'observe', 'act'] as const
export type MemoryMode = (typeof MEMORY_MODES)[number]

export interface MemorySettings {
  /** off: nothing. observe: written for staff to check, replies unchanged.
   *  act: also given to the assistant, and a draft that asks again is redone once. */
  mode: MemoryMode
}

export function parseMemorySettings(raw: unknown): MemorySettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const mode = MEMORY_MODES.find((m) => m === o.mode)
  return { mode: mode ?? 'off' }
}

export interface MemoryFact {
  /** lower_snake_case: name, phone, preferred_day, budget… */
  key: string
  value: string
  /** The customer's own words it came from. */
  evidence: string
}

export interface ConversationMemory {
  /** What they want, in a few words. */
  want: string | null
  facts: MemoryFact[]
  /** What the business has already asked them. */
  asked: string[]
  /** Items already listed or sent to them (names only). */
  shown: string[]
  /** Concerns they raised (price, distance, timing…). */
  objections: string[]
  /** What is waiting to happen next. */
  open_action: string | null
  /** A short summary of the earlier part of the chat. */
  summary: string | null
}

export const EMPTY_MEMORY: ConversationMemory = {
  want: null,
  facts: [],
  asked: [],
  shown: [],
  objections: [],
  open_action: null,
  summary: null,
}

export const MEMORY_LIMITS = { facts: 15, asked: 12, shown: 20, objections: 5, text: 200, summary: 600 } as const

// Control characters out (one line each); masked; capped.
function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const oneLine = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return maskSensitiveNumbers(oneLine).slice(0, max).trim()
}

function cleanOrNull(value: unknown, max: number): string | null {
  return clean(value, max) || null
}

function cleanList(value: unknown, max: number, previous: readonly string[] = []): string[] {
  const fresh = Array.isArray(value) ? value.map((v) => clean(v, MEMORY_LIMITS.text)).filter(Boolean) : []
  const seen = new Set<string>()
  const out: string[] = []
  // Newest last, so the cap keeps the most recent.
  for (const item of [...previous, ...fresh]) {
    const k = item.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out.slice(-max)
}

const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/

export function memoryKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  // A leading "_" is not trimmed: "__proto__" must fail, not become "proto".
  const k = raw.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+$/g, '').slice(0, 32)
  return KEY_RE.test(k) ? k : null
}

/** For comparing words: case, punctuation, spacing and zero-width joiners
 *  ignored; Malayalam letters and their signs kept. */
function squash(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[​-‍﻿]/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
}

function saidByCustomer(evidence: string, customer: string): boolean {
  const e = squash(evidence)
  return e.length >= 2 && customer.includes(e)
}

const NAME_KEY = /(^|_)(name|peru)($|_)|^patient$/
// Replies that carry no detail, in English, Manglish and Malayalam.
// A bare "no" is dropped too: a "none" fact is then asked again, which is
// safer than remembering an answer the quote cannot show.
const EMPTY_REPLY = new Set([
  'ok', 'okk', 'okay', 'okey', 'ohk', 'k', 'yes', 'yeah', 'ya', 'no', 'ha', 'haa', 'hmm', 'sure', 'please', 'pls',
  'thanks', 'thank', 'you', 'u', 'thankyou', 'a', 'lot', 'sir', 'madam', 'maam', 'mam', 'doctor', 'dr', 'chetta', 'chechi',
  'sheri', 'seri', 'shari', 'athe', 'aa', 'mm', 'illa', 'venda',
  'ശരി', 'ശെരി', 'ഓക്കെ', 'ഓക്കേ', 'ഓകെ', 'അതെ', 'ഉം', 'ഉവ്വ്', 'ആ', 'ശരിയാണ്', 'നന്ദി', 'ഇല്ല', 'വേണ്ട',
  'സാർ', 'സർ', 'മാഡം', 'ഡോക്ടർ', 'ചേട്ടാ', 'ചേച്ചി',
])
// Letters outside Latin: a value may be a translation or transliteration.
const OTHER_SCRIPT = /[^\u0000-\u024f\s\d]/

/**
 * Whether the quote can carry the value (pre-push review, 2026-12-20):
 * "ok" somewhere in the chat must not vouch for a patient's name.
 *  - any digits in the value are in the quote (phone, age, budget);
 *  - a name appears in the quote, unless the quote is in another script;
 *  - otherwise a word of the value is in the quote, or the quote is a real
 *    phrase (two words, six letters) or in another script — so a fair
 *    paraphrase ("car licence" → four-wheeler) is still kept.
 */
/** Numbers as people write them: "15,000" → 15000, "25k" → 25000, and
 *  ":00"/".00" minutes dropped ("4:00 pm" is "4 pm"). */
function numbersIn(text: string): string[] {
  const t = text
    .replace(/(\d),(?=\d{2,3}\b)/g, '$1')
    .replace(/(\d+(?:\.\d+)?)\s*k\b/gi, (_, n: string) => String(Math.round(Number(n) * 1000)))
    .replace(/[:.]00\b/g, '')
  return t.match(/\d+/g) ?? []
}

/** Every number of the value is a whole number in the quote. A phone (10+
 *  digits in all) is compared on its last ten, so "+91" or a leading 0 on
 *  either side does not matter; a part of a number never stands for it. */
function numbersSupported(value: string, evidence: string): boolean {
  const v = numbersIn(value)
  if (!v.length) return true
  const e = numbersIn(evidence)
  const vAll = v.join('')
  const eAll = e.join('')
  if (vAll.length >= 10 && eAll.length >= 10) return vAll.slice(-10) === eAll.slice(-10)
  return v.every((n) => e.includes(n))
}

function evidenceSupports(key: string, value: string, evidence: string): boolean {
  const e = squash(evidence)
  const v = squash(value)
  if (e.split(' ').every((w) => EMPTY_REPLY.has(w))) return false
  if (!numbersSupported(value, evidence)) return false
  // A value that is only a number has just been found in the quote.
  const onlyNumber = /^[\d\s]+$/.test(v) && /\d/.test(v)
  const words = v.split(' ').filter((w) => w.length >= 3 || /\d/.test(w))
  const inQuote = onlyNumber || words.some((w) => e.includes(w))
  const otherScript = OTHER_SCRIPT.test(e) && e.length >= 2
  if (NAME_KEY.test(key)) return inQuote || otherScript
  return inQuote || otherScript || (e.length >= 6 && e.split(' ').length >= 2)
}

/** True when `evidence` appears in the customer's own messages (case,
 *  punctuation and spacing ignored). Shared with lead temperature (S5). */
export function customerSaid(evidence: string, customerTexts: readonly string[]): boolean {
  return saidByCustomer(evidence, ` ${customerTexts.map(squash).join(' | ')} `)
}

/**
 * The model's proposal, made safe. `customerTexts` are the customer's own
 * messages the model was shown; `previous` the memory kept so far.
 */
export function normalizeMemory(
  raw: unknown,
  ctx: { customerTexts: readonly string[]; previous: ConversationMemory | null },
): ConversationMemory {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const prev = ctx.previous ?? EMPTY_MEMORY
  const customer = ` ${ctx.customerTexts.map(squash).join(' | ')} `

  const facts = new Map<string, MemoryFact>()
  for (const f of prev.facts) facts.set(f.key, f)
  if (Array.isArray(o.facts)) {
    for (const item of o.facts) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      const key = memoryKey(r.key)
      const rawEvidence = typeof r.evidence === 'string' ? r.evidence : ''
      const value = clean(r.value, MEMORY_LIMITS.text)
      if (!key || !value || !saidByCustomer(rawEvidence, customer) || !evidenceSupports(key, value, rawEvidence)) continue
      // Re-inserted so a corrected fact moves to the end (newest).
      facts.delete(key)
      facts.set(key, { key, value, evidence: clean(rawEvidence, MEMORY_LIMITS.text).toLowerCase() })
    }
  }

  return {
    want: cleanOrNull(o.want, MEMORY_LIMITS.text) ?? prev.want,
    facts: [...facts.values()].slice(-MEMORY_LIMITS.facts),
    asked: cleanList(o.asked, MEMORY_LIMITS.asked, prev.asked),
    shown: cleanList(o.shown, MEMORY_LIMITS.shown, prev.shown),
    objections: cleanList(o.objections, MEMORY_LIMITS.objections, prev.objections),
    open_action: typeof o.open_action === 'string' ? cleanOrNull(o.open_action, MEMORY_LIMITS.text) : prev.open_action,
    summary: cleanOrNull(o.summary, MEMORY_LIMITS.summary) ?? prev.summary,
  }
}

/** A stored row read back (already normalised once; checked again cheaply). */
export function readStoredMemory(raw: unknown): ConversationMemory {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const facts = Array.isArray(o.facts)
    ? o.facts.flatMap((f) => {
        const r = f && typeof f === 'object' ? (f as Record<string, unknown>) : {}
        const key = memoryKey(r.key)
        const value = clean(r.value, MEMORY_LIMITS.text)
        return key && value ? [{ key, value, evidence: clean(r.evidence, MEMORY_LIMITS.text) }] : []
      })
    : []
  return {
    want: cleanOrNull(o.want, MEMORY_LIMITS.text),
    facts: facts.slice(-MEMORY_LIMITS.facts),
    asked: cleanList(o.asked, MEMORY_LIMITS.asked),
    shown: cleanList(o.shown, MEMORY_LIMITS.shown),
    objections: cleanList(o.objections, MEMORY_LIMITS.objections),
    open_action: cleanOrNull(o.open_action, MEMORY_LIMITS.text),
    summary: cleanOrNull(o.summary, MEMORY_LIMITS.summary),
  }
}

export function isEmptyMemory(m: ConversationMemory): boolean {
  return !m.want && !m.facts.length && !m.asked.length && !m.shown.length && !m.objections.length && !m.open_action && !m.summary
}

/** The block the next reply gets ("act" only). Everything in it came from
 *  the conversation, so it sits inside a CUSTOMER fence. */
export function memoryPromptBlock(m: ConversationMemory): string {
  if (isEmptyMemory(m)) return ''
  const lines: string[] = []
  if (m.want) lines.push(`They want: ${m.want}`)
  if (m.facts.length) {
    lines.push('Known facts:')
    for (const f of m.facts) lines.push(`- ${f.key.replace(/_/g, ' ')}: ${f.value}`)
  }
  if (m.asked.length) lines.push(`Already asked: ${m.asked.join('; ')}`)
  if (m.shown.length) lines.push(`Already shown to them: ${m.shown.join('; ')}`)
  if (m.objections.length) lines.push(`Concerns they raised: ${m.objections.join('; ')}`)
  if (m.open_action) lines.push(`Waiting on: ${m.open_action}`)
  if (m.summary) lines.push(`Earlier in this chat: ${m.summary}`)
  return [
    'ALREADY KNOWN IN THIS CONVERSATION:',
    '- Use these details. Never ask the customer for any of them again, and do not repeat a list they were already shown unless they ask.',
    '- If something you need is missing, ask for only the next one thing.',
    fence('CUSTOMER', lines.join('\n')),
  ].join('\n')
}

// ── A draft that asks again ───────────────────────────────────────────

/** Common details, how a fact key names them, and how a question asks for
 *  them (English, Malayalam, Manglish). Anything else is still told to the
 *  model as known; only these are caught in code. */
const ASKABLE: Array<{ family: string; key: RegExp; ask: RegExp }> = [
  { family: 'name', key: /(^|_)(name|peru)($|_)/, ask: /\byour\s+(full\s+)?name\b|\bname\s+(please|pls)\b|പേര്|\bperu\b/i },
  {
    family: 'phone',
    key: /(^|_)(phone|mobile|number|contact|whatsapp)($|_)/,
    ask: /\b(phone|mobile|contact|whatsapp)\s*(no\.?|number)\b|\bnumber\s+(to|we can)\b|(മൊബൈൽ|ഫോൺ|ബന്ധപ്പെടാനുള്ള)[^?]{0,20}നമ്പർ/i,
  },
  { family: 'email', key: /(^|_)e_?mail($|_)/, ask: /\be-?mail\b|ഇമെയിൽ/i },
  { family: 'location', key: /(^|_)(location|place|city|district|area|address)($|_)/, ask: /\b(your\s+(location|place|city|district|area|address)|where\s+(are\s+you|do\s+you\s+live))\b|സ്ഥലം|ജില്ല|വിലാസം|എവിടെ\s*നിന്ന്/i },
  { family: 'age', key: /(^|_)age($|_)/, ask: /\b(your\s+age|how\s+old)\b|വയസ്സ്|വയസ്/i },
]

function questionSentences(text: string): string[] {
  // A sentence that ends in "?" or a Malayalam question ending (…ാമോ, …ണോ).
  return text
    .split(/(?<=[.!?।\n])\s*/)
    .map((s) => s.trim())
    .filter((s) => s.includes('?') || /ോ\s*$/.test(s))
}

/** Which known details this draft asks for again. Empty = fine. */
export function asksForKnown(draft: string, m: ConversationMemory): string[] {
  if (!draft || !m.facts.length) return []
  const known = ASKABLE.filter((a) => m.facts.some((f) => a.key.test(f.key)))
  if (!known.length) return []
  const questions = questionSentences(draft)
  const hit = new Set<string>()
  for (const q of questions) for (const a of known) if (a.ask.test(q)) hit.add(a.family)
  return [...hit]
}

/** The correction for the one retry. Names what was asked, not the values
 *  (those are already in the fenced block). */
export function askAgainCorrection(families: readonly string[]): string {
  return `CORRECTION: your draft asked the customer for their ${families.join(' and ')} again. They already gave it — it is in ALREADY KNOWN IN THIS CONVERSATION above. Write the reply again using it, without asking for it.`
}
