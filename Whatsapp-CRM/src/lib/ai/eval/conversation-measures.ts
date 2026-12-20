/**
 * How the conversation side of the assistant is doing (conversation-
 * intelligence plan, S9) — counted from what the code already records,
 * never guessed by a model:
 *
 *  - repeated questions: of the replies that had conversation memory, how
 *    many first drafts asked for a detail the customer had already given
 *    (caught and redone) and how many replies that went out still did;
 *  - style: first drafts with style problems, and replies that still had
 *    them after the redo (or in "observe", where nothing is redone);
 *  - handovers: how many hand-over notes carried "What we already know",
 *    so the agent did not have to ask again;
 *  - stages: where the conversations touched in the period now stand.
 *
 * Pure: the report reads the rows, this counts them.
 */

import { readReplyChecks } from '../reply-checks'
import { readStoredStage, STAGES, type Stage } from '../temperature'
import { REASON_HEADLINES_LIST } from '../handoff-context'

export const KNOWN_MARKER = 'What we already know'

export interface ConversationMeasures {
  memory_replies: number
  asked_again: number
  still_asked: number
  /** still_asked / memory_replies, 0–100, one decimal; null with no replies. */
  repeat_rate: number | null
  style_checked: number
  style_found: number
  style_left: number
  handover_notes: number
  handover_with_known: number
  /** % of hand-over notes that carried the known facts; null with none. */
  handover_complete: number | null
  stages: Array<{ stage: Stage; count: number }>
  /** Most often re-asked details (memory keys), for the to-do list. */
  asked_again_items: Array<{ text: string; count: number }>
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null)

export function conversationMeasures(input: {
  metas: unknown[]
  notes: Array<string | null>
  stages: unknown[]
}): ConversationMeasures {
  let memory = 0
  let askedAgain = 0
  let stillAsked = 0
  let styleChecked = 0
  let styleFound = 0
  let styleLeft = 0
  const keys = new Map<string, number>()

  for (const m of input.metas) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue
    const c = readReplyChecks((m as Record<string, unknown>).checks)
    if (!c) continue
    if (c.memory) {
      memory++
      if (c.asked_again.length) askedAgain++
      if (c.still_asked) stillAsked++
      for (const k of c.asked_again) keys.set(k, (keys.get(k) ?? 0) + 1)
    }
    styleChecked++
    if (c.style.length) styleFound++
    if (c.style_left) styleLeft++
  }

  let notes = 0
  let withKnown = 0
  for (const n of input.notes) {
    const text = n ?? ''
    const first = text.split('\n')[0].trim()
    if (!REASON_HEADLINES_LIST.includes(first)) continue
    notes++
    if (text.includes(KNOWN_MARKER)) withKnown++
  }

  const stageCounts = new Map<Stage, number>()
  for (const raw of input.stages) {
    const r = readStoredStage(raw)
    if (r) stageCounts.set(r.stage, (stageCounts.get(r.stage) ?? 0) + 1)
  }

  return {
    memory_replies: memory,
    asked_again: askedAgain,
    still_asked: stillAsked,
    repeat_rate: pct(stillAsked, memory),
    style_checked: styleChecked,
    style_found: styleFound,
    style_left: styleLeft,
    handover_notes: notes,
    handover_with_known: withKnown,
    handover_complete: pct(withKnown, notes),
    stages: STAGES.map((stage) => ({ stage, count: stageCounts.get(stage) ?? 0 })),
    asked_again_items: [...keys.entries()]
      .map(([text, count]) => ({ text, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
  }
}
