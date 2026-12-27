/**
 * Lead AI step 7a: win back lost leads when the business has an offer.
 *
 * The owner writes the offer in their own words, picks which of the
 * business's own lost reasons it answers, and when it ends (migration 247,
 * lead_agent_offers). Each sweep round, Lead AI looks for leads lost for
 * one of those reasons in the last 180 days and writes them a message.
 *
 * Rules (owner, 2026-12-27):
 * - Every message waits for a person: it is an ordinary draft_message row
 *   in the lead's Lead AI card, approved through decide.ts like every other
 *   draft. Autopilot never sends it: deliver() only sends the draft it has
 *   just written, or one held for hours (payload.held), and these are neither.
 * - At most 30 a day per business, and one win-back per person in 90 days.
 * - The price and terms come only from the offer text, word for word. The
 *   AI writes at most one opening sentence, and a sentence with a number,
 *   a currency sign or a link is thrown away (a plain greeting is used).
 * - Outside the 24-hour window only the offer's approved template can go,
 *   on WhatsApp. Nobody who said stop, is do-not-disturb, said they are not
 *   interested or cannot get WhatsApp messages gets a draft.
 * - When the offer ends (its date, or the owner), its unsent drafts are
 *   cleared.
 *
 * Loaded by server.ts through the sweep: no next/server in this graph.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { dayKey, dayStartIso } from '@/lib/audit/zoned'
import { aiBudgetState } from '@/lib/ai/budget'
import { buildSummaryTranscript } from '@/lib/ai/lead-summary'
import { generateAiReplyWithFallback } from '@/lib/ai/providers/registry'
import { recordAiUsage } from '@/lib/ai/usage'
import { buildDeps, firstNameOf, gatherFacts, LEAD_SELECT } from './deps'
import { claimAction, finishAction, type AgentSettings } from './store'
import { checkAutoSend } from './limits'
import { needsCustomerStart, type AgentChannel } from './channels'
import { capabilitiesOf, type AgentMode } from './modes'

export const LOOK_BACK_DAYS = 180
export const PER_DAY = 30
export const PER_ROUND = 10
export const REPEAT_DAYS = 90
export const MAX_OFFER_TEXT = 500
export const MAX_ACTIVE_OFFERS = 5
export const MAX_DAYS_AHEAD = 90
const DAY = 86_400_000

export const OFFER_ENDED_REASON = 'The offer ended, so this message was not sent.'

/** The dedupe "day" of a win-back row: one per lead per offer, ever. */
export function winBackDayKey(offerId: string): string {
  return `wb-${offerId}`
}

/**
 * The AI's opening sentence, or null when it is not safe to use. The offer
 * text carries every price, date and term; anything in the opening that looks
 * like one (a digit in any script, a currency sign, a percent, a link) means
 * the sentence is dropped, never trimmed.
 */
