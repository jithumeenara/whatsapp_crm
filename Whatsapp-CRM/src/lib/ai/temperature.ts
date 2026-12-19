/**
 * Lead temperature (conversation-intelligence plan, S5).
 *
 * How far along a customer is — enquiry, interested, qualified, hot, or not
 * interested — with the customer's own words as evidence. The model
 * proposes it in the same call that updates the conversation notes (S2);
 * code decides:
 *
 *  - every quote must appear in the customer's own messages;
 *  - anything above "enquiry" needs at least one such quote;
 *  - "qualified" needs at least two details they gave (memory facts);
 *  - "hot" needs a real buying move (a timeline, or asking how to go
 *    ahead) and at least one detail — an FAQ-only chat is never hot;
 *  - "converted" is never the model's call: it comes from the lead itself.
 *
 * Mapping to the lead's score, and whether it may be changed at all, is
 * also here: never over a score a person chose (see mayApplyScore).
 * Pure — no database.
 */

import { customerSaid, type ConversationMemory } from './conversation-memory'

export const STAGES = ['enquiry', 'interested', 'qualified', 'hot', 'not_interested'] as const
export type Stage = (typeof STAGES)[number]

export const TEMPERATURE_MODES = ['off', 'observe', 'act'] as const
export type TemperatureMode = (typeof TEMPERATURE_MODES)[number]

export interface TemperatureSettings {
  /** off: nothing. observe: read and shown to staff. act: may also set the lead's score. */
  mode: TemperatureMode
}

export function parseTemperatureSettings(raw: unknown): TemperatureSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return { mode: TEMPERATURE_MODES.find((m) => m === o.mode) ?? 'off' }
}

/** What the model may tag. Anything else is dropped. */
export const SIGNALS = [
  'asked_price',
  'asked_availability',
  'gave_timeline',
  'asked_how_to_proceed',
  'gave_details',
  'compared_options',
  'raised_objection',
  'said_no',
] as const
export type Signal = (typeof SIGNALS)[number]

/** A buying move strong enough for "hot". */
const HOT_MOVES: readonly Signal[] = ['gave_timeline', 'asked_how_to_proceed']

export const STAGE_LIMITS = { evidence: 3, text: 200 } as const

export interface StageReading {
  stage: Stage
  reason: string
  /** The customer's own words, checked. */
  evidence: string[]
  signals: Signal[]
  /** What the model proposed when code lowered it; null when it stood. */
  proposed: Stage | null
  at: string
  /** The score this reading last put on a lead ("act"), so a later reading
   *  can tell its own value from one a person chose. */
  applied?: { lead_id: string; score: string } | null
}

function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

const RANK: Record<Stage, number> = { not_interested: 0, enquiry: 1, interested: 2, qualified: 3, hot: 4 }

/**
 * The model's proposal, decided in code. `previous` keeps a reading when
 * the model gives none; `memory` is the notes just saved (their facts are
 * what the customer gave about themselves).
 */
export function decideStage(
  raw: unknown,
  ctx: { customerTexts: readonly string[]; memory: ConversationMemory; previous: StageReading | null; now?: Date },
): StageReading | null {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const proposedStage = o ? STAGES.find((s) => s === o.stage) : undefined
  if (!proposedStage) return ctx.previous

  const evidence: string[] = []
  if (Array.isArray(o!.evidence)) {
    for (const e of o!.evidence) {
      const q = clean(e, STAGE_LIMITS.text)
      if (q && customerSaid(q, ctx.customerTexts) && !evidence.includes(q)) evidence.push(q)
      if (evidence.length >= STAGE_LIMITS.evidence) break
    }
  }
  const signals = Array.isArray(o!.signals) ? SIGNALS.filter((s) => (o!.signals as unknown[]).includes(s)) : []
  const facts = ctx.memory.facts.length

  let stage: Stage = proposedStage
  if (stage !== 'enquiry' && evidence.length === 0) stage = 'enquiry'
  if (stage === 'hot' && !(facts >= 1 && signals.some((s) => HOT_MOVES.includes(s)))) {
    stage = facts >= 2 ? 'qualified' : 'interested'
  }
  if (stage === 'qualified' && facts < 2) stage = 'interested'

  return {
    stage,
    reason: clean(o!.reason, STAGE_LIMITS.text),
    evidence,
    signals,
    proposed: stage === proposedStage ? null : proposedStage,
    at: (ctx.now ?? new Date()).toISOString(),
    applied: ctx.previous?.applied ?? null,
  }
}

export function readStoredStage(raw: unknown): StageReading | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const stage = STAGES.find((s) => s === o.stage)
  if (!stage) return null
  const a = o.applied && typeof o.applied === 'object' ? (o.applied as Record<string, unknown>) : null
  return {
    stage,
    reason: clean(o.reason, STAGE_LIMITS.text),
    evidence: Array.isArray(o.evidence) ? o.evidence.map((e) => clean(e, STAGE_LIMITS.text)).filter(Boolean).slice(0, STAGE_LIMITS.evidence) : [],
    signals: Array.isArray(o.signals) ? SIGNALS.filter((s) => (o.signals as unknown[]).includes(s)) : [],
    proposed: STAGES.find((s) => s === o.proposed) ?? null,
    at: typeof o.at === 'string' ? o.at : new Date(0).toISOString(),
    applied: a && typeof a.lead_id === 'string' && typeof a.score === 'string' ? { lead_id: a.lead_id, score: a.score } : null,
  }
}

// ── The lead's score ───────────────────────────────────────────────────

/**
 * The score a stage stands for, from the account's own levels. Only the
 * usual Hot / Warm / Cold are understood; an account with its own labels
 * gets readings shown, never its score changed. "enquiry" changes nothing.
 */
export function scoreForStage(stage: Stage, options: readonly string[]): string | null {
  const want = stage === 'hot' ? 'hot' : stage === 'qualified' || stage === 'interested' ? 'warm' : stage === 'not_interested' ? 'cold' : null
  if (!want) return null
  return options.find((o) => o.trim().toLowerCase() === want) ?? null
}

/**
 * Whether the AI may move a lead's score. Never over a person's choice:
 * the score must still be the one this reading last put on this lead, or —
 * when it never touched it — still the default Warm every lead starts with.
 */
export function mayApplyScore(args: { current: string; target: string | null; leadId: string; applied: StageReading['applied'] }): boolean {
  const { current, target, leadId, applied } = args
  if (!target || current === target) return false
  if (applied && applied.lead_id === leadId) return current === applied.score
  return current.trim().toLowerCase() === 'warm'
}

export function stageRank(s: Stage): number {
  return RANK[s]
}

export const STAGE_LABEL: Record<Stage, string> = {
  enquiry: 'Enquiry',
  interested: 'Interested',
  qualified: 'Qualified',
  hot: 'Hot',
  not_interested: 'Not interested',
}

/** What the memory call is asked, when temperature is on. */
export const STAGE_PROMPT = [
  '- stage: how far along the customer is. value is one of: enquiry (only asking), interested (wants it, details not yet given), qualified (gave the details the business needs), hot (ready now: gave a date or time, or asked how to book, pay or join), not_interested (said no, bought elsewhere, or asked to stop).',
  `  evidence: up to ${STAGE_LIMITS.evidence} phrases copied exactly from CUSTOMER lines that show it. reason: one short sentence. signals: any of ${SIGNALS.join(', ')}.`,
  '  Judge only from what the customer wrote. Asking questions alone is an enquiry.',
].join('\n')
