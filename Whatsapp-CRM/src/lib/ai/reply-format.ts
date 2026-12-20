/**
 * How long and in what tone the customer AI writes, per account. Kept as
 * the keys length / tone / emoji inside ai_configs.style_settings
 * (migration 230, shared with the reply-style checks in reply-style.ts;
 * each side writes only its own keys). Read with plain SQL, so a database
 * without the column behaves as before. With nothing set,
 * replyFormatBlock returns WHATSAPP_REPLY_STYLE unchanged, so existing
 * accounts see no difference.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { WHATSAPP_REPLY_STYLE } from '@/lib/whatsapp/markdown-to-whatsapp'

export const REPLY_LENGTHS = ['short', 'normal', 'detailed'] as const
export const REPLY_TONES = ['default', 'friendly', 'formal'] as const
export const REPLY_EMOJI = ['default', 'none', 'few'] as const

export interface ReplyFormat {
  length: (typeof REPLY_LENGTHS)[number]
  tone: (typeof REPLY_TONES)[number]
  emoji: (typeof REPLY_EMOJI)[number]
}

export const DEFAULT_REPLY_FORMAT: ReplyFormat = { length: 'normal', tone: 'default', emoji: 'default' }

function pick<T extends string>(allowed: readonly T[], v: unknown, fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback
}

export function parseReplyFormat(raw: unknown): ReplyFormat {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    length: pick(REPLY_LENGTHS, o.length, DEFAULT_REPLY_FORMAT.length),
    tone: pick(REPLY_TONES, o.tone, DEFAULT_REPLY_FORMAT.tone),
    emoji: pick(REPLY_EMOJI, o.emoji, DEFAULT_REPLY_FORMAT.emoji),
  }
}

const DEFAULT_LENGTH_LINE =
  '- Keep it short. Two or three sentences is usually enough. This is a chat message, not an email.'

const LENGTH_LINES: Record<ReplyFormat['length'], string> = {
  short: '- Keep it very short: one or two sentences. Give only what was asked; offer more only if the customer asks.',
  normal: DEFAULT_LENGTH_LINE,
  detailed:
    '- A fuller answer is welcome: up to about six short sentences or a short dashed list, with the key details the customer will need. Still a chat message, not an email.',
}

const TONE_LINES: Record<ReplyFormat['tone'], string | null> = {
  default: null,
  friendly: '- Tone: warm and friendly, like a helpful person who knows the customer. Still accurate and to the point.',
  formal:
    '- Tone: polite and respectful. Use respectful forms of address in the customer\'s language (in Malayalam, for example താങ്കൾ, not നീ). No slang.',
}

const EMOJI_LINES: Record<ReplyFormat['emoji'], string | null> = {
  default: null,
  none: '- Use no emoji at all.',
  few: '- At most one emoji per message, and only where it fits naturally.',
}

/** The format block placed last in the customer AI's system prompt. */
export function replyFormatBlock(style: ReplyFormat): string {
  const s = parseReplyFormat(style)
  if (s.length === 'normal' && s.tone === 'default' && s.emoji === 'default') return WHATSAPP_REPLY_STYLE
  const lines = WHATSAPP_REPLY_STYLE.split('\n').map((l) => (l === DEFAULT_LENGTH_LINE ? LENGTH_LINES[s.length] : l))
  const tone = TONE_LINES[s.tone]
  const emoji = EMOJI_LINES[s.emoji]
  if (tone) lines.push(tone)
  if (emoji) lines.push(emoji)
  return lines.join('\n')
}

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: ReplyFormat }>()

export async function replyFormatFor(accountId: string): Promise<ReplyFormat> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value = DEFAULT_REPLY_FORMAT
  try {
    const rows = await prisma.$queryRaw<Array<{ style_settings: unknown }>>(
      Prisma.sql`SELECT style_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseReplyFormat(rows[0]?.style_settings)
  } catch {
    // No column yet (migration 230 not run): defaults, as before.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/**
 * Writes only length / tone / emoji, merged into style_settings so the
 * reply-style checks saved in the same column are kept. No ALTER here.
 * Returns false when the column is missing (migration 230 not run).
 */
export async function setReplyFormat(accountId: string, format: ReplyFormat): Promise<boolean> {
  const clean = parseReplyFormat(format)
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET style_settings = COALESCE(style_settings, '{}'::jsonb) || ${JSON.stringify(clean)}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[reply-format] not saved:', err instanceof Error ? err.message : err)
    return false
  }
}
