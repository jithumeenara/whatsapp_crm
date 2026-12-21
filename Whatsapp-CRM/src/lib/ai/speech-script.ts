/**
 * Manglish written in Malayalam script, for speaking.
 *
 * Human-like AI plan, part 4 (owner, 2026-12-12). A customer who writes
 * Manglish gets a Manglish reply, and the voice is picked from the script
 * (cloud-tts.ts): Latin letters mean the English voice, which read
 * "fees ethra aanu" with an English accent. One small model call writes the
 * spoken part in Malayalam script, so the Malayalam voice reads it the way
 * a Malayali would say it. Only the spoken copy changes — the written reply
 * the customer sees stays as it was.
 *
 * Never throws and never blocks a voice reply: on any failure, a timeout or
 * an answer that does not look right, the original text is spoken.
 */
import { GoogleGenerativeAI } from '@/lib/ai/genai'
import { detectLanguageSignal, scriptOf } from './language'
import { thinkingConfigFor } from './reasoning'
import { TRANSLATE_MODEL } from './translate'
import { recordAiUsage, tokensFromGemini } from './usage'

const TIMEOUT_MS = 2500
const MALAYALAM = /[ഀ-ൿ]/g

/** Latin-only text that reads as Malayalam (two or more Manglish words). */
export function needsMalayalamScript(text: string): boolean {
  if (!text?.trim() || scriptOf(text)) return false
  return detectLanguageSignal(text).looksRomanizedMalayalam
}

export function scriptPrompt(text: string): string {
  return [
    'This is a chat reply written in Malayalam using English letters (Manglish). It will be read aloud by a Malayalam voice.',
    'Write the same reply in Malayalam script.',
    '- Do not translate, add, remove or explain anything.',
    '- English words a Malayali would say in English (course, fees, doctor, booking) are written in Malayalam script as they are pronounced.',
    '- Keep numbers, times, prices, names, links and codes exactly as they are.',
    '- Return only the rewritten text.',
    '',
    text.slice(0, 1500),
  ].join('\n')
}

/** The reply in Malayalam script, or null to speak the original. */
/** The digits in a text, in order; Malayalam digits (U+0D66–U+0D6F) read as 0–9. */
function digitsOf(text: string): string {
  return text.replace(/[൦-൯]/g, (d) => String(d.charCodeAt(0) - 0x0d66)).replace(/\D/g, '')
}

export async function toMalayalamScript(apiKey: string, text: string, accountId?: string): Promise<string | null> {
  const startedAt = Date.now()
  try {
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel(
      {
        model: TRANSLATE_MODEL,
        generationConfig: { temperature: 0, ...(thinkingConfigFor(TRANSLATE_MODEL, 'minimal') ?? {}) },
      },
      { timeout: TIMEOUT_MS },
    )
    const call = model.generateContent(scriptPrompt(text))
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS))
    const res = await Promise.race([call, timeout])
    if (accountId) {
      void recordAiUsage({
        accountId,
        provider: 'gemini',
        model: TRANSLATE_MODEL,
        feature: 'translation',
        tokens: tokensFromGemini(res.response.usageMetadata),
        latencyMs: Date.now() - startedAt,
      })
    }
    const out = res.response.text().trim()
    // Mostly Malayalam letters, and about the same length as what went in:
    // anything else is a model that answered, explained or cut it short.
    const letters = out.replace(/[\s\d\p{P}\p{S}]/gu, '').length
    const malayalam = (out.match(MALAYALAM) ?? []).length
    if (!out || letters === 0 || malayalam / letters < 0.6) return null
    if (out.length < text.length * 0.4 || out.length > text.length * 2.5) return null
    // A voice-only reply has no written copy to check: a time, price or
    // phone number must be spoken exactly as written, or not rewritten at all.
    if (digitsOf(out) !== digitsOf(text)) return null
    console.log(`[speech] Manglish written in Malayalam script · ${Date.now() - startedAt}ms`)
    return out
  } catch (err) {
    console.warn('[speech] Malayalam script skipped:', err instanceof Error ? err.message : err)
    return null
  }
}
