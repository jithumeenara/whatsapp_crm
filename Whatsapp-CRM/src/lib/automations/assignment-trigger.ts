import { prisma } from '@/lib/db'

/**
 * Fires the "Conversation assigned" automation trigger.
 *
 * It existed in the builder but nothing in the app ever fired it. Called
 * from every place a person or the system gives a chat to someone — the
 * Assign button, accepting an offer, claiming a lead, a number's round
 * robin, lead assignment, admin chat. NOT from the automation engine's own
 * "Assign" step, which would let an automation trigger itself.
 *
 * Fire-and-forget: never delays or fails the assignment itself. The engine
 * is loaded lazily so this stays light for every caller (some run in the
 * server.ts import graph).
 */
export function onConversationAssigned(a: {
  accountId: string
  /** The chat given; omitted when only the contact is known (a lead
   *  claim moves that contact's chats) — the latest one is used. */
  conversationId?: string | null
  agentId: string | null
  previousAgentId?: string | null
  contactId?: string | null
}): void {
  if (!a.agentId || a.agentId === a.previousAgentId) return
  if (!a.conversationId && !a.contactId) return
  const agentId = a.agentId
  void (async () => {
    let conversationId = a.conversationId ?? null
    let contactId = a.contactId ?? null
    if (conversationId && !contactId) {
      contactId = (await prisma.conversation.findFirst({
        where: { id: conversationId, account_id: a.accountId },
        select: { contact_id: true },
      }))?.contact_id ?? null
    } else if (!conversationId && contactId) {
      conversationId = (await prisma.conversation.findFirst({
        where: { account_id: a.accountId, contact_id: contactId, assigned_agent_id: agentId },
        orderBy: { last_message_at: 'desc' },
        select: { id: true },
      }))?.id ?? null
    }
    const { runAutomationsForTrigger } = await import('./engine')
    await runAutomationsForTrigger({
      accountId: a.accountId,
      triggerType: 'conversation_assigned',
      contactId,
      context: { conversation_id: conversationId ?? undefined, vars: { agent_id: agentId } },
    })
  })().catch((err) => console.error('[automations] conversation_assigned dispatch failed:', err instanceof Error ? err.message : err))
}
