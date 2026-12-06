/**
 * What the agent would do about one lead — pure, no database, no AI.
 *
 * Every step carries "why" in plain words; the same text is shown on the
 * lead's timeline, so staff never have to guess what the agent was thinking.
 */

export type StepKind =
  | 'assign' // give an unowned lead to someone
  | 'qualify' // rate hot / warm / cold with a reason (uses the AI)
  | 'follow_up' // set a follow-up for the owner
  | 'nudge' // tell the owner this lead needs them
  | 'draft_message' // write a message for the customer
  | 'note' // a short note on the timeline

export interface PlanStep {
  kind: StepKind
  why: string
  /** For nudge: 'cold' | 'sla' | 'waiting'. */
  topic?: string
}

export interface LeadFacts {
  status: string
  assignedTo: string | null
  lost: boolean
  won: boolean
  score: string
  hoursUntouched: number
  slaWarnHours: number
  slaBreachHours: number
  hasPendingFollowUp: boolean
  customerMessages: number
  lastSender: 'customer' | 'agent' | 'bot' | null
  hoursSinceLastMessage: number | null
  /** The agent already rated this lead in the last day. */
  qualifiedRecently: boolean
}

/** A customer waiting this long for a person is worth a nudge. */
export const WAITING_NUDGE_HOURS = 2
/** We spoke last and they went quiet this long: a gentle follow-up is fair. */
export const QUIET_FOLLOW_UP_HOURS = 24

export function planSteps(f: LeadFacts): PlanStep[] {
  if (f.status === 'closed' || f.lost || f.won) return []
  const steps: PlanStep[] = []

  if (!f.assignedTo) {
    steps.push({ kind: 'assign', why: 'Nobody owns this lead yet, so it could be missed.' })
  }
  if (f.customerMessages >= 2 && !f.qualifiedRecently) {
    steps.push({ kind: 'qualify', why: 'The customer has written enough to judge how ready they are.' })
  }
  if (!f.hasPendingFollowUp) {
    steps.push({ kind: 'follow_up', why: 'There is no follow-up planned, so nothing will bring this lead back up.' })
  }

  if (f.lastSender === 'customer' && (f.hoursSinceLastMessage ?? 0) >= WAITING_NUDGE_HOURS) {
    steps.push({ kind: 'nudge', topic: 'waiting', why: 'The customer wrote and is still waiting for a reply.' })
  } else if (f.slaBreachHours > 0 && f.hoursUntouched >= f.slaBreachHours) {
    steps.push({ kind: 'nudge', topic: 'sla', why: `Nobody has touched this lead for ${Math.floor(f.hoursUntouched / 24)} days, past the overdue limit.` })
  } else if (f.slaWarnHours > 0 && f.hoursUntouched >= f.slaWarnHours) {
    steps.push({ kind: 'nudge', topic: 'cold', why: 'This lead is going cold: nobody has touched it for a while.' })
  }

  if (
    f.customerMessages >= 1 &&
    f.lastSender !== 'customer' &&
    f.hoursSinceLastMessage !== null &&
    f.hoursSinceLastMessage >= QUIET_FOLLOW_UP_HOURS
  ) {
    steps.push({ kind: 'draft_message', why: 'The customer has not replied to our last message, so a short follow-up is due.' })
  }
  return steps
}

/** The one recommendation shown on the lead page. */
export function nextBestAction(steps: PlanStep[]): PlanStep | null {
  const order: StepKind[] = ['nudge', 'assign', 'draft_message', 'follow_up', 'qualify', 'note']
  for (const k of order) {
    const hit = steps.find((s) => s.kind === k)
    if (hit) return hit
  }
  return null
}
