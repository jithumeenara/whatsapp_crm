/**
 * What happens to a decision's lead when the answer is "not now" or when
 * time runs out on an unknown_answer: a follow-up for the lead's owner. The
 * customer is NEVER messaged by a default. The due time is relative to now,
 * so no business-zone formatting is involved. No next/server imports.
 */
import { prisma } from '@/lib/db'
import type { DecisionRow } from './store'
import { questionOf } from './store'

const HOUR = 3_600_000
const CALL_DUE_MS = 15 * 60_000
/** The title of a big-lead "call now" follow-up (learn.ts finds these again to undo one). */
export const CALL_FOLLOW_UP_TITLE = 'Call the customer now: big lead, writing now'

export async function createOwnerFollowUp(accountId: string, row: Pick<DecisionRow, 'lead_id' | 'contact_id' | 'question'> & { kind?: DecisionRow['kind'] }, now: Date): Promise<boolean> {
  if (!row.lead_id) return false
  const lead = await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { id: true, user_id: true, assigned_to: true, contact_id: true } })
  if (!lead) return false
  const asked = questionOf(row).customer_question
  // A lead left with its owner (step 5): the owner's job is simply to reply, soon.
  const stuck = row.kind === 'stuck_lead'
  await prisma.followUp.create({
    data: {
      account_id: accountId,
      user_id: lead.assigned_to ?? lead.user_id,
      contact_id: lead.contact_id,
      lead_id: lead.id,
      title: stuck ? 'Reply to the customer: they are waiting' : 'Answer the customer’s question (the AI could not)',
      note: stuck
        ? 'The customer has been waiting for a reply. When the Lead AI agent asked, a manager chose to leave this lead with you. No message was sent to the customer.'
        : `The AI had no good answer${asked ? ` to: "${asked}"` : ''} and nobody replied to the question asked of the owner. No message was sent to the customer.`,
      due_at: new Date(now.getTime() + (stuck ? 15 * 60_000 : HOUR)),
      assigned_to: lead.assigned_to,
    },
  })
  return true
}

/** A "call them now" follow-up for one person (big lead). */
export async function callFollowUp(accountId: string, row: Pick<DecisionRow, 'lead_id' | 'contact_id'>, userId: string, now: Date, why: string): Promise<boolean> {
  if (!row.lead_id) return false
  const lead = await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { id: true, contact_id: true } })
  if (!lead) return false
  await prisma.followUp.create({
    data: {
      account_id: accountId, user_id: userId, assigned_to: userId, contact_id: lead.contact_id, lead_id: lead.id,
      title: CALL_FOLLOW_UP_TITLE,
      note: `${why} No message was sent to the customer.`.slice(0, 1000),
      // A few minutes ahead, so it is not 'overdue' (and re-alerted) the moment it is made.
      due_at: new Date(now.getTime() + CALL_DUE_MS),
    },
  })
  return true
}

export async function leadNote(accountId: string, row: Pick<DecisionRow, 'lead_id' | 'contact_id'>, title: string, description: string): Promise<void> {
  if (!row.lead_id) return
  await prisma.leadActivity
    .create({ data: { account_id: accountId, lead_id: row.lead_id, contact_id: row.contact_id, user_id: null, type: 'note', title, description: description.slice(0, 1000), metadata: { source: 'lead_agent' } } })
    .catch((err) => console.error('[lead-decisions] could not write the note:', err instanceof Error ? err.message : err))
}
