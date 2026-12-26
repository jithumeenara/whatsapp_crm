/**
 * The Lead AI agent's four modes, and what each is allowed to touch.
 *
 * Off is the default and the fallback for anything unreadable: a corrupted
 * or half-migrated row must fail into doing nothing, because the other
 * modes spend AI money and one of them messages customers.
 *
 *   off        nothing happens.
 *   suggest    recommendations only (the agent's own log); no lead, task,
 *              assignment, nudge or customer message is touched.
 *   assist     internal work by itself — qualify, score, assign, follow-up,
 *              nudge staff, notes. A message to a customer is only a DRAFT
 *              waiting for one click from staff.
 *   autopilot  assist, plus approved follow-up messages sent by itself
 *              within the hard limits in limits.ts.
 */

export type AgentMode = 'off' | 'suggest' | 'assist' | 'autopilot'

export const AGENT_MODES: readonly AgentMode[] = ['off', 'suggest', 'assist', 'autopilot'] as const

/** The mode that is preselected the moment the agent is switched on. */
export const RECOMMENDED_MODE: AgentMode = 'assist'

export const DEFAULT_DAILY_CAP = 50
export const MAX_DAILY_CAP = 2000

export function normalizeMode(value: unknown): AgentMode {
  return typeof value === 'string' && (AGENT_MODES as readonly string[]).includes(value) ? (value as AgentMode) : 'off'
}

export function normalizeDailyCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DAILY_CAP
  return Math.min(MAX_DAILY_CAP, Math.max(0, Math.round(value)))
}

export interface Capabilities {
  /** Reads leads and works out recommendations. */
  recommends: boolean
  /** Changes leads, tasks, assignments, notes; alerts staff. */
  writesInternally: boolean
  /** Writes message drafts for staff to approve. */
  draftsMessages: boolean
  /** Sends to customers without a person clicking. */
  sendsMessages: boolean
}

export function capabilitiesOf(mode: AgentMode): Capabilities {
  return {
    recommends: mode !== 'off',
    writesInternally: mode === 'assist' || mode === 'autopilot',
    draftsMessages: mode === 'assist' || mode === 'autopilot',
    sendsMessages: mode === 'autopilot',
  }
}

export const MODE_COPY: Record<Exclude<AgentMode, 'off'>, { label: string; text: string }> = {
  suggest: {
    label: 'Suggest',
    text: 'Only recommends. Each lead gets a "next best action" card with the reason. Nothing changes until your team clicks. It also practises: it notes what Assist and Autopilot would have done, so you can compare it with your team in the Practice report.',
  },
  assist: {
    label: 'Assist',
    text: 'Does the internal work itself: rates leads hot, warm or cold, assigns them, sets follow-ups, nudges the owner when a lead goes cold, writes short notes. Any message to a customer is a draft that your team approves with one click.',
  },
  autopilot: {
    label: 'Autopilot',
    text: 'Everything in Assist, and it may send follow-up messages by itself, inside hard limits: working hours only, never to people who opted out, and it stops the moment the customer replies or a person takes over.',
  },
}
