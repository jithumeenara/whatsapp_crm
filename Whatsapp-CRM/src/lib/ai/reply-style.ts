/**
 * Replies that read like a person (conversation-intelligence plan, S3, with
 * human-like plan part 2). Pure: no database, no model.
 *
 *  - A greeting only when a conversation or a business day begins, for the
 *    time of day where the business is — never the server's clock.
 *  - After the reply is written, code checks three things a person would
 *    never do: ask several questions at once, answer in another script
 *    than the customer wrote in, or say hello again mid-conversation.
 *    "act" redoes such a draft once; "observe" only logs it.
 *
 * Any business, any language.
 */

import { localDate, offsetAt } from '@/lib/agents/zoned-time'
import { scriptOf } from './language'

export const STYLE_MODES = ['off', 'observe', 'act'] as const
export type StyleMode = (typeof STYLE_MODES)[number]
export interface StyleSettings {
  /** off: prompt rules only. observe: drafts that break a rule are logged.
   *  act: such a draft is written again once. */
  checks: StyleMode
}

export function parseStyleSettings(raw: unknown): StyleSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { checks: STYLE_MODES.find((m) => m === o.checks) ?? 'off' }
}

// ── Time of day and sessions ──────────────────────────────────────────

export type PartOfDay = 'morning' | 'afternoon' | 'evening' | 'night'

/** Hour 0–23 where the business is; null when the zone is unusable. */
export function localHour(now: Date, timezone: string): number | null {
  const off = offsetAt(timezone, now)
  if (off == null) return null
  return new Date(now.getTime() + off).getUTCHours()
}

export function partOfDay(now: Date, timezone: string): PartOfDay {
  const h = localHour(now, timezone) ?? 12
  if (h >= 5 && h < 12) return 'morning'
  if (h >= 12 && h < 17) return 'afternoon'
  if (h >= 17 && h < 22) return 'evening'
  return 'night'
}

/** Silence long enough that writing again is starting over. */
export const SESSION_GAP_MS = 6 * 60 * 60 * 1000

/** A new conversation, a long silence, or a new day where the business is. */
export function isNewSession(previousAt: Date | null, now: Date, timezone: string): boolean {
  if (!previousAt) return true
  if (now.getTime() - previousAt.getTime() >= SESSION_GAP_MS) return true
  const a = localDate(timezone, previousAt)
  const b = localDate(timezone, now)
  return Boolean(a && b && a !== b)
}

/** The greeting rule for this one reply. */
export function greetingBlock(args: { newSession: boolean; part: PartOfDay }): string {
  if (!args.newSession) {
    return 'GREETING: this conversation is already under way. Do not greet again (no "hello", "hi", "good morning", "നമസ്കാരം"); go straight to the answer.'
  }
  const when =
    args.part === 'night'
      ? 'It is late at night where the business is: use a plain hello in their language, not "good morning" and not "good night" (that is a farewell).'
      : `It is ${args.part} where the business is: you may say good ${args.part}, or a plain hello, in their language.`
  return `GREETING: this is the start of the conversation (or of a new day). Open with one short greeting in their language, then answer in the same message. ${when}`
}

// ── Checks on the written reply ───────────────────────────────────────

export type StyleIssue = 'many_questions' | 'wrong_script' | 'greeted_again'

function questionCount(text: string): number {
  return text
    .split(/(?<=[.!?।\n])\s*/)
    .filter((s) => s.includes('?')).length
}

const GREETING_START =
  /^[\s*_"'“]*(?:hi|hello|hey|hai|greetings|good\s+(?:morning|afternoon|evening)|namaskaram|namaste|നമസ്കാരം|നമസ്തേ|ഹലോ|ഹായ്|സുപ്രഭാതം|ശുഭ\s*(?:ദിനം|സായാഹ്നം|ഉച്ച))(?![\p{L}\p{M}])/iu

/**
 * Share of the reply's letters in `script`, against Latin letters. A
 * department or product name in English inside a Malayalam reply is normal.
 */
function scriptShare(text: string, test: RegExp): number {
  const own = (text.match(new RegExp(test.source, 'gu')) ?? []).length
  const latin = (text.match(/[A-Za-z]/g) ?? []).length
  return own + latin === 0 ? 1 : own / (own + latin)
}

export function styleIssues(reply: string, ctx: { customerMessage: string; newSession: boolean; fixedLanguage?: boolean }): StyleIssue[] {
  const issues: StyleIssue[] = []
  if (!reply.trim()) return issues
  if (questionCount(reply) > 1) issues.push('many_questions')
  if (!ctx.fixedLanguage) {
    const script = scriptOf(ctx.customerMessage)
    if (script && script.name !== 'Latin' && scriptShare(reply, script.test) < 0.3) issues.push('wrong_script')
  }
  if (!ctx.newSession && GREETING_START.test(reply)) issues.push('greeted_again')
  return issues
}

export function styleCorrection(issues: readonly StyleIssue[]): string {
  const lines = ['CORRECTION — write the reply again, same content, fixing:']
  if (issues.includes('many_questions')) lines.push('- It asked more than one question. Answer first, then ask only the one most important question.')
  if (issues.includes('wrong_script')) lines.push("- It was not in the customer's language and script. Reply in the language and script of their latest message.")
  if (issues.includes('greeted_again')) lines.push('- It greeted them again in the middle of the conversation. Do not greet; start with the answer.')
  return lines.join('\n')
}
