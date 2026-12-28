/**
 * The one AI call per lead: how ready is this person, and — only if a
 * follow-up is due — a short message in the customer's own language.
 *
 * Pure helpers here (prompt, parsing, draft checks). The model call itself
 * lives in deps.ts so these stay testable without a network.
 *
 * What a draft may never contain, enforced in code after the model answers:
 * a price or amount of money, a date or time, and anything the business's
 * accuracy rules block. The prompt asks for the same, but only the code
 * check counts.
 */
import { checkAccuracyRules, type AccuracyRules } from '@/lib/ai/accuracy-rules'

export type Score = 'hot' | 'warm' | 'cold'

export interface Assessment {
  score: Score
  /** Why, in plain words for a colleague. */
  reason: string
  /** English name of the customer's language: Malayalam, Manglish, English… */
  language: string
  /** A message for the customer, or null. */
  draft: string | null
  /** Step 6c: the draft followed the style of replies that won this many sales here. */
  styleWon?: number
  /** Step 7d-1: the customer asked to visit / book (free times are added by code, never by the model).
   *  Step 7d-2: or to pay — `item` says for what; the amount is found by code, never by the model. */
  wants?: 'booking' | 'payment'
  /** Step 7d-2: what the customer wants to pay for, in a few words from the chat. Only with wants 'payment'. */
  item?: string
}

export const MAX_DRAFT = 400

export function assessSystemPrompt(args: {
  wantDraft: boolean
  accuracyBlock: string
  firstName: string | null
  /** The business's own preferences (layer 2, src/lib/ai-agents/profile.ts). Placed at the very end, after every locked rule. */
  businessBlock?: string
  /** Step 6c: replies that won sales here (best-style.ts), style only. */
  styleBlock?: string
  /** Step 7d-1: the business books through Google Calendar, so the model says when the customer wants to book. */
  booking?: boolean
  /** Step 7d-2: a payment gateway is connected for this chat's number, so the model says when the customer wants to pay. */
  payment?: boolean
}): string {
  const booking = Boolean(args.booking && args.wantDraft)
  const payment = Boolean(args.payment && args.wantDraft)
  const asks = booking || payment
  const wantsOptions = [booking ? 'booking' : '', payment ? 'payment' : '', 'none'].filter(Boolean).join('|')
  return [
    'You are a sharp, warm sales coordinator at a business, reading one customer chat to help your team.',
    asks
      ? `Reply with ONE JSON object and nothing else: {"score":"hot|warm|cold","reason":"...","language":"...","draft":"...","wants":"${wantsOptions}"${payment ? ',"item":"..."' : ''}}`
      : 'Reply with ONE JSON object and nothing else: {"score":"hot|warm|cold","reason":"...","language":"...","draft":"..."}',
    'score: hot = ready to act soon or asked for price/visit/booking; warm = interested, needs a nudge; cold = vague, silent or unlikely.',
    'reason: one or two plain sentences for a colleague, quoting what the customer actually asked. No jargon.',
    'language: the language the customer writes in (Malayalam, Manglish, English, Hindi, ...).',
    asks
      ? `draft: a short reply to the customer's last message (at most 2 sentences) in THAT language and script, like a thoughtful person would write. ${args.firstName ? `Address them as ${args.firstName}.` : ''} Acknowledge what they asked. No emojis spam, no "Dear valued customer", no robotic phrases. NEVER write a price, fee, amount, date or time, and never promise a discount or availability.`
      : args.wantDraft
      ? `draft: a short follow-up message to the customer (at most 2 sentences) in THAT language and script, like a thoughtful person would write. ${args.firstName ? `Address them as ${args.firstName}.` : ''} Refer to what they actually asked. No emojis spam, no "Dear valued customer", no robotic phrases. NEVER write a price, fee, amount, date or time, and never promise a discount or availability.`
      : 'draft: always an empty string.',
    booking
      ? 'wants: "booking" only when the customer asked to visit, meet, book an appointment, consult or see a demo, or agreed to come; otherwise "none". When it is "booking", the draft offers to fix a time to meet without naming any day or time: the free times are added under it by the system.'
      : '',
    payment
      ? 'wants: "payment" only when the customer clearly asked how to pay, asked for a payment link or the account details, or said they want to pay now. item: what they want to pay for, in a few words taken from the chat (the course, service or product and the kind of fee), else "". Never write the amount anywhere: the system finds it in the business\'s own price list.'
      : '',
    args.wantDraft ? args.styleBlock ?? '' : '',
    args.accuracyBlock,
    'Use only facts in the chat. Never invent details.',
    // Last, so every locked rule above comes before the business's own wishes.
    args.businessBlock ?? '',
  ].filter(Boolean).join('\n')
}

export function assessUserMessage(args: { title: string; fields: string[]; transcript: string }): string {
  return [`Lead: ${args.title}`, ...args.fields, '', 'Chat, oldest first:', args.transcript].join('\n')
}

const DATEISH = /\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}\b|\b\d{1,2}\s?(am|pm)\b|\b\d{1,2}:\d{2}\b|\b(today|tomorrow|tonight)\s+at\b/i

/** Null when the draft breaks a rule that code (not the model) enforces. */
export function checkDraft(text: string, rules: AccuracyRules): string | null {
  const t = text.replace(/\s+/g, ' ').trim()
  if (!t) return null
  if (t.length > MAX_DRAFT) return null
  if (DATEISH.test(t)) return null
  // Money is blocked for every business here, whatever its price policy.
  if (checkAccuracyRules(t, { ...rules, price_policy: 'never' }).length > 0) return null
  return t
}

export function parseAssessment(raw: string, rules: AccuracyRules, wantDraft: boolean, allow?: { payment?: boolean }): Assessment | null {
  const m = /\{[\s\S]*\}/.exec(raw ?? '')
  if (!m) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>
  } catch {
    return null
  }
  const score = o.score === 'hot' || o.score === 'warm' || o.score === 'cold' ? o.score : null
  const reason = typeof o.reason === 'string' ? o.reason.replace(/\s+/g, ' ').trim().slice(0, 400) : ''
  if (!score || !reason) return null
  const language = typeof o.language === 'string' && o.language.trim() ? o.language.trim().slice(0, 40) : 'English'
  const draft = wantDraft && typeof o.draft === 'string' ? checkDraft(o.draft, rules) : null
  // Step 7d-2: "payment" counts only when it was asked for, and only with what it is for.
  const item = typeof o.item === 'string' ? o.item.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  const wants =
    wantDraft && o.wants === 'booking' ? { wants: 'booking' as const }
    : wantDraft && allow?.payment === true && o.wants === 'payment' && item ? { wants: 'payment' as const, item }
    : {}
  return { score, reason, language, draft, ...wants }
}
