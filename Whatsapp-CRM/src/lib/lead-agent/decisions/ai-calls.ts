/**
 * The two small AI calls decisions make: "is this chat a sales enquiry?"
 * (one per conversation, ever) and "a five-line brief for the agent who is
 * handed a lead". Both check the AI budget first and record their usage
 * under the 'lead_agent' feature. Pure parsers are exported for tests.
 * No next/server imports.
 */
import { prisma } from '@/lib/db'
import { aiBudgetState } from '@/lib/ai/budget'
import { buildSummaryTranscript, type TranscriptRow } from '@/lib/ai/lead-summary'
import { generateAiReplyWithFallback } from '@/lib/ai/providers/registry'
import { recordAiUsage } from '@/lib/ai/usage'
import { cleanLine } from './text'
import { promiseSystemPrompt, readPromiseAnswer, STAFF_PROMISE_KINDS, staffPromiseSystemPrompt, type CustomerPromise } from '@/lib/leads/promise-words'

export type EnquiryVerdict = { isEnquiry: 'yes' | 'no' | 'unsure'; confidence: number; why: string }

export function classifySystemPrompt(): string {
  return [
    'You read one customer chat for a business and decide whether the person is a possible CUSTOMER (a sales enquiry: asking about products, services, prices, availability, booking, admission, visiting) as opposed to an existing customer asking for support, a vendor, spam, a wrong number or small talk.',
    'Reply with ONE JSON object and nothing else: {"is_enquiry":"yes|no|unsure","confidence":0-100,"why":"one short sentence"}',
    'confidence is how sure you are of your is_enquiry answer. Use "unsure" when the chat does not say enough.',
    'Use only facts in the chat. Never repeat phone numbers or ID numbers.',
  ].join('\n')
}

export function parseVerdict(raw: string): EnquiryVerdict | null {
  const m = /\{[\s\S]*\}/.exec(raw ?? '')
  if (!m) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>
  } catch {
    return null
  }
  const is = typeof o.is_enquiry === 'string' ? o.is_enquiry.trim().toLowerCase() : ''
  if (is !== 'yes' && is !== 'no' && is !== 'unsure') return null
  const c = typeof o.confidence === 'number' ? o.confidence : Number(o.confidence)
  if (!Number.isFinite(c)) return null
  const why = typeof o.why === 'string' ? cleanLine(o.why, 160) : ''
  return { isEnquiry: is, confidence: Math.min(100, Math.max(0, Math.round(c))), why }
}

export type AiOutcome<T> = { ok: true; value: T } | { ok: false; reason: 'budget' | 'no_ai' | 'empty' | 'failed' | 'unreadable' }

async function oneCall(args: { accountId: string; system: string; user: string; maxTokens: number; conversationId: string | null; now: Date }) {
  const budget = await aiBudgetState(args.accountId, args.now)
  if (budget.over) return { ok: false as const, reason: 'budget' as const }
  const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: args.accountId } })
  if (!aiConfig) return { ok: false as const, reason: 'no_ai' as const }
  const started = Date.now()
  try {
    const res = await generateAiReplyWithFallback(
      { ...aiConfig, temperature: Math.min(aiConfig.temperature, 0.2), max_tokens: Math.min(aiConfig.max_tokens || args.maxTokens, args.maxTokens) },
      args.system,
      args.user,
    )
    void recordAiUsage({
      accountId: args.accountId, provider: res.usedProvider, model: res.usedModel ?? 'unknown', feature: 'lead_agent',
      tokens: res.usage, latencyMs: Date.now() - started, conversationId: args.conversationId,
    })
    return { ok: true as const, reply: res.reply ?? '' }
  } catch (err) {
    console.error('[lead-decisions] AI call failed:', err instanceof Error ? err.message : err)
    return { ok: false as const, reason: 'failed' as const }
  }
}

/** One cheap classify call for one conversation. The transcript is masked before it leaves. */
export async function classifyEnquiry(args: { accountId: string; rows: TranscriptRow[]; conversationId: string; now: Date }): Promise<AiOutcome<EnquiryVerdict>> {
  const t = buildSummaryTranscript(args.rows)
  if (t.used === 0) return { ok: false, reason: 'empty' }
  const r = await oneCall({ accountId: args.accountId, system: classifySystemPrompt(), user: `The chat, oldest first:\n\n${t.text}`, maxTokens: 150, conversationId: args.conversationId, now: args.now })
  if (!r.ok) return r
  const v = parseVerdict(r.reply)
  return v ? { ok: true, value: v } : { ok: false, reason: 'failed' }
}

