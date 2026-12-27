/**
 * Moving a lead that somebody already owns to another person, after the owner
 * chose them when the AI could not answer the customer (an unknown_answer
 * question). The move is a conditional update on the previous owner, so if
 * the lead changed hands meanwhile nothing happens. Nothing is sent to the
 * customer. The heavy modules are loaded when needed, so core.ts stays light
 * to import (the sweep started by server.ts reaches it). No next/server imports.
 */
import { prisma } from '@/lib/db'
import type { HandoverResult } from './handover'

export async function reassignLead(args: { accountId: string; leadId: string; fromUserId: string; toUserId: string; decidedBy: string | null; why?: string }): Promise<HandoverResult> {
  const none = (note: string): HandoverResult => ({ assigned: false, name: '', customerMessaged: false, note })
  const { isAssignableMember } = await import('../routing')
  if (!(await isAssignableMember(args.accountId, args.toUserId))) return none('That person can no longer take leads.')
  const profile = await prisma.profile.findFirst({ where: { account_id: args.accountId, user_id: args.toUserId }, select: { full_name: true } })
  const name = (profile?.full_name ?? '').trim().split(/\s+/)[0] || 'A colleague'
  if (args.fromUserId === args.toUserId) return { assigned: true, name, customerMessaged: false, note: `${name} already has this lead.` }
  const moved = await prisma.lead.updateMany({
    where: { id: args.leadId, account_id: args.accountId, assigned_to: args.fromUserId },
    data: { assigned_to: args.toUserId },
  })
  if (moved.count === 0) return none('The lead changed hands while you were choosing, so nothing was changed.')
  const { recordAssignment } = await import('@/lib/agents/assign')
  const eventId = await recordAssignment({
    accountId: args.accountId, recordType: 'lead', recordId: args.leadId, previousUserId: args.fromUserId, newUserId: args.toUserId,
    actorUserId: args.decidedBy, source: 'lead_agent', method: 'decision', reason: args.why ?? `${name} was chosen after the owner was asked about a customer's question`,
  }).catch((err) => {
    console.error('[lead-decisions] could not record the move:', err instanceof Error ? err.message : err)
    return null
  })
  // Stored in their bell, sent on their own Telegram, and pushed: all through notifyMember (never throws).
  const [{ notifyMember }, { assignedAlertKey }] = await Promise.all([import('@/lib/notifications/notify-member'), import('@/lib/notifications/member-alerts')])
  await notifyMember({
    accountId: args.accountId, userId: args.toUserId, kind: 'lead_assigned',
    title: 'A lead was handed to you', body: 'A customer is waiting for your answer.',
    link: `/leads/${args.leadId}`, leadId: args.leadId, dedupeKey: assignedAlertKey(args.leadId, eventId),
  })
  return { assigned: true, name, customerMessaged: false, note: `Moved to ${name}.` }
}
