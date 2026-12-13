/**
 * A photo or file a customer sends, on any channel, read for the Inbox and
 * for the assistant — the path WhatsApp always had, shared so Instagram,
 * Messenger and Telegram get it too (human-like AI plan, part 1).
 *
 * Gemini only: every Gemini 3 model reads images and PDFs, and it is the
 * provider every account here has. Never throws; null for anything it cannot
 * do, and the message stays in the Inbox for a person either way.
 */

import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getProviderKeys } from '@/lib/ai/providers/registry'
import {
  assistantMessageForImage,
  formatReading,
  isReadableFile,
  isReadableImage,
  MAX_FILE_BYTES,
  maskSensitiveNumbers,
  readImage,
  type FormHint,
  type ImageReading,
  type MediaSource,
} from '@/lib/ai/image-reading'
import { imageSettingsFor } from '@/lib/ai/image-settings'
import { listRegistrationForms } from '@/lib/ai/registration'
import { recordAiUsage } from '@/lib/ai/usage'
import { emitToAccount } from '@/lib/socket'
import type { AutoReplyArgs } from './auto-reply'

export interface InboundImageReading {
  reading: ImageReading
  /** What was stored on the message and shown in the Inbox. */
  stored: string
  /** The customer's own recent words — the language to answer in. */
  languageSample: string
  source: MediaSource
  filename: string | null
}

export interface ChannelImageArgs {
  accountId: string
  conversationId: string
  /** Our messages.id row the reading is written to. */
  messageId: string
  caption: string | null
  /** 'image' for a photo (also one sent as a file); 'file' for a PDF or text file. */
  source?: MediaSource
  filename?: string | null
  getMedia: () => Promise<{ buffer: Buffer; mimeType: string }>
}

/** Reads it whatever the account's switches say — the caller checked them. */
export async function readStoredImage(args: ChannelImageArgs): Promise<InboundImageReading | null> {
  const source = args.source ?? 'image'
  const feature = source === 'file' ? 'file_reading' : 'image_reading'
  const startedAt = Date.now()
  let model = 'gemini-3.6-flash'
  try {
    const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: args.accountId } })
    const gemini = aiConfig ? getProviderKeys(aiConfig).gemini : undefined
    if (!gemini?.api_key) return null
    model = gemini.model || model

    const { buffer, mimeType } = await args.getMedia()
    const readable =
      source === 'file'
        ? isReadableFile(mimeType, buffer.length) || isReadableImage(mimeType, buffer.length, MAX_FILE_BYTES)
        : isReadableImage(mimeType, buffer.length)
    if (!readable) {
      console.warn(`[media-reading] skipped a ${source}: ${mimeType}, ${buffer.length} bytes`)
      return null
    }

    const languageSample = await customerWords(args.conversationId, args.caption)
    const chat = await earlierChat(args.conversationId, args.messageId)
    // The forms the assistant may register people with, so details in the
    // image can be mapped onto one in this same call (registration-draft.ts).
    const forms: FormHint[] = (await listRegistrationForms(args.accountId).catch(() => [])).map((f) => ({
      table_id: f.table_id,
      name: f.name,
      fields: [...f.required_fields, ...f.optional_fields].map((x) => ({
        key: x.key,
        label: x.label,
        type: x.type,
        ...(x.options?.length ? { options: x.options } : {}),
      })),
    }))
    const reading = await readImage({
      apiKey: decrypt(gemini.api_key),
      model,
      image: buffer,
      mimeType,
      source,
      filename: args.filename,
      caption: args.caption,
      languageSample,
      chat,
      forms,
    })
    void recordAiUsage({
      accountId: args.accountId,
      model: reading.model,
      feature,
      tokens: reading.usage,
      latencyMs: Date.now() - startedAt,
    })

    const stored = formatReading(reading, source)
    // On `transcript`, beside the caption rather than over it: the
    // caption is what the customer wrote, and stays theirs.
    const updated = await prisma.message.update({ where: { id: args.messageId }, data: { transcript: stored } })
    emitToAccount(args.accountId, 'message', { eventType: 'UPDATE', new: updated, old: {} })
    return { reading, stored, languageSample, source, filename: args.filename ?? null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[media-reading] failed:', message)
    void recordAiUsage({
      accountId: args.accountId,
      model,
      feature,
      status: 'error',
      error: message,
      latencyMs: Date.now() - startedAt,
    })
    return null
  }
}

export type ChannelImageReading = InboundImageReading & { messageId: string; confirm: boolean }

