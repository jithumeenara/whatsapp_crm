/**
 * The "Send a sample question" button: a harmless test ask. It is stored as a
 * normal 'make_lead' decision with NO lead and options that only answer
 * "Test — nothing changed", then sent at once whatever the alert switches say
 * (it is a test). It never escalates, and the sweep closes it after half an hour.
 * No next/server imports.
 */
import { buildAsk, withSnooze } from './ask'
import { deliverAsks } from './delivery'
import { insertDecision, type StoredQuestion } from './store'

export const SAMPLE_MINUTES = 30

/** The sample's options: a real-looking question whose only effect is a reply. */
export const SAMPLE_QUESTION: StoredQuestion = {
  headline: 'Sample question: nothing will change',
  fields: [
    { label: 'Customer', value: 'Sample' },
    { label: 'Why asking', value: 'This is a test of how asks look.' },
  ],
  options: withSnooze([
    { key: 'not_lead', label: 'Test — nothing changed', recommended: true, why: 'Any button is only a test' },
    { key: 'pool', label: 'Test — nothing changed' },
  ]),
}

export async function sendSampleAsk(accountId: string): Promise<{ decisionId: string; delivered: number }> {
  const now = new Date()
  const row = await insertDecision({
    accountId, kind: 'make_lead', urgent: true, leadId: null, conversationId: null, contactId: null,
    question: SAMPLE_QUESTION, dedupeKey: `sample:${now.getTime()}:${Math.random().toString(36).slice(2, 8)}`,
    notifiedAt: now,
    // Closed by the sweep's default after half an hour; no escalation (no escalate_at).
    defaultAt: new Date(now.getTime() + SAMPLE_MINUTES * 60_000),
  })
  if (!row) return { decisionId: '', delivered: 0 }
  const delivered = await deliverAsks(accountId, [buildAsk(row)], 'owner', { force: true })
  return { decisionId: row.id, delivered }
}
