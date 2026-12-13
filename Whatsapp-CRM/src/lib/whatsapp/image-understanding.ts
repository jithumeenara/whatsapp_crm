/**
 * Reads an image or a file a customer sent on WhatsApp, for the Inbox and
 * for the assistant. Called from the webhook only when the account has
 * switched reading on for that kind (lib/ai/image-settings.ts), and shaped
 * like audio-transcription.ts: never throws, returns null for anything it
 * cannot do, and the message stays in the Inbox for a person either way.
 *
 * The reading itself is shared with every other channel
 * (lib/ai/channel-image.ts); this only fetches the media from Meta.
 */

import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import type { MediaSource } from '@/lib/ai/image-reading'
import { readStoredImage, type InboundImageReading } from '@/lib/ai/channel-image'

export type { InboundImageReading }

export async function readInboundImage(args: {
  accountId: string
  messageId: string
  mediaId: string
  accessToken: string
  caption: string | null
  conversationId: string
  /** 'image' for a photo (also one sent as a file); 'file' for a PDF or text file. */
  source?: MediaSource
  filename?: string | null
}): Promise<InboundImageReading | null> {
  return readStoredImage({
    accountId: args.accountId,
    conversationId: args.conversationId,
    messageId: args.messageId,
    caption: args.caption,
    source: args.source,
    filename: args.filename,
    getMedia: async () => {
      const { url, mimeType } = await getMediaUrl({ mediaId: args.mediaId, accessToken: args.accessToken })
      const { buffer } = await downloadMedia({ downloadUrl: url, accessToken: args.accessToken })
      return { buffer, mimeType }
    },
  })
}