/**
 * Reads it when the account reads that kind (Settings → AI → images /
 * files). Five per conversation per ten minutes; past that (an album, a
 * flood) they wait in the Inbox. Each read is a model call the account pays for.
 */
export async function readImageOnChannel(args: ChannelImageArgs): Promise<ChannelImageReading | null> {
  try {
    const settings = await imageSettingsFor(args.accountId)
    const on = (args.source ?? 'image') === 'file' ? settings.read_files : settings.read_images
    if (!on) return null
    // Loaded here, not at the top: rate-limit pulls in next/server, and
    // this module must stay importable from the engine (server.ts).
    const { checkRateLimit } = await import('@/lib/rate-limit')
    if (!checkRateLimit(`image-read:${args.conversationId}`, { limit: 5, windowMs: 10 * 60_000 }).success) return null
    const read = await readStoredImage(args)
    return read ? { ...read, messageId: args.messageId, confirm: settings.confirm } : null
  } catch (err) {
    console.error('[media-reading] failed:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The assistant's turn for a read image — the same on every channel. */
export function imageAutoReply(read: ChannelImageReading, caption: string | null = null): {
  message: string
  image: NonNullable<AutoReplyArgs['image']>
} {
  return {
    message: assistantMessageForImage({
      reading: read.stored,
      caption,
      confirmed: false,
      source: read.source,
      filename: read.filename,
      document: read.reading.document,
    }),
    image: {
      confirmed: false,
      languageSample: read.languageSample,
      // Somebody's details for one of the account's forms: registered from
      // them, with one summary to confirm.
      registration: read.reading.registration
        ? { extract: read.reading.registration, sourceMessageId: read.messageId }
        : undefined,
      ask:
        // Only a document is worth "is this right?"; a photo of a face, an
        // injury or a broken thing is answered directly, with the chat.
        (read.confirm && read.reading.document !== false) || read.reading.unreadable
          ? { imageMessageId: read.messageId, question: read.reading.confirmQuestion, unreadable: read.reading.unreadable }
          : undefined,
    },
  }
}

/**
 * The customer answered "is this what your photo shows?" — a tapped button
 * (img_yes_… / img_no_…) or a whole-message yes / no. False when it is not
 * such an answer, or no question is waiting: handle the message as usual.
 */
export async function answerImageOnChannel(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  replyId: string | null
  text: string | null
  currentMessageId?: string
}): Promise<boolean> {
  const { answerImageConfirmation, parseImageButton, imageAnswerFromText } = await import('./image-confirm')
  const tapped = args.replyId ? parseImageButton(args.replyId) : null
  const answer = args.replyId ? tapped?.answer ?? null : imageAnswerFromText(args.text)
  if (!answer) return false
  return answerImageConfirmation({
    accountId: args.accountId,
    userId: args.userId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    answer,
    askedAt: tapped?.askedAt,
    currentMessageId: args.currentMessageId,
  }).catch((err) => {
    console.error('[image-confirm] answer failed:', err instanceof Error ? err.message : err)
    return false
  })
}

/** The customer's own recent words — the language to ask them in. Their
 *  caption first; their last few typed messages after it. */
async function customerWords(conversationId: string, caption: string | null): Promise<string> {
  const recent = await prisma.message
    .findMany({
      where: { conversation_id: conversationId, sender_type: 'customer', content_type: 'text' },
      orderBy: { created_at: 'desc' },
      take: 3,
      select: { content_text: true },
    })
    .catch(() => [] as { content_text: string | null }[])
  return [caption ?? '', ...recent.map((m) => m.content_text ?? '')].filter(Boolean).join(' ').slice(0, 400)
}

/** The last few messages before the image, oldest first — what it is
 *  probably about. Customer and business (assistant or staff) only; system
 *  notes and other media labels are left out. Masked and capped. */
async function earlierChat(conversationId: string, imageMessageId: string): Promise<string> {
  const rows = await prisma.message
    .findMany({
      where: {
        conversation_id: conversationId,
        id: { not: imageMessageId },
        sender_type: { in: ['customer', 'bot', 'agent'] },
        content_text: { not: null },
      },
      orderBy: { created_at: 'desc' },
      take: 8,
      select: { sender_type: true, content_text: true },
    })
    .catch(() => [] as { sender_type: string; content_text: string | null }[])
  return rows
    .reverse()
    .map((m) => `${m.sender_type === 'customer' ? 'Customer' : 'Business'}: ${maskSensitiveNumbers((m.content_text ?? '').replace(/\s+/g, ' ').slice(0, 300))}`)
    .join('\n')
    .slice(-1500)
}
