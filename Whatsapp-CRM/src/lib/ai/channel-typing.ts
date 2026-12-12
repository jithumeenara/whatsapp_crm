/**
 * "Typing…" while the assistant works, on the channels other than WhatsApp
 * (WhatsApp has showTyping, which also marks the message read). Instagram and
 * Messenger used to show it only a moment before the send, Telegram never —
 * so the customer stared at silence for the seconds the answer took.
 *
 * Never throws, never awaited by the caller: the indicator must not delay the
 * reply it covers. No next/server (reachable from server.ts sweeps).
 */
import { prisma } from '@/lib/db'

export async function showTypingOnChannel(args: {
  accountId: string
  conversationId: string
  contactId: string
  channel: string
}): Promise<void> {
  try {
    if (args.channel === 'instagram' || args.channel === 'facebook') {
      const { loadSocialTarget, socialSenderAction } = await import('@/lib/meta/social-messaging')
      const target = await loadSocialTarget(args.accountId, args.contactId, args.channel)
      await socialSenderAction(target, 'typing_on')
      return
    }
    if (args.channel === 'telegram') {
      const { botForAccount, TELEGRAM_CHANNEL } = await import('@/lib/telegram/store')
      const conversation = await prisma.conversation.findFirst({
        where: { id: args.conversationId, account_id: args.accountId, channel: TELEGRAM_CHANNEL },
        select: { telegram_business_connection_id: true, contact: { select: { telegram_id: true } } },
      })
      const chatId = conversation?.contact?.telegram_id
      if (!chatId) return
      const bot = await botForAccount(args.accountId)
      if (!bot) return
      const { tgCall } = await import('@/lib/telegram/api')
      await tgCall(bot.token, 'sendChatAction', {
        chat_id: chatId,
        action: 'typing',
        ...(conversation?.telegram_business_connection_id ? { business_connection_id: conversation.telegram_business_connection_id } : {}),
      })
    }
  } catch (err) {
    console.warn('[typing] could not show typing:', err instanceof Error ? err.message : err)
  }
}
