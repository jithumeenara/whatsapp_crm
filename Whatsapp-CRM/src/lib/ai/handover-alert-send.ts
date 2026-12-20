/**
 * Every handover tells the team — the WhatsApp alert numbers and Telegram
 * (handoff-alert.ts). The customer has been told a person will help, so a
 * person must hear of it. Used by auto-reply handOver(), the chatbot flow
 * engine's executeHandoff() and the reply check in promise-person.ts.
 */
import { prisma } from '@/lib/db'
import { sendHandoffAlert } from './handoff-alert'

/**
 * Tells the team (WhatsApp alert numbers and Telegram) about a handover.
 * Never throws; sendHandoffAlert sends once per conversation per exchange.
 */
export async function alertHandover(args: {
  accountId: string
  conversationId: string
  reason: string
  question?: string | null
}): Promise<void> {
  try {
    const conversation = await prisma.conversation
      .findFirst({
        where: { id: args.conversationId, account_id: args.accountId },
        select: { contact: { select: { name: true, phone: true } } },
      })
      .catch(() => null)
    const customerMessage =
      args.question?.trim() ||
      (await prisma.message
        .findFirst({
          where: { conversation_id: args.conversationId, sender_type: 'customer' },
          orderBy: { created_at: 'desc' },
          select: { content_text: true },
        })
        .then((m) => m?.content_text ?? '')
        .catch(() => ''))
    await sendHandoffAlert({
      accountId: args.accountId,
      conversationId: args.conversationId,
      reason: args.reason,
      customerMessage,
      contact: conversation?.contact ? { name: conversation.contact.name, phone: conversation.contact.phone } : null,
    })
  } catch (err) {
    console.error('[auto-reply] handover alert failed:', err instanceof Error ? err.message : err)
  }
}

/** A chatbot flow's end reason → the alert's reason key. Pure. */
const FLOW_ALERT_REASONS: Record<string, string> = {
  ai_reply_low_confidence: 'low_confidence',
  ai_reply_unsupported_details: 'unsupported_details',
  ai_reply_blocked_unsupported_details: 'unsupported_details',
  ai_reply_safety_guard: 'safety',
  ai_reply_emergency: 'emergency',
  ai_reply_action_token: 'model_requested',
  ai_reply_generation_failed: 'generation_failed',
  ai_reply_failed: 'generation_failed',
  ai_reply_budget: 'ai_budget_used_up',
  customer_asked_for_a_person: 'customer_requested',
  handoff_node: 'flow_step',
  fallback_exhausted: 'fallback_exhausted',
}

export function flowAlertReason(endReason: string): string {
  return FLOW_ALERT_REASONS[endReason] ?? endReason
}
