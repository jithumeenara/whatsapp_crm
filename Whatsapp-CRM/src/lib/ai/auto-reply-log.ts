/**
 * One log line for what the assistant did with a customer message, the same
 * on every channel. A customer waiting for an answer that is never coming is
 * worth one line — and the reason has to be readable without the database.
 * Pure; no next/server (reachable from server.ts sweeps).
 */

const HINTS: Record<string, string> = {
  skipped_disabled: ' — "Answer messages no chatbot matched" is off in the Chatbots page.',
  skipped_channel: ' — this channel is not in the auto-reply channel list.',
  skipped_agent_active:
    ' — the conversation is assigned to an agent, who is expected to answer it. Unassign it to let the assistant take over again.',
  skipped_turn_limit: ' — the per-conversation reply limit was reached; it handed over instead.',
  skipped_budget: " — this month's AI budget (Settings → AI Config → Usage) is used up; it handed over instead.",
  skipped_no_message: ' — the message had no text to answer (an unreadable voice note, or media with no caption).',
  failed: ' — the send or a database read failed; see the error above.',
}

const ANSWERED = new Set(['replied', 'handed_off', 'asked_to_confirm'])

export function autoReplyLogLine(channel: string, conversationId: string, outcome: string): { level: 'log' | 'warn'; text: string } {
  if (ANSWERED.has(outcome)) return { level: 'log', text: `[ai-auto-reply] ${channel}: ${outcome} on ${conversationId}` }
  return { level: 'warn', text: `[ai-auto-reply] ${channel}: no reply sent on ${conversationId}: ${outcome}${HINTS[outcome] ?? ''}` }
}

/** Writes the line. Never throws. */
export function logAutoReplyOutcome(channel: string, conversationId: string, outcome: string): void {
  const { level, text } = autoReplyLogLine(channel, conversationId, outcome)
  if (level === 'warn') console.warn(text)
  else console.log(text)
}