const BRIEF_SYSTEM = [
  'You write a hand-over brief for a team member who has just been given a customer lead.',
  'Write exactly up to 5 short lines, plain text, no bullets or markdown, in English: who they are and what they want; what we already said or did; what is still open; anything they should be careful about; the best next step.',
  'Use only facts in the chat. Never guess names, prices, dates or promises. Never repeat phone or ID numbers.',
].join('\n')

/** The last three customer lines, masked: the fallback when no AI summary can be made. */
export function lastCustomerLines(rows: TranscriptRow[], n = 3): string[] {
  return rows
    .filter((r) => r.sender_type === 'customer' && !r.deleted_at)
    .map((r) => ({ at: new Date(r.created_at).getTime(), text: (r.content_text ?? '').trim() || (r.transcript ?? '').trim() }))
    .filter((r) => r.text && !Number.isNaN(r.at))
    .sort((a, b) => b.at - a.at)
    .slice(0, n)
    .reverse()
    .map((r) => cleanLine(r.text, 140))
}

/** A short brief (up to 5 lines). Falls back to the last 3 masked customer lines on budget, outage or no AI. */
export async function briefFor(args: { accountId: string; rows: TranscriptRow[]; conversationId: string | null; now: Date }): Promise<{ lines: string[]; ai: boolean }> {
  const fallback = () => ({ lines: lastCustomerLines(args.rows).map((l) => `Customer: ${l}`), ai: false })
  const t = buildSummaryTranscript(args.rows)
  if (t.used === 0) return { lines: [], ai: false }
  const r = await oneCall({ accountId: args.accountId, system: BRIEF_SYSTEM, user: `The chat, oldest first:\n\n${t.text}`, maxTokens: 300, conversationId: args.conversationId, now: args.now })
  if (!r.ok) return fallback()
  const lines = r.reply
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\n+/)
    .map((l) => cleanLine(l.replace(/^\s*([-*•]|\d+[.)])\s+/, '').replace(/[*_`#]+/g, ''), 160))
    .filter(Boolean)
    .slice(0, 5)
  return lines.length > 0 ? { lines, ai: true } : fallback()
}

/**
 * Lead AI step 3 part B: did the customer's newest message promise something
 * on a day ("I'll pay on Friday")? rows end with that message; the chat is
 * masked before it leaves. ok + null = the AI read it and found no usable
 * promise; an empty, cut-off or non-JSON answer is 'unreadable' (that message is
 * asked again later; the AI itself is fine, so the pass goes on).
 */
export async function readCustomerPromise(args: { accountId: string; rows: TranscriptRow[]; messageDate: string; conversationId: string; now: Date }): Promise<AiOutcome<CustomerPromise | null>> {
  const t = buildSummaryTranscript(args.rows)
  if (t.used === 0) return { ok: false, reason: 'empty' }
  const user = `The newest message was written on ${args.messageDate}. The chat, oldest first; the LAST Customer line is the newest message:\n\n${t.text}`
  const r = await oneCall({ accountId: args.accountId, system: promiseSystemPrompt(), user, maxTokens: 150, conversationId: args.conversationId, now: args.now })
  if (!r.ok) return r
  const a = readPromiseAnswer(r.reply)
  if (a.status === 'unreadable') return { ok: false, reason: 'unreadable' }
  return { ok: true, value: a.status === 'promise' ? a.value : null }
}

/**
 * Step 3 part C: did a team member, in the newest "Us" line, promise the
 * customer something on a day ("I'll call you back with the price on
 * Friday")? Same rules as readCustomerPromise.
 */
export async function readStaffPromise(args: { accountId: string; rows: TranscriptRow[]; messageDate: string; conversationId: string; now: Date }): Promise<AiOutcome<CustomerPromise | null>> {
  const t = buildSummaryTranscript(args.rows)
  if (t.used === 0) return { ok: false, reason: 'empty' }
  const user = `The newest message was written on ${args.messageDate}. The chat, oldest first; the LAST Us line is the newest message:\n\n${t.text}`
  const r = await oneCall({ accountId: args.accountId, system: staffPromiseSystemPrompt(), user, maxTokens: 150, conversationId: args.conversationId, now: args.now })
  if (!r.ok) return r
  const a = readPromiseAnswer(r.reply, STAFF_PROMISE_KINDS)
  if (a.status === 'unreadable') return { ok: false, reason: 'unreadable' }
  return { ok: true, value: a.status === 'promise' ? a.value : null }
}
