/**
 * The customer answered one of the assistant's own questions — on any
 * channel. WhatsApp's webhook always caught these; Instagram, Messenger,
 * Telegram and the website now do too (human-like AI plan, part 1), in the
 * same order:
 *
 *  1. "When should we call you back?" — a tapped time (ask-callback.ts).
 *  2. "Shall I connect you to our team?" — a tapped or typed yes / no
 *     (handover-consent.ts).
 *  3. A registration from the customer's photo that is under way — a
 *     tapped month / option / Yes / No, or a typed detail it asked for
 *     (registration-draft.ts). A photo or file is never such an answer.
 *  4. "Is this what your photo shows?" — a tapped or typed yes / no
 *     (image-confirm.ts).
 *
 * Each step checks its own question is actually waiting, so an ordinary
 * "ok" in an ordinary conversation is not taken for an answer. Returns what
 * it handled, or null: then handle the message as usual. Never throws.
 */

export type ChannelAnswer = 'callback' | 'consent' | 'registration' | 'image'

export async function answerOnChannel(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  /** A tapped button's id, or null for typed text. */
  replyId: string | null
  text: string | null
  /** Our stored row for this message (so it does not count as "said something else"). */
  currentMessageId?: string
  /** The message is a photo or file — its caption is not a registration answer. */
  isMedia?: boolean
}): Promise<ChannelAnswer | null> {
  try {
    if (args.replyId?.startsWith('cb_')) {
      const { recordCallbackChoice } = await import('@/lib/agents/ask-callback')
      if (await recordCallbackChoice({ accountId: args.accountId, conversationId: args.conversationId, buttonId: args.replyId })) {
        return 'callback'
      }
    }

    const { answerConsent, consentFromText, parseConsentButton } = await import('./handover-consent')
    const consent = args.replyId ? parseConsentButton(args.replyId) : consentFromText(args.text)
    if (consent && (await answerConsent({ accountId: args.accountId, conversationId: args.conversationId, answer: consent }))) {
      return 'consent'
    }

    if (!args.isMedia) {
      const { handleRegistrationReply } = await import('./registration-draft')
      const taken = await handleRegistrationReply({
        accountId: args.accountId,
        userId: args.userId,
        conversationId: args.conversationId,
        contactId: args.contactId,
        text: args.text ?? '',
        interactiveReplyId: args.replyId,
      })
      if (taken) return 'registration'
    }

    const { answerImageOnChannel } = await import('./channel-image')
    if (await answerImageOnChannel(args)) return 'image'
  } catch (err) {
    console.error('[channel-answers] failed:', err instanceof Error ? err.message : err)
  }
  return null
}
