/**
 * "A customer wants a person" → the agent who owns that customer's lead.
 *
 * The handover alert goes to the owner's list as before; IN ADDITION the
 * member the lead is assigned to hears about it on their own Telegram and in
 * their bell, as an urgent alert. Looked up inside the account only. Never
 * throws: it runs on the tail of a handover that has already happened.
 */
import { prisma } from '@/lib/db'
import { notifyMember } from './notify-member'

const SIX_HOURS = 6 * 3_600_000

export async function notifyLeadOwnerOfHandover(a: {
  accountId: string
  conversationId: string
  who: string
  reason: string
}): Promise<void> {
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { id: a.conversationId, account_id: a.accountId },
      select: { contact_id: true },
    })
    if (!conversation?.contact_id) return
    const lead = await prisma.lead.findFirst({
      where: { account_id: a.accountId, contact_id: conversation.contact_id, assigned_to: { not: null } },
      orderBy: { updated_at: 'desc' },
      select: { id: true, assigned_to: true },
    })
    if (!lead?.assigned_to) return
    await notifyMember({
      accountId: a.accountId,
      userId: lead.assigned_to,
      kind: 'customer_wants_person',
      title: 'A customer needs a person',
      body: `${a.who} — ${a.reason}`,
      link: `/inbox?c=${a.conversationId}`,
      leadId: lead.id,
      conversationId: a.conversationId,
      urgent: true,
      // At most one per chat per six hours: a stuck assistant must not page the agent on every message.
      dedupeKey: `wants_person:${a.conversationId}:${Math.floor(Date.now() / SIX_HOURS)}`,
    })
  } catch (err) {
    console.error('[member-handoff] could not tell the lead owner:', err instanceof Error ? err.message : err)
  }
}
