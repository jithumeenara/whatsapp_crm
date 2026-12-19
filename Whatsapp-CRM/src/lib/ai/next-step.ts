/**
 * The suggested next step for a chat (conversation-intelligence plan, S6).
 *
 * The model proposes one of a fixed list in the same call that updates the
 * conversation notes (S2); code decides what it may be:
 *
 *  - ask_detail names the first detail the playbook still lacks — chosen in
 *    code from memory, not by the model; none left means offer the step;
 *  - offer_step needs a customer who is at least "interested" (S5) — an
 *    enquiry is answered, not pushed; it carries the playbook's step and,
 *    when the business is closed for the day, when it opens next;
 *  - nothing is pushed on a customer who said no;
 *  - a follow-up after 24 hours of silence is marked as needing a template
 *    (WhatsApp's customer-service window).
 *
 * "observe": shown to staff. "act": the next reply is also told it. Pure.
 */

import type { ConversationMemory } from './conversation-memory'
import { stillToFindOut, type Playbook } from './playbook'
import type { StageReading } from './temperature'

export const NEXT_STEP_MODES = ['off', 'observe', 'act'] as const
export type NextStepMode = (typeof NEXT_STEP_MODES)[number]

export function parseNextStepSettings(raw: unknown): { mode: NextStepMode } {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { mode: NEXT_STEP_MODES.find((m) => m === o.mode) ?? 'off' }
}

export const NEXT_ACTIONS = ['answer', 'ask_detail', 'offer_step', 'callback', 'handover', 'follow_up', 'none'] as const
export type NextAction = (typeof NEXT_ACTIONS)[number]

export interface NextStep {
  action: NextAction
  /** ask_detail: the detail to ask for (playbook label). */
  detail: string | null
  /** offer_step: the step to offer (playbook conversion label). */
  step: string | null
  /** When the business is closed for the day: when it opens next. */
  when: string | null
  /** follow_up after 24 h of customer silence: needs an approved template. */
  needsTemplate: boolean
  reason: string
  /** What the model proposed when code changed it; null when it stood. */
  proposed: NextAction | null
  at: string
}

const DAY_MS = 24 * 60 * 60 * 1000

function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

export function decideNextStep(
  raw: unknown,
  ctx: {
    memory: ConversationMemory
    playbook: Playbook | null
    stage: StageReading | null
    closedUntil: string | null
    lastCustomerAt: Date | null
    now?: Date
  },
): NextStep | null {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const proposed = o ? NEXT_ACTIONS.find((a) => a === o.action) : undefined
  if (!proposed) return null
  const now = ctx.now ?? new Date()
  const unknown = ctx.playbook ? stillToFindOut(ctx.playbook, ctx.memory) : []
  const stage = ctx.stage?.stage ?? null

  let action: NextAction = proposed
  // Said no: nothing is pushed.
  if (stage === 'not_interested' && (action === 'offer_step' || action === 'ask_detail' || action === 'follow_up')) action = 'none'
  if (action === 'ask_detail' && unknown.length === 0) action = ctx.playbook ? 'offer_step' : 'answer'
  // Only asking: answered, not pushed.
  if (action === 'offer_step' && (stage === 'enquiry' || stage === null)) action = unknown.length ? 'ask_detail' : 'answer'

  const silentFor = ctx.lastCustomerAt ? now.getTime() - ctx.lastCustomerAt.getTime() : 0
  return {
    action,
    detail: action === 'ask_detail' ? unknown[0]?.label ?? null : null,
    step: action === 'offer_step' ? ctx.playbook?.conversion.label ?? 'the next step' : null,
    when: action === 'offer_step' || action === 'callback' ? ctx.closedUntil : null,
    needsTemplate: action === 'follow_up' && silentFor > DAY_MS,
    reason: clean(o!.reason, 200),
    proposed: action === proposed ? null : proposed,
    at: now.toISOString(),
  }
}

export function readStoredNextStep(raw: unknown): NextStep | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const action = NEXT_ACTIONS.find((a) => a === o.action)
  if (!action) return null
  const str = (v: unknown) => (typeof v === 'string' ? clean(v, 200) || null : null)
  return {
    action,
    detail: str(o.detail),
    step: str(o.step),
    when: str(o.when),
    needsTemplate: o.needsTemplate === true,
    reason: clean(o.reason, 200),
    proposed: NEXT_ACTIONS.find((a) => a === o.proposed) ?? null,
    at: typeof o.at === 'string' ? o.at : new Date(0).toISOString(),
  }
}

export const NEXT_ACTION_LABEL: Record<NextAction, string> = {
  answer: 'Answer their question',
  ask_detail: 'Ask for a detail',
  offer_step: 'Offer the next step',
  callback: 'Arrange a call back',
  handover: 'Hand to a colleague',
  follow_up: 'Follow up later',
  none: 'Nothing to push',
}

/** Staff-facing one line: "Offer: Book a test drive (opens Monday 9:00 AM)". */
export function describeNextStep(n: NextStep): string {
  if (n.action === 'ask_detail' && n.detail) return `Ask: ${n.detail}`
  if (n.action === 'offer_step' && n.step) return `Offer: ${n.step}${n.when ? ` (opens ${n.when})` : ''}`
  if (n.action === 'follow_up' && n.needsTemplate) return 'Follow up later — needs an approved template (over 24 hours)'
  return NEXT_ACTION_LABEL[n.action]
}

/** What staff screens get: no raw proposal. */
export function nextStepView(n: NextStep | null) {
  return n ? { action: n.action, text: describeNextStep(n), reason: n.reason, needsTemplate: n.needsTemplate, at: n.at } : null
}

/** "act": what the next reply is told. Never more than one thing, never pushy. */
export function nextStepBlock(n: NextStep): string {
  const line =
    n.action === 'ask_detail' && n.detail
      ? `after answering, ask only for: ${n.detail}.`
      : n.action === 'offer_step' && n.step
        ? `after answering, offer: ${n.step}${n.when ? ` — the business opens ${n.when}, so offer that time, not today` : ''}. Once, plainly.`
        : n.action === 'none'
          ? 'they are not interested — answer politely and do not push anything.'
          : n.action === 'answer'
            ? 'answer what they asked; do not push a sale.'
            : ''
  return line ? `NEXT STEP (checked by the business system): ${line} If their latest message changes things, follow their message.` : ''
}

/** What the memory call is asked, when next-step is on. */
export const NEXT_STEP_PROMPT =
  `- next_step: the single best thing for the business to do next. action is one of: ${NEXT_ACTIONS.join(', ')}. reason: one short sentence.`
