/**
 * Rebuild phase 2 in Practice mode: read the message (turn-understand.ts)
 * and decide a plan (turn-decide.ts) BESIDE the normal reply, so the owner
 * can compare for a week what the new engine would do with what the
 * assistant did. The reply does not change. The plan is kept with the
 * reply in messages.ai_meta, for staff (Sources) and the quality figures.
 *
 * Runs only on a live chat, with the switch on (turn-plan-store.ts) and a
 * Gemini key. Never throws; a failed reading is kept as "not understood".
 * Customer words kept: the short "want" and, for a fit check, "ask" (120
 * characters each), which staff can see in the chat anyway. "ask" also goes
 * into this reply's plan block, marked as the customer's words.
 */

import { loadSearchableTables } from './table-search-store'
import { playbookFor } from './playbook-store'
import { understandSettingsFor } from './turn-plan-store'
import { understandTurn, INTENTS, EMOTIONS, type Intent, type Emotion } from './turn-understand'
import { decideReply, planLogLine, REPLY_PLANS, type ReplyPlan, type ReplyPlanAction } from './turn-decide'
import type { NextStep } from './next-step'

const RULES: ReadonlyArray<ReplyPlan['rule']> = ['emergency_code', 'emergency_model', 'awaiting_person', 'wants_person', 'angry', 'thanks_or_bye', 'doesnt_fit', 'next_step', 'default']

/** What is stored in ai_meta.plan. */
export interface StoredPlan {
  /** observe: kept beside the reply. act: the reply followed it (turn-act.ts). */
  mode: 'observe' | 'act'
  understood: boolean
  /** Why it was not understood (timeout, malformed, failed), when not. */
  error?: string
  action: ReplyPlanAction
  rule: ReplyPlan['rule']
  ask: string | null
  step: string | null
  /** The playbook's first step this reply starts from (rebuild phase 3), when one matched. */
  first?: string | null
  /** One of the last two replies offered the next step, as read after it was sent (reply-acts.ts). */
  offeredBefore?: boolean
  intent: Intent | null
  emotion: Emotion | null
  red_flag: boolean
  wants_person: boolean
  tables: string[]
  want: string
  ms: number
}

export async function startPractice(args: {
  accountId: string
  /** Read only when Practice is on, inside the guard: decrypting can throw
   *  (a key saved under an older secret), and that must never stop a reply. */
  geminiApiKey: () => string | null
  /** A live chat (auto-reply or a chatbot step), not a draft, test or eval. */
  live: boolean
  history: ReadonlyArray<{ role: 'user' | 'model'; text: string; checkedFit?: boolean; byAssistant?: boolean; offered?: boolean }>
  customerMessage: string
  awaitingHuman: boolean
  nextStep: NextStep | null
}): Promise<StoredPlan | null> {
  try {
    if (!args.live) return null
    const { mode } = await understandSettingsFor(args.accountId)
    if (mode === 'off') return null
    const apiKey = args.geminiApiKey()
    if (!apiKey) return null
    // The history already ends with this message: send it once.
    const history = args.history.at(-1)?.role === 'user' && args.history.at(-1)?.text.trim() === args.customerMessage.trim() ? args.history.slice(0, -1) : args.history
    const [tables, playbook] = await Promise.all([
      loadSearchableTables(args.accountId).catch(() => []),
      // Only a playbook the owner switched on (rebuild phase 3 rows).
      playbookFor(args.accountId).catch(() => null),
    ])
    const firstSteps = playbook?.first_steps ?? []
    const read = await understandTurn({
      accountId: args.accountId,
      apiKey,
      history,
      customerMessage: args.customerMessage,
      tableNames: tables.map((t) => t.name),
      ...(firstSteps.length
        ? { situations: firstSteps.map((r) => r.when), further: firstSteps.map((r) => r.further), urgentAlso: firstSteps.map((r) => r.urgent).filter(Boolean) }
        : {}),
    })
    const u = read.ok ? read.understanding : null
    // The code's emergency check already ran before this turn could reach
    // here: a message it caught never gets a reply, so it is false here.
    const plan = decideReply(u, { emergencyByCode: false, awaitingHuman: args.awaitingHuman, nextStep: args.nextStep, firstSteps, fitChecked: args.history.some((t) => t.checkedFit === true) })
    console.log(`[turn-plan] practice · ${planLogLine(u, plan)} · ${read.latencyMs}ms`)
    return {
      mode: 'observe',
      understood: Boolean(u),
      ...(read.ok ? {} : { error: read.error }),
      action: plan.action,
      rule: plan.rule,
      ask: plan.ask,
      step: plan.step,
      ...(plan.first ? { first: plan.first } : {}),
      ...(args.history.filter((t) => t.byAssistant).slice(-2).some((t) => t.offered) ? { offeredBefore: true } : {}),
      intent: u?.intent ?? null,
      emotion: u?.emotion ?? null,
      red_flag: u?.redFlag ?? false,
      wants_person: u?.wantsPerson ?? false,
      tables: u?.tables ?? [],
      want: u?.want ?? '',
      ms: read.latencyMs,
    }
  } catch (err) {
    console.warn('[turn-plan] practice skipped:', err instanceof Error ? err.message : err)
    return null
  }
}

/** Read back from stored ai_meta; anything unknown becomes the harmless value. */
export function readStoredPlan(raw: unknown): StoredPlan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
  return {
    mode: o.mode === 'act' ? 'act' : 'observe',
    understood: o.understood === true,
    ...(typeof o.error === 'string' ? { error: str(o.error, 20) } : {}),
    action: REPLY_PLANS.find((a) => a === o.action) ?? 'answer',
    rule: RULES.find((r) => r === o.rule) ?? 'default',
    ask: str(o.ask, 120) || null,
    step: str(o.step, 120) || null,
    first: str(o.first, 160) || null,
    intent: INTENTS.find((i) => i === o.intent) ?? null,
    emotion: EMOTIONS.find((e) => e === o.emotion) ?? null,
    red_flag: o.red_flag === true,
    wants_person: o.wants_person === true,
    tables: Array.isArray(o.tables) ? o.tables.filter((t): t is string => typeof t === 'string').slice(0, 3).map((t) => t.slice(0, 60)) : [],
    want: str(o.want, 120),
    ms: typeof o.ms === 'number' && Number.isFinite(o.ms) ? o.ms : 0,
  }
}

/** How long a finished reply waits for a reading still running. Usually it is long done. */
export const PRACTICE_GRACE_MS = 400

/** The plan if it is ready within the grace, else null: Practice never holds up a customer for long. */
export function practiceWithin(practice: Promise<StoredPlan | null>, ms: number): Promise<StoredPlan | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) })
  return Promise.race([practice, late]).finally(() => clearTimeout(timer))
}
