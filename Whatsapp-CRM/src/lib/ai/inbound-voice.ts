/**
 * A customer's voice note, on any channel, turned into words the assistant,
 * flows and automations can answer — the path WhatsApp always had, shared so
 * Instagram, Messenger and Telegram get it too (human-like AI plan, part 1).
 *
 * Never throws; null when there is no transcription key, the audio cannot be
 * fetched, or the model fails. No next/server (reachable from server.ts).
 */
import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getProviderKeys } from '@/lib/ai/providers/registry'
import { pickTranscriptionProvider, transcribeAudio } from '@/lib/ai/transcription'
import { recordAiUsage } from '@/lib/ai/usage'
import { emitToAccount } from '@/lib/socket'

/** Voice notes are small; WhatsApp's own audio limit is 16 MB. */
export const MAX_VOICE_BYTES = 16 * 1024 * 1024

/** Transcriptions one chat may use per window — each one is paid. */
export const VOICE_PER_CHAT = { limit: 10, windowMs: 10 * 60_000 }

export async function transcribeStoredAudio(args: {
  accountId: string
  /** Our messages.id row the transcript is written to. */
  messageId: string
  /** Who sent it: a blocked contact's audio is never fetched or paid for. */
  contactId?: string
  /** The chat: each gets VOICE_PER_CHAT transcriptions per window. */
  conversationId?: string
  getAudio: () => Promise<{ buffer: Buffer; mimeType: string }>
}): Promise<string | null> {
  try {
    if (args.contactId) {
      const { isContactBlocked } = await import('@/lib/whatsapp/spam-guard')
      if ((await isContactBlocked(args.contactId)).blocked) return null
    }
    if (args.conversationId) {
      const { checkRateLimit } = await import('@/lib/rate-limit')
      if (!checkRateLimit(`voice-transcribe:${args.conversationId}`, VOICE_PER_CHAT).success) return null
    }
    const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: args.accountId } })
    if (!aiConfig) return null
    const picked = pickTranscriptionProvider(getProviderKeys(aiConfig))
    if (!picked) return null

    const { buffer, mimeType } = await args.getAudio()
    if (buffer.length === 0 || buffer.length > MAX_VOICE_BYTES) return null

    const startedAt = Date.now()
    let result
    try {
      result = await transcribeAudio({ provider: picked.provider, apiKey: decrypt(picked.entry.api_key), audioBuffer: buffer, mimeType })
    } catch (err) {
      void recordAiUsage({
        accountId: args.accountId,
        provider: picked.provider,
        model: picked.provider === 'gemini' ? 'gemini-3.5-transcribe' : 'gpt-transcribe',
        feature: 'transcription',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - startedAt,
      })
      throw err
    }
    void recordAiUsage({
      accountId: args.accountId,
      provider: picked.provider,
      model: result.model,
      feature: 'transcription',
      tokens: result.usage,
      latencyMs: Date.now() - startedAt,
    })
    const transcript = result.text?.trim()
    if (!transcript) return null

    // Mirrored into content_text so the inbox and previews show the words.
    const updated = await prisma.message.update({
      where: { id: args.messageId },
      data: { transcript, content_text: transcript },
    })
    emitToAccount(args.accountId, 'message', { eventType: 'UPDATE', new: updated, old: {} })
    return transcript
  } catch (err) {
    console.error('[inbound-voice] failed:', err instanceof Error ? err.message : err)
    return null
  }
}

const META_CDN = [/(^|\.)fbcdn\.net$/i, /(^|\.)fbsbx\.com$/i, /(^|\.)cdninstagram\.com$/i]

/** Only Meta's own CDN, over https: a webhook's link never sends the server elsewhere. */
export function isMetaCdnUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && META_CDN.some((re) => re.test(u.hostname))
  } catch {
    return false
  }
}

/** Downloads an Instagram/Messenger attachment from Meta's CDN, size-capped. */
export async function fetchMetaCdnMedia(
  url: string,
  maxBytes: number,
  fallbackType: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!isMetaCdnUrl(url)) throw new Error('Media link is not on Meta’s CDN')
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`Media download failed (${res.status})`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new Error('Media is too large')
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > maxBytes) throw new Error('Media is too large')
  return { buffer, mimeType: (res.headers.get('content-type') ?? fallbackType).split(';')[0] }
}

export function fetchMetaCdnAudio(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
  return fetchMetaCdnMedia(url, MAX_VOICE_BYTES, 'audio/mp4')
}
