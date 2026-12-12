/**
 * Best-effort transcription of an inbound WhatsApp voice note. Fire-and-
 * forget from the webhook handler (see processMessage in
 * src/app/api/whatsapp/webhook/route.ts) — never blocks the webhook's
 * ack-and-return, never throws, silently no-ops when neither Gemini nor
 * OpenAI is configured for the account (only those two support
 * transcription today).
 *
 * The transcription itself is shared with Instagram, Messenger and
 * Telegram (src/lib/ai/inbound-voice.ts); only the download is WhatsApp's.
 * Flow dispatch for an audio message is deliberately deferred until after
 * this returns — dispatching at inbound time handed the assistant an empty
 * string, so every voice note got a reply to nothing.
 */
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { transcribeStoredAudio } from '@/lib/ai/inbound-voice'

export async function transcribeInboundAudio(args: {
  accountId: string
  messageId: string
  mediaId: string
  /** Already-decrypted WhatsApp access token for this account — the
   *  webhook handler already has this decrypted for the inbound-message
   *  send path, no reason to decrypt it a second time here. */
  accessToken: string
}): Promise<string | null> {
  return transcribeStoredAudio({
    accountId: args.accountId,
    messageId: args.messageId,
    getAudio: async () => {
      const { url, mimeType } = await getMediaUrl({ mediaId: args.mediaId, accessToken: args.accessToken })
      const { buffer } = await downloadMedia({ downloadUrl: url, accessToken: args.accessToken })
      return { buffer, mimeType }
    },
  })
}