export function safeOpening(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const line = raw.trim().split(/\r?\n/)[0]?.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim() ?? ''
  if (line.length < 3 || line.length > 200) return null
  // Any number character (digits in every script, superscripts, fractions) and any currency sign.
  if (/[\p{N}\p{Sc}%]/u.test(line)) return null
  if (/\brs\.?\s|\binr\b/i.test(line)) return null
  // Links, bare domains (WhatsApp makes them links) and template slots.
  if (/https?:|www\.|\{\{|@/i.test(line)) return null
  if (/[\p{L}\p{M}\d-]\.[a-z]{2,}\b|\s+dot\s+[a-z]{2,}\b/iu.test(line)) return null
  // Words that talk about the offer itself. Only English can be listed; staff approve every message anyway.
  if (/\b(offer|discount|free|percent|price|fee|fees|rupees?|lakhs?|thousand|hundred|half|cheap|save|saving|deal|cashback)\b/i.test(line)) return null
  return line
}

/** The message: the opening (or a plain greeting), then the offer exactly as the owner wrote it. */
export function winBackText(a: { opening: string | null; firstName: string | null; offerText: string }): string {
  const head = a.opening ?? `Hi ${a.firstName ?? 'there'},`
  return `${head}\n\n${a.offerText.trim()}`
}

/** The facts that stop a win-back draft altogether, as checkAutoSend names them. */
const HARD_STOPS = new Set(['opted_out', 'dnd', 'not_interested', 'meta_opted_out', 'meta_unreachable'])

export interface OfferRow {
  id: string
  offer_text: string
  reasons: string[]
  template: string | null
  template_language: string | null
  ends_at: Date
}

/** Ends offers whose date has passed and clears their unsent drafts. Returns how many ended. */
export async function endFinishedOffers(accountId: string, now: Date): Promise<number> {
  const due = await prisma.leadAgentOffer.findMany({
    where: { account_id: accountId, status: 'active', ends_at: { lte: now } },
    select: { id: true },
    take: 50,
  })
  let ended = 0
  for (const o of due) {
    const r = await prisma.leadAgentOffer.updateMany({
      where: { id: o.id, account_id: accountId, status: 'active' },
      data: { status: 'ended', ended_at: now },
    })
    if (r.count > 0) ended++
    // Cleared even when somebody else ended it a moment ago: clearing twice changes nothing.
    await clearOfferDrafts(accountId, o.id)
  }
  return ended
}

/** Unsent drafts of one offer become skipped. Conditional on status 'draft', so a draft being approved right now is left to its approver. */
export async function clearOfferDrafts(accountId: string, offerId: string): Promise<number> {
  return prisma.$executeRaw(Prisma.sql`
    UPDATE lead_agent_actions
       SET status = 'skipped', reason = ${OFFER_ENDED_REASON}
     WHERE account_id = ${accountId}::uuid
       AND action = 'draft_message'
       AND status = 'draft'
       AND payload->>'win_back_offer_id' = ${offerId}`)
}

/** Win-back drafts written today (not the ones skipped): the 30-a-day limit counts what staff have to look at. */
export async function draftsMadeToday(accountId: string, since: Date): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
    SELECT count(*)::int AS n
      FROM lead_agent_actions
     WHERE account_id = ${accountId}::uuid
       AND action = 'draft_message'
       AND payload->>'win_back_offer_id' IS NOT NULL
       AND status <> 'skipped'
       AND created_at >= ${since}`)
  return rows[0]?.n ?? 0
}

/**
 * Leads this offer may go to, newest loss first, one per person:
 * lost (not won) for one of the offer's reasons in the last 180 days, not
 * hidden, with a contact; that person has no open lead and no later win,
 * was not tried for this offer before (on any of their leads), and got no
 * win-back in 90 days (a rejected one counts: the team decided).
 */
export async function winBackCandidates(accountId: string, offer: OfferRow, now: Date, limit: number): Promise<Array<{ id: string; lost_reason_key: string }>> {
  if (limit <= 0 || offer.reasons.length === 0) return []
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * DAY)
  const repeatSince = new Date(now.getTime() - REPEAT_DAYS * DAY)
  const dayTag = winBackDayKey(offer.id)
  return prisma.$queryRaw<Array<{ id: string; lost_reason_key: string }>>(Prisma.sql`
    SELECT x.id, x.lost_reason_key FROM (
      SELECT DISTINCT ON (l.contact_id) l.id, l.lost_reason_key, l.lost_at
        FROM leads l
       WHERE l.account_id = ${accountId}::uuid
         AND l.status = 'closed'
         AND l.converted_at IS NULL
         AND l.lost_at IS NOT NULL
         AND l.lost_at >= ${since}
         AND l.is_hidden = false
         AND l.ai_suggested = false
         AND l.contact_id IS NOT NULL
         AND l.lost_reason_key = ANY(${offer.reasons}::text[])
         AND NOT EXISTS (
           SELECT 1 FROM leads o
            WHERE o.account_id = l.account_id AND o.contact_id = l.contact_id AND o.status <> 'closed')
         AND NOT EXISTS (
           SELECT 1 FROM leads w
            WHERE w.account_id = l.account_id AND w.contact_id = l.contact_id
              AND w.converted_at IS NOT NULL AND w.converted_at > l.lost_at)
         AND NOT EXISTS (
           SELECT 1 FROM lead_agent_actions a
             JOIN leads q ON q.id = a.lead_id AND q.account_id = a.account_id
            WHERE a.account_id = l.account_id AND q.contact_id = l.contact_id AND a.day_key = ${dayTag})
         AND NOT EXISTS (
           SELECT 1 FROM lead_agent_actions a
             JOIN leads p ON p.id = a.lead_id AND p.account_id = a.account_id
            WHERE a.account_id = l.account_id
              AND p.contact_id = l.contact_id
              AND a.action = 'draft_message'
              AND a.payload->>'win_back_offer_id' IS NOT NULL
              AND a.status IN ('draft', 'approved', 'sent', 'rejected')
              AND a.created_at >= ${repeatSince})
       ORDER BY l.contact_id, l.lost_at DESC
    ) x
    ORDER BY x.lost_at DESC
    LIMIT ${limit}`)
}

/** One short opening sentence from the AI, in the customer's language. null = none (budget, no AI set up, a failure, or not safe). */
async function writeOpening(a: {
  accountId: string; now: Date; conversationId: string | null
  rows: Parameters<typeof buildSummaryTranscript>[0]; firstName: string | null; reason: string
}): Promise<string | null> {
  try {
    if ((await aiBudgetState(a.accountId, a.now)).over) return null
    const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: a.accountId } })
    if (!aiConfig) return null
    const t = buildSummaryTranscript(a.rows)
    const system = [
      'You write the first sentence of a friendly message from a business to a customer who did not go ahead earlier.',
      `They stopped because: ${a.reason}.`,
      a.firstName ? `Their first name is ${a.firstName}.` : 'Do not guess a name.',
      'The offer itself is added after your sentence, word for word. So do NOT mention any price, number, date, discount, fee, link or detail of the offer, and promise nothing.',
      'Write in the language the customer used in the chat. One sentence, at most 25 words, warm and simple.',
      'Reply with the sentence only.',
    ].join('\n')
    const started = Date.now()
    const res = await generateAiReplyWithFallback(
      { ...aiConfig, temperature: Math.min(aiConfig.temperature, 0.3), max_tokens: Math.min(aiConfig.max_tokens || 120, 120) },
      system,
      t.used > 0 ? `Chat, oldest first:\n${t.text}` : 'There is no chat to go on.',
    )
    void recordAiUsage({
      accountId: a.accountId, provider: res.usedProvider, model: res.usedModel ?? 'unknown', feature: 'lead_agent',
      tokens: res.usage, latencyMs: Date.now() - started, conversationId: a.conversationId,
    })
    return safeOpening(res.reply)
  } catch (err) {
    console.error('[lead-agent] win-back opening failed:', err instanceof Error ? err.message : err)
    return null
  }
}

/** What one candidate gets: a draft payload, or the reason there is none. */
export type WinBackPlan =
  | { payload: Record<string, unknown> }
  | { skip: string }

/**
 * One round for one business: end finished offers, then write drafts for the
 * active ones, at most PER_ROUND now and PER_DAY today. Never throws.
 */
export async function winBackRound(a: {
  accountId: string; settings: AgentSettings; mode: AgentMode; now: Date; tz: string; timeLeft?: () => boolean
}): Promise<number> {
  const { accountId, settings, mode, now, tz } = a
  const timeLeft = a.timeLeft ?? (() => true)
  let made = 0
  try {
    await endFinishedOffers(accountId, now)
    // Suggest touches no customer message (modes.ts): no win-back drafts either.
    if (!capabilitiesOf(mode).draftsMessages) return 0
    const offers = await prisma.leadAgentOffer.findMany({
      where: { account_id: accountId, status: 'active', ends_at: { gt: now } },
      orderBy: { created_at: 'asc' },
      take: MAX_ACTIVE_OFFERS,
      select: { id: true, offer_text: true, reasons: true, template: true, template_language: true, ends_at: true },
    })
    if (offers.length === 0) return 0
    const iso = dayStartIso(dayKey(now, tz), tz)
    const today = await draftsMadeToday(accountId, iso ? new Date(iso) : new Date(now.getTime() - DAY))
    let room = Math.min(PER_ROUND, PER_DAY - today)
    for (const offer of offers) {
      if (room <= 0 || !timeLeft()) break
      const candidates = await winBackCandidates(accountId, offer, now, room)
      for (const c of candidates) {
        if (room <= 0 || !timeLeft()) break
        const ok = await draftOne({ accountId, settings, mode, now, tz, offer, leadId: c.id, reason: c.lost_reason_key })
        if (ok) { made++; room-- }
      }
    }
  } catch (err) {
    console.error(`[lead-agent] win-back round failed for ${accountId}:`, err instanceof Error ? err.message : err)
  }
  return made
}

/** Claims the lead for this offer (once, ever), then writes its draft. true = a draft is waiting for staff. */
async function draftOne(a: {
  accountId: string; settings: AgentSettings; mode: AgentMode; now: Date; tz: string; offer: OfferRow; leadId: string; reason: string
}): Promise<boolean> {
  const { accountId, offer } = a
  const why = `Lost for "${a.reason}". A new offer may suit them.`
  // Claimed as skipped first: a crash half-way never leaves an empty draft in the card.
  const id = await claimAction({
    accountId, leadId: a.leadId, action: 'draft_message', status: 'skipped', reason: 'Being written.',
    payload: { win_back_offer_id: offer.id }, dayKey: winBackDayKey(offer.id),
  })
  if (!id) return false
  try {
    const lead = await prisma.lead.findFirst({ where: { id: a.leadId, account_id: accountId }, select: LEAD_SELECT })
    if (!lead) { await finishAction(accountId, id, 'skipped', 'The lead is no longer there.'); return false }
    const { chat } = await gatherFacts(lead, accountId, a.now, a.tz)
    const deps = await buildDeps({ lead, settings: a.settings, mode: a.mode, now: a.now, tz: a.tz, chat })
    const facts = await deps.sendFacts('text')
    const plan = await planDraft({
      accountId, now: a.now, offer, reason: a.reason, facts,
      channel: (chat.channel ?? 'whatsapp') as AgentChannel,
      conversationId: chat.conversationId, rows: chat.rows, contactId: lead.contact_id,
    })
    if ('skip' in plan) { await finishAction(accountId, id, 'skipped', plan.skip, { win_back_offer_id: offer.id }); return false }
    await finishAction(accountId, id, 'draft', why, plan.payload)
    return true
  } catch (err) {
    console.error(`[lead-agent] win-back draft failed for ${a.leadId}:`, err instanceof Error ? err.message : err)
    await finishAction(accountId, id, 'skipped', 'The message could not be prepared.', { win_back_offer_id: offer.id }).catch(() => {})
    return false
  }
}

/** The draft for one lead under every rule above. Exported for the tests. */
export async function planDraft(a: {
  accountId: string; now: Date; offer: OfferRow; reason: string
  facts: Awaited<ReturnType<Awaited<ReturnType<typeof buildDeps>>['sendFacts']>>
  channel: AgentChannel; conversationId: string | null
  rows: Parameters<typeof buildSummaryTranscript>[0]; contactId: string | null
}): Promise<WinBackPlan> {
  const { facts, channel, offer } = a
  if (!a.conversationId) return { skip: 'There is no chat with this person to write on.' }
  const stop = checkAutoSend({ ...facts, mode: 'autopilot', kind: facts.windowOpen ? 'text' : 'template' })
  if (!stop.allow && HARD_STOPS.has(stop.code)) return { skip: `${stop.reason} (${stop.code})` }
  if (needsCustomerStart(channel) && facts.customerStarted !== true) return { skip: 'The customer has not written on this chat, so nothing can be sent there.' }
  if (channel === 'email' && facts.hasEmail === false) return { skip: 'This person has no email address.' }
  const chatRef = { channel, conversation_id: a.conversationId }
  const base = { win_back_offer_id: offer.id, win_back_reason: a.reason.slice(0, 60), ...chatRef }

  const contact = a.contactId
    ? await prisma.contact.findFirst({ where: { id: a.contactId, account_id: a.accountId }, select: { name: true } })
    : null
  const first = firstNameOf(contact?.name)

  if (facts.windowOpen) {
    const opening = await writeOpening({ accountId: a.accountId, now: a.now, conversationId: a.conversationId, rows: a.rows, firstName: first, reason: a.reason })
    return { payload: { kind: 'text', text: winBackText({ opening, firstName: first, offerText: offer.offer_text }), ...base } }
  }
  // Outside the window: only the offer's approved template, and only on WhatsApp.
  if (channel !== 'whatsapp') return { skip: 'More than 24 hours since they wrote on this channel, so nothing can be sent now.' }
  if (!offer.template) return { skip: 'More than 24 hours since they wrote, and this offer has no WhatsApp template.' }
  const t = await prisma.messageTemplate.findFirst({
    where: { account_id: a.accountId, name: offer.template, status: 'APPROVED', ...(offer.template_language ? { language: offer.template_language } : {}) },
    select: { body_text: true },
  })
  const vars = (t?.body_text.match(/\{\{\d+\}\}/g) ?? []).length
  if (!t || vars > 1) return { skip: 'The offer\'s template is not approved any more, or uses more than one variable.' }
  const name = first ?? 'there'
  return {
    payload: {
      kind: 'template', template: offer.template, template_language: offer.template_language,
      params: vars === 1 ? [name] : [], text: t.body_text.replace(/\{\{\d+\}\}/g, name), ...base,
    },
  }
}
