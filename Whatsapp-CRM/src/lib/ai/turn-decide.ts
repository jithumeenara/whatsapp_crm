/**
 * Rebuild phase 2, step 2: DECIDE what this reply does, in code
 * (docs/plans/customer-ai-engine-rebuild-plan.md).
 *
 * Input: what the understand call read in this message (turn-understand.ts),
 * code's own emergency check, whether the thread already waits for a person,
 * and the next step the conversation notes suggested (next-step.ts, S6).
 * Output: exactly one plan from a fixed list, plus at most one question.
 *
 * The rules, in order:
 *  1. Danger to life or health → emergency (code's check, or the model's).
 *  2. Already waiting for a person → answer only: no new offers and no
 *     repeated promise.
 *  3. They asked for a person → offer one.
 *  4. Angry → calm acknowledgement, then offer a person.
 *  5. Thanks or goodbye → close warmly, push nothing.
 *  6. Otherwise the conversation's next step: ask one detail, offer the
 *     business's next step, or offer a call back; else just answer.
 *
 * Pure: no database, no model. Works for any business.
 */

import type { NextStep } from './next-step'
import type { FirstStep } from './playbook'
import type { Understanding } from './turn-understand'

export const REPLY_PLANS = ['emergency', 'answer', 'answer_and_ask', 'offer_step', 'offer_person', 'calm_and_offer_person', 'close', 'check_fit'] as const
export type ReplyPlanAction = (typeof REPLY_PLANS)[number]

export interface ReplyPlan {
  action: ReplyPlanAction
  /** answer_and_ask: the one detail to ask for. */
  ask: string | null
  /** offer_step: the business's next step ("Book a test drive"). */
  step: string | null
  /** Where this business starts for this kind of request (playbook row,
   *  rebuild phase 3), when one matched and they did not ask past it. */
  first: string | null
  /** Which rule decided it, for the log and for staff. */
  rule: 'emergency_code' | 'emergency_model' | 'awaiting_person' | 'wants_person' | 'angry' | 'thanks_or_bye' | 'doesnt_fit' | 'next_step' | 'default'
}

export interface DecideContext {
  /** detectEmergency() on the newest message found something. */
  emergencyByCode: boolean
  /** The thread is already handed over / pending a person. */
  awaitingHuman: boolean
  /** The stored next step for this conversation, or null. */
  nextStep: NextStep | null
  /** The playbook's first-step rows, in the order understand was shown them. */
  firstSteps?: readonly FirstStep[]
  /** A fit check was already asked in this chat (with On): never twice. */
  fitChecked?: boolean
}

export function decideReply(u: Understanding | null, ctx: DecideContext): ReplyPlan {
  const plan = (action: ReplyPlanAction, rule: ReplyPlan['rule'], extra: Partial<Pick<ReplyPlan, 'ask' | 'step' | 'first'>> = {}): ReplyPlan => ({ action, ask: null, step: null, first: null, rule, ...extra })

  if (ctx.emergencyByCode) return plan('emergency', 'emergency_code')
  if (u?.redFlag) return plan('emergency', 'emergency_model')
  if (ctx.awaitingHuman) return plan('answer', 'awaiting_person')
  if (!u) return plan('answer', 'default')
  if (u.wantsPerson) return plan('offer_person', 'wants_person')
  if (u.emotion === 'angry') return plan('calm_and_offer_person', 'angry')
  if (u.intent === 'thanks_or_bye') return plan('close', 'thanks_or_bye')
  // They ask for something that does not fit what they said before (a
  // nerve doctor for a diabetic wound): check once before going ahead.
  if (u.doesntFit && !ctx.fitChecked) return plan('check_fit', 'doesnt_fit', { ask: u.fitNote || null })

  // 7. A playbook row matched and they did not ask past it: start where
  //    this business starts (headache → general OP, not a specialist).
  const row = u.situation && !u.further ? ctx.firstSteps?.[u.situation - 1] : undefined
  const first = row?.first ? { first: row.first } : {}

  const n = ctx.nextStep
  if (n?.action === 'ask_detail' && n.detail) return plan('answer_and_ask', 'next_step', { ask: n.detail, ...first })
  if (n?.action === 'offer_step' && n.step) return plan('offer_step', 'next_step', { step: n.step, ...first })
  if (n?.action === 'callback' || n?.action === 'handover') return plan('offer_person', 'next_step')
  return plan('answer', 'default', first)
}

/** One log line, no customer words: what was read and what code decided. */
export function planLogLine(u: Understanding | null, p: ReplyPlan): string {
  const read = u ? `intent=${u.intent} emotion=${u.emotion} redFlag=${u.redFlag} person=${u.wantsPerson} tables=${u.tables.length}` : 'not-understood'
  return `${read} → ${p.action} (${p.rule})`
}

// ── Words for staff (Inbox → Sources, Practice box). Client-safe: types only above. ──

export const PLAN_LABEL: Record<ReplyPlanAction, string> = {
  emergency: 'Treat as an emergency',
  answer: 'Just answer',
  answer_and_ask: 'Answer, then ask one thing',
  offer_step: 'Answer, then offer the next step',
  offer_person: 'Offer a colleague',
  calm_and_offer_person: 'Calm them first, then offer a colleague',
  close: 'Close warmly, push nothing',
  check_fit: 'Check it fits what they said before',
}

export const INTENT_LABEL: Record<string, string> = {
  question: 'a question',
  wants_action: 'wants something done',
  complaint: 'a complaint',
  small_talk: 'small talk',
  thanks_or_bye: 'thanks or goodbye',
  other: 'other',
}
