/**
 * What the in-app routes share: the fields a screen may see of a decision
 * (never raw rows), the option check, and the HTTP status of each core
 * answer. No next/server imports.
 */
import type { AnswerResult, DecisionOption, OptionKey } from './contract'
import { roleMayAnswer } from './ask'
import { answerOf, questionOf, type DecisionRow } from './store'

const FIXED = new Set<string>([
  'make_lead', 'not_lead', 'write_reply', 'pool', 'reply_now', 'assign_someone', 'not_now', 'snooze_30', 'snooze_60', 'send_reply', 'edit_reply', 'send_reply_save',
])
const AGENT = /^agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** An option key from a request body: one of the fixed keys or agent:<uuid>. */
export function parseOption(value: unknown): OptionKey | null {
  if (typeof value !== 'string') return null
  return FIXED.has(value) || AGENT.test(value) ? (value as OptionKey) : null
}

export interface DecisionView {
  id: string
  kind: string
  status: string
  level: string
  urgent: boolean
  headline: string
  fields: Array<{ label: string; value: string }>
  options: DecisionOption[]
  customer_question: string | null
  pending_reply: string | null
  lead_id: string | null
  created_at: string
  /** When it escalates / when the safe default applies, as instants (the browser formats them). */
  escalate_at: string | null
  default_at: string | null
  snooze_until: string | null
  /** This person may answer it now. */
  can_answer: boolean
}

export function decisionView(row: DecisionRow, role: string): DecisionView {
  const q = questionOf(row)
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    level: row.level,
    urgent: row.urgent,
    headline: q.headline,
    fields: q.fields,
    options: q.options,
    customer_question: q.customer_question ?? null,
    pending_reply: typeof answerOf(row).pending_reply === 'string' ? (answerOf(row).pending_reply as string) : null,
    lead_id: row.lead_id,
    created_at: row.created_at.toISOString(),
    escalate_at: row.escalate_at ? row.escalate_at.toISOString() : null,
    default_at: row.default_at ? row.default_at.toISOString() : null,
    snooze_until: row.snooze_until ? row.snooze_until.toISOString() : null,
    can_answer: roleMayAnswer(role, row.level) && (row.status === 'pending' || row.status === 'snoozed'),
  }
}

export function statusOfFailure(code: Extract<AnswerResult, { ok: false }>['code']): number {
  switch (code) {
    case 'not_found': return 404
    case 'already_decided': return 409
    case 'expired': return 410
    case 'not_allowed': return 403
    case 'bad_option': return 400
    case 'blocked': return 409
    default: return 500
  }
}
