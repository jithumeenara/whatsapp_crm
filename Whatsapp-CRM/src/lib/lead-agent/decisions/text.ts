/**
 * Small pure text helpers for decisions: masking what goes into an ask,
 * spotting a question, picking the language of the fixed handover message,
 * and screening an owner's typed answer. No database, no next/server.
 */
import { maskSensitiveNumbers } from '@/lib/ai/image-reading'

/** No phone number ever appears in an ask: 7+ digits (spaces, dashes, a leading +) become "…1234". */
export function maskForAsk(input: string): string {
  const base = maskSensitiveNumbers(input)
  return base.replace(/\+?\d(?:[\d\s().-]{5,}\d)/g, (m) => {
    const digits = m.replace(/\D/g, '')
    return digits.length >= 7 ? `…${digits.slice(-4)}` : m
  })
}

/** One short line for an ask: control characters out, spaces collapsed, masked, capped. */
export function cleanLine(input: string, max: number): string {
  const t = maskForAsk(input.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

const QUESTION_START = /^(what|when|where|which|who|whom|whose|why|how|can|could|do|does|did|is|are|am|was|were|will|would|should|shall|may|has|have|any)\b/i
// Malayalam question words and endings, and common Manglish / Hindi / Tamil ones.
const QUESTION_MARKERS = /(എത്ര|എന്ത്|എന്താ|എങ്ങനെ|എവിടെ|എപ്പോൾ|എപ്പോ|ആണോ|ഉണ്ടോ|ആയിരിക്കുമോ|\b(ethra|entha|enthu|engane|evide|eppo|eppozha|aano|undo|undo|indo|kitto|kittumo|kya|kitna|kaise|kab|kahan|kyun|evlo|enna|eppadi|enge|eppo)\b|क्या|कितना|कैसे|कब|कहाँ|क्यों|என்ன|எவ்வளவு|எப்படி|எங்கே|எப்போது)/iu

/** The last customer message reads as a question. */
export function looksLikeQuestion(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length < 3) return false
  if (/[?？]/.test(t)) return true
  if (QUESTION_START.test(t)) return true
  return QUESTION_MARKERS.test(t)
}

export type HandoverLanguage = 'en' | 'ml' | 'manglish' | 'hi' | 'ta'

const MANGLISH = /\b(njan|ente|enikku|ningal|ningalude|venam|venda|aanu|alle|ethra|entha|enthu|evide|engane|cheyyam|cheyyan|ariyan|parayam|thanks?\s?chetta|chetta|chechi)\b/gi

/** The language to answer in, from the customer's own recent words (script first, then Manglish markers). */
export function detectHandoverLanguage(samples: string[]): HandoverLanguage {
  const text = samples.join(' ')
  const count = (re: RegExp) => (text.match(re) ?? []).length
  const ml = count(/[ഀ-ൿ]/g)
  const hi = count(/[ऀ-ॿ]/g)
  const ta = count(/[஀-௿]/g)
  const best = Math.max(ml, hi, ta)
  if (best >= 2) return best === ml ? 'ml' : best === hi ? 'hi' : 'ta'
  // One marker can be a name or an English word; two is a pattern.
  return count(MANGLISH) >= 2 ? 'manglish' : 'en'
}

/** Fixed text per language, never written by the AI. `{name}` is the agent's first name. */
export const HANDOVER_TEMPLATES: Record<HandoverLanguage, string> = {
  en: '{name} from our team will help you shortly.',
  ml: '{name} ഞങ്ങളുടെ ടീമിൽ നിന്ന് ഉടൻ നിങ്ങളെ സഹായിക്കും.',
  manglish: '{name} nammude team-il ninnu udan ningale sahayikkum.',
  hi: '{name} हमारी टीम से जल्द ही आपकी मदद करेंगे।',
  ta: '{name} எங்கள் குழுவிலிருந்து விரைவில் உங்களுக்கு உதவுவார்.',
}

export function handoverMessage(language: HandoverLanguage, agentFirstName: string | null): string {
  const name = agentFirstName?.trim() || 'A colleague'
  return HANDOVER_TEMPLATES[language].replace('{name}', name)
}

const AADHAAR = /(?<!\d)[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?!\d)/
const OTP = /\b(otp|one[- ]time (?:password|code)|verification code)\b[^0-9]{0,20}\d{4,8}\b|\b\d{4,8}\b[^0-9]{0,12}\b(is|as)? ?(your )?(otp|verification code)\b/i

/** Why an owner's typed answer may not be sent to a customer, or null. Prices are allowed: the owner may state them. */
export function ownerReplyProblem(text: string): string | null {
  const t = text.trim()
  if (!t) return 'Write the answer first.'
  if (t.length > 1000) return 'That answer is too long: at most 1000 characters.'
  if (AADHAAR.test(t)) return 'That looks like an Aadhaar number, so it was not accepted. Take it out and send again.'
  if (OTP.test(t)) return 'That looks like a one-time code (OTP), so it was not accepted. Take it out and send again.'
  return null
}
