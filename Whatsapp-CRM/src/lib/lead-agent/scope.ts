/**
 * Who may see or act on a lead's agent items.
 *
 * The Inbox shows an agent only the chats assigned to them, so the Lead AI
 * agent must not hand them a lead whose chat belongs to a colleague — even if
 * the lead itself still sits in the pool. Supervisors and above see everything.
 */
import { prisma } from '@/lib/db'

/** Prisma filter for a customer chat that belongs to somebody other than `userId`. */
function chatOfSomeoneElse(userId: string) {
  return { AND: [{ assigned_agent_id: { not: null } }, { assigned_agent_id: { not: userId } }] }
}

/** Extra `leads` filter for the role "agent": the lead is theirs or in the pool, and no chat of its contact is a colleague's. */
export function agentLeadScope(userId: string) {
  return {
    OR: [{ assigned_to: null }, { assigned_to: userId }],
    AND: [{ OR: [{ contact_id: null }, { contact: { conversations: { none: chatOfSomeoneElse(userId) } } }] }],
  }
}

/** True when one of this contact's chats is assigned to somebody other than `userId`. */
export async function chatBelongsToSomeoneElse(accountId: string, contactId: string | null, userId: string): Promise<boolean> {
  if (!contactId) return false
  const row = await prisma.conversation.findFirst({
    where: { account_id: accountId, contact_id: contactId, ...chatOfSomeoneElse(userId) },
    select: { id: true },
  })
  return row !== null
}
