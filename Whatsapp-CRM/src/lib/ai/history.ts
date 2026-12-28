/**
 * The recent thread, as the assistant is shown it.
 *
 * Its own earlier replies go back to it every turn, and a model defers to
 * what it said before — "hallucination snowballing" (Zhang et al., ICML
 * 2024). Here that meant three invented programmes, repeated on every
 * later ask. Two things keep an old mistake from coming back:
 *
 *  - A reply's lines that its explanation (ai_meta, reply-sources.ts)
 *    found in no source are left out of what the model is shown.
 *  - The assistant's own turns are marked, so checks that accept "it was
 *    said in this conversation" as a source (the figures check) count
 *    only what the customer and staff said — never what it said itself.
 */

import { normalizeMalayalam } from './term-bridge'

import { actsFromMeta } from './reply-acts-meta'

export interface HistoryTurn {
  role: 'user' | 'model'
  text: string
  /** Written by the assistant, not by the customer or a person. */
  byAssistant?: boolean
  /** This reply asked the "does it fit what you said?" check, with On (turn-decide.ts). */
  checkedFit?: boolean
  /** This reply offered the next step, as read after it was sent (reply-acts.ts). */
  offered?: boolean
}

export interface HistoryRow {
  sender_type: string
  content_text: string | null
  bot_source?: string | null
  ai_meta?: unknown
}

function lineForm(text: string): string {
  return normalizeMalayalam(text)
    .replace(/^[\s>*•\-–\d.)]+/, '')
    .replace(/[*_~`]/g, '')
    .replace(/…$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** The text without the lines found in no source. */
export function withoutUnsupported(text: string, unsupported: readonly string[]): string {
  const bad = unsupported.map(lineForm).filter((u) => u.length >= 10)
  if (bad.length === 0) return text
  return text
    .split('\n')
    .filter((line) => {
      const l = lineForm(line)
      if (l.length < 10) return true
      return !bad.some((u) => l.startsWith(u) || u.startsWith(l) || (u.length >= 15 && l.includes(u)))
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Stands in for the lines of an earlier reply that were left out. */
export const LEFT_OUT_MARKER =
  '[Part of this earlier reply is not shown because it was not found in the business information. That question was already answered: answer it again only if the customer\'s latest message asks it again.]'

/** A reply with the history's markers taken out, in case the model
 *  copied one: they are for the model, never for the customer. */
export function withoutHistoryMarkers(reply: string): string {
  if (!MARKER_HINT.test(reply)) return reply
  return reply
    .split('\n')
    .flatMap((line) => {
      // Only a line that carries a marker is touched.
      if (!MARKER_HINT.test(line)) return [line]
      const rest = line.split(TEAM_MEMBER_MARKER).join('').replace(LEFT_OUT_BRACKETED, '')
      // A copy reworded, without brackets or split over lines: the line goes.
      if (MARKER_HINT.test(rest) || /^[\s*_~]*$/.test(rest)) return []
      return [rest.trim()]
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
const MARKER_HINT = /part of this earlier reply|written by a team member, not by you/i
// Bounded: the marker is about 210 characters, and an unclosed bracket
// must not make this scan the rest of a long line from every start.
const LEFT_OUT_BRACKETED = /[*_]{0,2}\[ ?part of this earlier reply[^\]\n]{0,400}\][*_]{0,2}/gi

/** The turn's text for a person to read (handover notes): the left-out
 *  marker dropped, '' when nothing else was there. */
export function withoutLeftOutMarker(text: string): string {
  return text.split(LEFT_OUT_MARKER).join('').trim()
}

/** Put before a staff member's message in what the model is shown. */
export const TEAM_MEMBER_MARKER = '[Written by a team member, not by you]'

/** The standing rule that goes with the marker (customer-pipeline.ts). */
export const TEAM_MEMBER_RULE = [
  'MESSAGES FROM THE TEAM:',
  `- Lines starting with ${TEAM_MEMBER_MARKER} were written by a person on the team. They are part of the conversation; you did not write them.`,
  '- If the customer\'s latest message answers a question a team member asked, read it as the answer to that question — not as the start of something new. Do not begin a registration, a booking or a list of options because of it. Thank them, and carry on from where the team member left off: help with what that conversation was about, using what they have now told you. If you cannot tell what the team member needed it for, say the team will follow up with them.',
  `- Never begin your own reply with ${TEAM_MEMBER_MARKER}.`,
].join('\n')

/** bot_source values written by the assistant itself (not a chatbot flow):
 *  its replies, and the clarifying question it asks before handing over. */
export const ASSISTANT_SOURCES: ReadonlySet<string> = new Set(['ai_auto_reply', 'ai_clarify'])

function isAssistantReply(row: HistoryRow): boolean {
  return row.sender_type === 'bot' && ((row.bot_source != null && ASSISTANT_SOURCES.has(row.bot_source)) || Boolean(row.ai_meta && typeof row.ai_meta === 'object'))
}

/** Rows oldest first → the turns the model is shown. */
export function historyTurns(rows: readonly HistoryRow[]): HistoryTurn[] {
  const out: HistoryTurn[] = []
  for (const row of rows) {
    if (!row.content_text) continue
    const byAssistant = isAssistantReply(row)
    let text = row.content_text
    if (byAssistant) {
      const unsupported = (row.ai_meta as { unsupported?: unknown } | null)?.unsupported
      if (Array.isArray(unsupported)) {
        const kept = withoutUnsupported(text, unsupported.filter((u): u is string => typeof u === 'string'))
        // Something was left out: say so. With the whole reply gone the
        // question before it looked unanswered, and the model answered
        // it again in its next reply (SP Fort, 2026-12-23).
        if (kept.replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim()) text = kept ? `${kept}\n${LEFT_OUT_MARKER}` : LEFT_OUT_MARKER
      }
      if (!text) continue
    }
    // A person on the team wrote this, not the assistant. Both sit on the
    // business's side of the thread, so both are 'model' turns — and
    // unmarked, the model took a colleague's "may I know your
    // designation?" for its own question, read the customer's answer as
    // a registration step, and asked for a month nobody had mentioned.
    if (row.sender_type === 'agent') text = `${TEAM_MEMBER_MARKER} ${text}`
    const plan = byAssistant ? (row.ai_meta as { plan?: { mode?: unknown; action?: unknown } } | null)?.plan : undefined
    const checkedFit = plan?.mode === 'act' && plan.action === 'check_fit'
    const offered = byAssistant && actsFromMeta(row.ai_meta)?.offers === true
    out.push({ role: row.sender_type === 'customer' ? 'user' : 'model', text, ...(byAssistant ? { byAssistant: true } : {}), ...(checkedFit ? { checkedFit: true } : {}), ...(offered ? { offered: true } : {}) })
  }
  return out
}
