/**
 * What the in-app routes share: the fields a screen may see of a decision
 * (never raw rows), the option check, and the HTTP status of each core
 * answer. No next/server imports.
 */
import type { AnswerResult, DecisionOption, OptionKey } from './contract'
import { roleMayAnswer } from './ask'
import { answerOf, questionOf, type DecisionRow } from './store'
import { peopleLines } from './render'

const FIXED = new Set<string>([
  'make_lead', 'not_lead', 'write_reply', 'pool', 'reply_now', 'assign_someone', 'not_now', 'snooze_30', 'snooze_60', 'send_reply', 'edit_reply', 'send_reply_save',
  'merge_contacts', 'not_same',
  'call_owner', 'call_me',
  'auto_yes', 'auto_no', 'auto_ok', 'auto_undo',
])
import { isUuid } from '@/lib/uuid'

/** The typed reply's version a dashboard button was made for: a small whole number, or nothing. */
export function parsePendingVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 999 ? value : undefined
}

/** An option key from a request body: one of the fixed keys or agent:<uuid>. */
export function parseOption(value: unknown): OptionKey | null {
  if (typeof value !== 'string') return null
  return FIXED.has(value) || (value.startsWith('agent:') && isUuid(value.slice('agent:'.length))) ? (value as OptionKey) : null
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
  /** Version of that typed reply: send it back with Send / Send + save / Edit, so an old tab cannot act on a newer reply. */
  pending_v: number | null
  lead_id: string | null
  created_at: string
  /** When it escalates / when the safe default applies, as instants (the browser formats them). */
  escalate_at: string | null
  default_at: string | null
  snooze_until: string | null
  /** This person may answer it now. */
  can_answer: boolean
}

/** The line about each person offered shows under the question, as on Telegram and WhatsApp, marked as a snapshot. */
function withPeople(fields: Array<{ label: string; value: string }>, options: DecisionOption[]): Array<{ label: string; value: string }> {
  const people = peopleLines(options)
  return people.length ? [...fields, { label: 'Team', value: 'as it was when this was asked' }, ...people] : fields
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
    fields: withPeople(q.fields, q.options),
    options: q.options,
    customer_question: q.customer_question ?? null,
    pending_v: typeof answerOf(row).pending_v === 'number' ? (answerOf(row).pending_v as number) : null,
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
    case 'conflict': return 409
    default: return 500
  }
}
