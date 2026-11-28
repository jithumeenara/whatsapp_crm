/**
 * Which conversation a chatbot run belongs to.
 *
 * A person can write from WhatsApp, Instagram, Messenger, Telegram, email…
 * and contacts are merged across channels, so one contact can have several
 * conversations. The engine found the active run by contact only, so a
 * message on Instagram resumed a run started on WhatsApp — and that run's
 * replies went to WhatsApp. Messages crossed channels.
 *
 * A run belongs to the conversation it started in. A message in a different
 * conversation never continues it: that run is ended (the person moved), and
 * the new message is handled in its own conversation.
 */

export type RunScope = 'resume' | 'end_other' | 'none'

export function runScopeFor(
  activeRun: { conversation_id: string | null } | null,
  conversationId: string | null | undefined,
): RunScope {
  if (!activeRun) return 'none'
  // Old runs without a conversation, or a caller without one, keep the old
  // behaviour: there is nothing to compare.
  if (!activeRun.conversation_id || !conversationId) return 'resume'
  return activeRun.conversation_id === conversationId ? 'resume' : 'end_other'
}

/** end_reason written on a run ended because the person wrote elsewhere. */
export const MOVED_CONVERSATION_REASON = 'moved_to_another_conversation'
