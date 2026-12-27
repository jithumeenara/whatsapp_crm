/**
 * Lead AI step 6c: drafts in the style of replies that won sales here.
 *
 * Owner decision 2026-12-27, "style numbers only": code measures how this
 * team writes in chats of leads it won, and the draft prompt gets only those
 * numbers ("about 18 words, ends with one simple question, uses their first
 * name, no emojis"). No word of another customer's chat ever reaches the
 * model, so nothing personal (names, relatives, addresses, medical details)
 * can travel from one customer to another. The message text is read here,
 * measured, and dropped.
 *
 * Won = the rule of Reports and step 6a (status closed, converted_at in the
 * last LOOK_BACK_DAYS days, not hidden, not AI-suggested). Messages: what a
 * person on the team wrote (STAFF_MESSAGE, shared with the practice report),
 * text only, inside that lead's own life (after it was created, up to the
 * sale), at most PER_LEAD per lead. Under MIN_WON such leads: nothing is
 * learned and the draft is written as before.
 *
 * Loader never throws. Read once per account, channel and source per hour.
 * No next/server imports: reachable from the sweep.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { STAFF_MESSAGE } from './practice-report'

export const LOOK_BACK_DAYS = 180
export const MIN_WON = 10
const PER_LEAD = 10
const ROWS = 600
const DAY = 86_400_000
const CACHE_MS = 3_600_000
/** After a failed read, wait this long before trying again (a sweep reads it for every lead). */
const RETRY_MS = 5 * 60_000
const CACHE_MAX = 500

export interface StyleRow {
  lead_id: string
  text: string | null
  contact_name: string | null
}

/** How this team writes when it wins. Numbers and yes/no only, never text. */
export interface BestStyle {
  /** Won leads measured. */
  won: number
  /** Typical message length in words. */
  words: number
  /** Typical sentences per message (1 or 2). */
  sentences: 1 | 2
  /** Most messages end with a question. */
  endsWithQuestion: boolean
  /** Most messages use the customer's own name. */
  usesName: boolean
  /** Share of messages with an emoji: none, some (under half), most. */
  emoji: 'none' | 'some' | 'most'
}

const EMOJI = /\p{Extended_Pictographic}/u

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function nameWords(name: string | null): string[] {
  return String(name ?? '')
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{M}]/gu, '').toLowerCase())
    .filter((w) => w.length >= 2)
}

/** The style of these messages, in numbers. Null when there is too little to measure. Pure. */
export function measureStyle(rows: StyleRow[], won: number): BestStyle | null {
  const msgs = rows
    .map((r) => ({ t: String(r.text ?? '').replace(/\s+/g, ' ').trim(), names: nameWords(r.contact_name) }))
    .filter((m) => m.t.length >= 2)
  if (msgs.length < MIN_WON) return null
  const words = msgs.map((m) => m.t.split(' ').length)
  const sentences = msgs.map((m) => Math.max(1, m.t.split(/[.!?।]+(?:\s|$)/u).filter((p) => p.trim()).length))
  const share = (f: (m: { t: string; names: string[] }) => boolean) => msgs.filter(f).length / msgs.length
  const endsQ = share((m) => /[?？]\s*\p{Extended_Pictographic}*\s*$/u.test(m.t))
  const named = share((m) => {
    const lower = m.t.toLowerCase()
    return m.names.some((n) => lower.includes(n))
  })
  const emoji = share((m) => EMOJI.test(m.t))
  return {
    won,
    words: Math.min(40, Math.max(5, Math.round(median(words)))),
    sentences: median(sentences) > 1.5 ? 2 : 1,
    endsWithQuestion: endsQ >= 0.5,
    usesName: named >= 0.5,
    emoji: emoji === 0 ? 'none' : emoji < 0.5 ? 'some' : 'most',
  }
}

/** The prompt lines for the style; empty when nothing was learned. Pure. */
export function styleBlock(style: BestStyle | null): string {
  if (!style) return ''
  const parts = [
    `about ${style.words} words in ${style.sentences === 1 ? 'one sentence' : 'two short sentences'}`,
    style.endsWithQuestion ? 'end with one simple question' : 'end without pressing for an answer',
    style.usesName ? 'use the customer\'s first name' : '',
    style.emoji === 'none' ? 'no emojis' : style.emoji === 'some' ? 'at most one emoji, and only if it fits' : 'one friendly emoji is fine',
  ]
  return `How this team writes in chats that ended in a sale (measured from ${style.won} won chats): ${parts.filter(Boolean).join('; ')}. Follow that shape, in the customer's own language, within every rule here.`
}

const cache = new Map<string, { at: number; value: BestStyle | null; failed?: boolean }>()

/** The business's winning reply style. Null when it has under MIN_WON such leads, or on any error. */
export async function loadBestStyle(args: { accountId: string; channel: string; source: string | null; now: Date }): Promise<BestStyle | null> {
  const key = `${args.accountId}|${args.channel}|${args.source ?? ''}`
  const hit = cache.get(key)
  if (hit && Math.abs(args.now.getTime() - hit.at) < (hit.failed ? RETRY_MS : CACHE_MS)) return hit.value
  try {
    const since = new Date(args.now.getTime() - LOOK_BACK_DAYS * DAY).toISOString()
    // A person on the team, in the chats of that lead's own customer, while the lead was open.
    const staffText = Prisma.sql`${STAFF_MESSAGE} AND m.content_type = 'text' AND m.content_text IS NOT NULL
        AND m.created_at >= l.created_at AND m.created_at <= l.converted_at`
    const won = Prisma.sql`l.account_id = ${args.accountId}::uuid AND l.status = 'closed' AND l.is_hidden = false
        AND l.ai_suggested = false AND l.converted_at >= ${since}::timestamptz AND l.contact_id IS NOT NULL`
    const joins = Prisma.sql`FROM leads l
        JOIN conversations c ON c.contact_id = l.contact_id AND c.account_id = l.account_id
        JOIN messages m ON m.conversation_id = c.id`
    const [counted, rows] = await Promise.all([
      prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
        SELECT count(DISTINCT l.id)::int AS n ${joins} WHERE ${won} AND ${staffText}
      `),
      prisma.$queryRaw<StyleRow[]>(Prisma.sql`
        SELECT lead_id, text, contact_name FROM (
          SELECT l.id::text AS lead_id, m.content_text AS text, ct.name AS contact_name,
            (c.channel = ${args.channel}) AS same_channel, (l.source IS NOT DISTINCT FROM ${args.source}) AS same_source, m.created_at,
            row_number() OVER (PARTITION BY l.id ORDER BY m.created_at DESC) AS k
          ${joins}
          LEFT JOIN contacts ct ON ct.id = l.contact_id AND ct.account_id = l.account_id
          WHERE ${won} AND ${staffText}
        ) x
        WHERE x.k <= ${PER_LEAD}
        ORDER BY x.same_channel DESC, x.same_source DESC, x.created_at DESC
        LIMIT ${ROWS}
      `),
    ])
    const n = Number(counted[0]?.n ?? 0)
    const value = n < MIN_WON ? null : measureStyle(rows, n)
    if (cache.size >= CACHE_MAX) cache.clear()
    cache.set(key, { at: args.now.getTime(), value })
    return value
  } catch (err) {
    console.warn('[lead-agent] winning reply style not loaded:', err instanceof Error ? err.message : err)
    if (cache.size >= CACHE_MAX) cache.clear()
    cache.set(key, { at: args.now.getTime(), value: null, failed: true })
    return null
  }
}

/** Tests only: forget the cached styles. */
export function clearBestStyleCache(): void {
  cache.clear()
}
