/**
 * What staff do with the agent's proposals: approve / edit / reject a
 * message draft, or apply a suggestion. Every decision is claimed with a
 * conditional update first, so a double click (or two people) acts once.
 */
import { SLOT_MARGIN_MINUTES, SLOTS_PASSED_TEXT, slotTooSoon } from './booking'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { canViewAllLeads, type AccountRole } from '@/lib/auth/roles'
import { buildDeps, gatherFacts, LEAD_SELECT } from './deps'
import { getAgentSettings } from './store'
import { normalizeMode } from './modes'
import { chatBelongsToSomeoneElse } from './scope'
import { channelLabel, needsCustomerStart, normalizeChannel } from './channels'
import { NO_EMAIL_REASON } from './limits'
import { OFFER_ENDED_REASON } from './win-back'
import { MAX_PAYMENT_AMOUNT, sendPaymentRequest, validPaymentAmount } from '@/lib/payments/send-request'

const OFFER_ENDED_TEXT = 'This offer has ended, so the message was not sent.'

export const MAX_APPROVED_TEXT = 1000

export class DecideError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

interface Who { userId: string; role: AccountRole }

async function loadForAction(accountId: string, actionId: string, who: Who) {
  const action = await prisma.leadAgentAction.findFirst({ where: { id: actionId, account_id: accountId } })
  if (!action || !action.lead_id) throw new DecideError('That item was not found.', 404)
  const lead = await prisma.lead.findFirst({ where: { id: action.lead_id, account_id: accountId }, select: LEAD_SELECT })
  if (!lead) throw new DecideError('That lead was not found.', 404)
  // An agent works only a lead that is theirs or still in the pool.
  if (!canViewAllLeads(who.role) && lead.assigned_to && lead.assigned_to !== who.userId) {
    throw new DecideError('This lead belongs to somebody else.', 403)
  }
  // ...and not one whose chat is a colleague's: the Inbox would not show it to them either.
  if (!canViewAllLeads(who.role) && (await chatBelongsToSomeoneElse(accountId, lead.contact_id, who.userId))) {
    throw new DecideError('This lead belongs to somebody else.', 403)
  }
  return { action, lead }
}

async function context(accountId: string, lead: Awaited<ReturnType<typeof loadForAction>>['lead'], actorUserId?: string, forced?: { conversationId?: string | null; channel?: string | null }) {
  const now = new Date()
  const tz = await businessTimezone(accountId)
  const settings = await getAgentSettings(accountId)
  const { chat } = await gatherFacts(lead, accountId, now, tz, forced)
  const deps = await buildDeps({ lead, settings, mode: normalizeMode(settings.mode), now, tz, chat, actorUserId })
  return { deps, settings, chat, now }
}

export async function approveDraft(accountId: string, actionId: string, who: Who, editedText?: string | null): Promise<{ sent: true }> {
  const { action, lead } = await loadForAction(accountId, actionId, who)
  if (action.action !== 'draft_message') throw new DecideError('That is not a message draft.', 400)
  const payload = (action.payload ?? {}) as { text?: unknown; kind?: unknown; template?: unknown; params?: unknown; template_language?: unknown; channel?: unknown; conversation_id?: unknown }
  const isTemplate = payload.kind === 'template'
  const shown = typeof payload.text === 'string' ? payload.text.trim() : ''
  let text: string
  if (isTemplate) {
    // Outside 24 hours the approved template goes out exactly as shown. An edit cannot be honoured, so it is refused, never dropped.
    if (typeof payload.template !== 'string' || !payload.template) throw new DecideError('This draft has no template, so it cannot be sent.', 400)
    if (typeof editedText === 'string' && editedText.trim() !== shown) {
      throw new DecideError('This message is an approved template, so its wording cannot be edited. Approve it as it is, or reject it.', 400)
    }
    text = shown
  } else {
    text = typeof editedText === 'string' ? editedText.trim() : shown
  }
  if (!text) throw new DecideError('The message is empty.', 400)
  // Step 7d-1: offered times about to pass are not sent as they are; an edited message is the person's own.
  if (!isTemplate && text === shown && slotTooSoon(action.payload, SLOT_MARGIN_MINUTES)) throw new DecideError(SLOTS_PASSED_TEXT, 409)
  if (text.length > MAX_APPROVED_TEXT) throw new DecideError(`The message is too long (limit ${MAX_APPROVED_TEXT} characters).`, 400)
  const offerId = (action.payload as { win_back_offer_id?: unknown } | null)?.win_back_offer_id
  // Claim before sending: the second click finds nothing to claim.
  const claim = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: 'draft' },
    data: { status: 'approved', decided_by: who.userId, decided_at: new Date() },
  })
  if (claim.count === 0) {
    // A win-back cleared because its offer ended says so, not that somebody decided.
    if (typeof offerId === 'string') {
      const now = await prisma.leadAgentAction.findFirst({ where: { id: action.id, account_id: accountId }, select: { status: true, reason: true } })
      if (now?.status === 'skipped' && now.reason === OFFER_ENDED_REASON) throw new DecideError(OFFER_ENDED_TEXT, 409)
    }
    throw new DecideError('Somebody already decided on this draft.', 409)
  }

  /** Step 7a: has this win-back's offer ended (its date, the owner, or gone)? */
  const offerEnded = async (): Promise<boolean> => {
    if (typeof offerId !== 'string') return false
    const offer = await prisma.leadAgentOffer.findFirst({ where: { id: offerId, account_id: accountId }, select: { status: true, ends_at: true } })
    return !offer || offer.status !== 'active' || offer.ends_at.getTime() <= Date.now()
  }
  const skipEnded = () =>
    prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'skipped', reason: OFFER_ENDED_REASON, decided_by: null, decided_at: null } })
  // Nothing went out: a draft again, to approve later. A win-back whose offer ended meanwhile is closed instead,
  // so it never sits in the card after its offer.
  const revert = async (why: string) => {
    if (await offerEnded().catch(() => false)) return skipEnded()
    return prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'draft', decided_by: null, decided_at: null, reason: why.slice(0, 600) } })
  }

  let deps: Awaited<ReturnType<typeof context>>['deps']
  let kind: 'text' | 'template'
  try {
    // Step 7a: checked after the claim (an offer ended a moment ago cannot slip one out) and inside the try,
    // so a failed read reverts the draft instead of leaving it approved.
    if (await offerEnded()) {
      await skipEnded()
      throw new DecideError(OFFER_ENDED_TEXT, 409)
    }
    // The chat the draft was written for — never "whatever chat is newest now". Drafts from before channels were
    // recorded are WhatsApp drafts.
    const c = await context(accountId, lead, who.userId, {
      conversationId: typeof payload.conversation_id === 'string' ? payload.conversation_id : null,
      channel: normalizeChannel(typeof payload.channel === 'string' ? payload.channel : null),
    })
    deps = c.deps
    if (c.chat.conversationId === null) {
      throw new DecideError('The chat this message was written for is no longer there, so it cannot be sent. Reject it, and the agent can write a new draft.', 409)
    }
    const facts = await deps.sendFacts('text')
    const channel = normalizeChannel(facts.channel)
    // STOP means stop — inside the 24-hour window too.
    if (facts.optInStatus === 'opted_out') throw new DecideError('This person asked to stop messages, so nothing can be sent.', 409)
    if (facts.doNotDisturb) throw new DecideError('This person is marked do-not-disturb, so nothing can be sent.', 409)
    // Step 7d-1: a booking reply answers a waiting customer. Once somebody has answered, the unchanged reply is not sent too.
    if ((action.payload as { booking_reply?: unknown } | null)?.booking_reply === true && text === shown && facts.lastSender !== 'customer') {
      throw new DecideError('Someone has already replied to the customer since this was written. Reject it, or edit it and send it if it is still needed.', 409)
    }
    if (isTemplate && channel !== 'whatsapp') {
      throw new DecideError(`Templates exist only on WhatsApp, and this chat is on ${channelLabel(channel)}. Reject this draft.`, 409)
    }
    // Telegram, website and email: the agent never starts a conversation, and neither does an Approve of its draft.
    if (needsCustomerStart(channel) && facts.customerStarted !== true) {
      throw new DecideError(`The customer has not written on ${channelLabel(channel)}, so this message cannot be sent. Reject it.`, 409)
    }
    if (channel === 'email' && facts.hasEmail === false) throw new DecideError(NO_EMAIL_REASON, 409)
    if (isTemplate) {
      kind = 'template'
      const params = Array.isArray(payload.params) ? payload.params.filter((p): p is string => typeof p === 'string') : []
      await deps.send('template', text, {
        name: payload.template as string,
        params,
        language: typeof payload.template_language === 'string' ? payload.template_language : null,
      })
    } else {
      kind = 'text'
      // The window closed since the draft was written: a text can no longer go out, and the text is never swapped for a template.
      if (!facts.windowOpen) {
        // Instagram and Messenger have no template to fall back on: Meta allows nothing until the customer writes again.
        if (channel === 'instagram' || channel === 'facebook') {
          throw new DecideError(`More than 24 hours since the customer wrote on ${channelLabel(channel)} — Meta allows no message now. Reply when they write again.`, 409)
        }
        throw new DecideError('The customer last wrote over 24 hours ago, so this text can no longer be sent. Reject it, and the agent can write a new draft with the approved template.', 409)
      }
      await deps.send('text', text)
    }
  } catch (err) {
    // Nothing went out: it is a draft again and can be approved later.
    await revert(err instanceof Error ? err.message : 'send failed').catch(() => {})
    if (err instanceof DecideError) throw err
    console.error('[lead-agent] approve failed:', err instanceof Error ? err.message : err)
    throw new DecideError('The message could not be sent. It is still a draft; try again in a minute.', 502)
  }

  // It went out. From here a hiccup must never make it a draft again, or a
  // second Approve would send the customer the same message twice.
  try {
    await prisma.leadAgentAction.updateMany({
      where: { id: action.id, account_id: accountId },
      data: { status: 'sent', payload: { ...(payload as object), text, kind, by_human: true, edited: !isTemplate && text !== payload.text } },
    })
    await deps.timeline('Follow-up approved and sent', `Approved by a team member. Why: ${action.reason}`)
  } catch (err) {
    console.error('[lead-agent] sent, but the record could not be updated:', err instanceof Error ? err.message : err)
  }
  return { sent: true }
}

/**
 * Step 7d-2: staff send the payment link the agent suggested. The amount shown may be changed (checked here, never
 * trusted from the page); it goes only to the chat the card was made for, which must be this lead's customer's
 * WhatsApp chat. Claimed first, so a double click sends one link; a draft again if nothing went out.
 */
export async function approvePayment(
  accountId: string, actionId: string, who: Who, editedAmount?: number | null,
): Promise<{ sent: true; referenceId: string; paymentId: string; gateway: string; amount: number; edited: boolean }> {
  const { action, lead } = await loadForAction(accountId, actionId, who)
  if (action.action !== 'payment_link') throw new DecideError('That is not a payment link.', 400)
  const payload = (action.payload ?? {}) as { amount?: unknown; description?: unknown; channel?: unknown; conversation_id?: unknown }
  const amount = editedAmount === undefined || editedAmount === null ? payload.amount : editedAmount
  if (!validPaymentAmount(amount)) {
    throw new DecideError(`Enter an amount above zero, with at most two decimals (up to ₹${MAX_PAYMENT_AMOUNT.toLocaleString('en-IN')}).`, 400)
  }
  const edited = amount !== payload.amount
  const description = typeof payload.description === 'string' && payload.description.trim() ? payload.description.trim().slice(0, 80) : 'Payment'
  const conversationId = typeof payload.conversation_id === 'string' ? payload.conversation_id : null
  if (normalizeChannel(typeof payload.channel === 'string' ? payload.channel : null) !== 'whatsapp' || !conversationId) {
    throw new DecideError('A payment link can be sent only in a WhatsApp chat. Reject this one.', 409)
  }
  const contactId = lead.contact_id
  if (!contactId) throw new DecideError('This lead has no contact, so a payment link cannot be sent. Reject it.', 409)

  const claim = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: 'draft' },
    data: { status: 'approved', decided_by: who.userId, decided_at: new Date() },
  })
  if (claim.count === 0) throw new DecideError('Somebody already decided on this payment link.', 409)
  // Nothing went out: a card again, with its own reason (the error is shown to the person who pressed Send).
  const revert = () =>
    prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'draft', decided_by: null, decided_at: null } })

  let sent: { referenceId: string; paymentId: string; gateway: string }
  let deps: Awaited<ReturnType<typeof context>>['deps']
  try {
    // The chat must still be this lead's customer's, in this account.
    const conversation = await prisma.conversation.findFirst({
      // An agent sends payment requests only in a chat assigned to them, the same rule as the Inbox.
      where: { id: conversationId, account_id: accountId, contact_id: contactId, ...(canViewAllLeads(who.role) ? {} : { assigned_agent_id: who.userId }) },
      select: { id: true, contact: { select: { id: true, phone: true, name: true } } },
    })
    if (!conversation?.contact) throw new DecideError('The chat this payment link was made for is no longer there. Reject it.', 409)
    const c = await context(accountId, lead, who.userId, { conversationId, channel: 'whatsapp' })
    deps = c.deps
    if (c.chat.conversationId !== conversationId) throw new DecideError('The chat this payment link was made for is no longer there. Reject it.', 409)
    const facts = await deps.sendFacts('text')
    if (facts.optInStatus === 'opted_out') throw new DecideError('This person asked to stop messages, so nothing can be sent.', 409)
    if (facts.doNotDisturb) throw new DecideError('This person is marked do-not-disturb, so nothing can be sent.', 409)
    if (!facts.windowOpen) throw new DecideError('The customer last wrote over 24 hours ago, so a payment link can no longer be sent. Send it when they write again.', 409)
    // Somebody already sent a payment request in this chat since the card was made: not a second one.
    const earlier = await prisma.whatsAppPayment.findFirst({
      where: { account_id: accountId, conversation_id: conversationId, created_at: { gt: action.created_at }, status: { not: 'failed' } },
      select: { id: true },
    })
    if (earlier) throw new DecideError('A payment request was already sent in this chat after this card was made. Reject this one.', 409)
    const r = await sendPaymentRequest({ accountId, userId: who.userId, conversationId, contact: conversation.contact, amount, description })
    if (!r.ok) throw new DecideError(r.error, r.status)
    sent = r
  } catch (err) {
    await revert().catch(() => {})
    if (err instanceof DecideError) throw err
    console.error('[lead-agent] payment link failed:', err instanceof Error ? err.message : err)
    throw new DecideError('The payment link could not be sent. It is still waiting; try again in a minute.', 502)
  }

  // It went out: never a draft again from here, or a second Approve would send a second link.
  try {
    await prisma.leadAgentAction.updateMany({
      where: { id: action.id, account_id: accountId },
      data: { status: 'sent', payload: { ...(payload as object), amount, edited_amount: edited, reference_id: sent.referenceId, payment_id: sent.paymentId, gateway: sent.gateway, by_human: true } },
    })
    // Step 7d-3: paid in the moment before this card was marked sent: the payment's own report found no card, so it is checked here (once per payment either way).
    const now = await prisma.whatsAppPayment.findFirst({ where: { id: sent.paymentId, account_id: accountId }, select: { status: true } })
    if (now?.status === 'completed') void import('./paid').then((m) => m.onPaymentCompleted(sent.paymentId)).catch(() => {})
    await deps.timeline(`Payment link sent: ₹${amount.toFixed(2)}`, `For ${description}. Approved by a team member${edited ? ', who changed the amount' : ''}.`)
  } catch (err) {
    console.error('[lead-agent] payment link sent, but the record could not be updated:', err instanceof Error ? err.message : err)
  }
  return { sent: true, ...sent, amount, edited }
}

/** Suggest's rehearsal rows (step 4): a record for the Practice report, never a to-do. */
const PRACTICE_REFUSED = 'This is a practice record of what the AI would have done. It cannot be applied or rejected.'
const isPractice = (action: string) => action.startsWith('practice_')

export async function rejectAction(accountId: string, actionId: string, who: Who): Promise<void> {
  const { action } = await loadForAction(accountId, actionId, who)
  if (isPractice(action.action)) throw new DecideError(PRACTICE_REFUSED, 400)
  const r = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: { in: ['draft', 'suggested'] } },
    data: { status: 'rejected', decided_by: who.userId, decided_at: new Date() },
  })
  if (r.count === 0) throw new DecideError('Somebody already decided on this.', 409)
}

/** Apply a suggestion (Suggest mode): rating, or the next-best-action step. */
export async function applySuggestion(accountId: string, actionId: string, who: Who): Promise<{ done: string }> {
  const { action, lead } = await loadForAction(accountId, actionId, who)
  if (isPractice(action.action)) throw new DecideError(PRACTICE_REFUSED, 400)
  if (action.status !== 'suggested') throw new DecideError('That suggestion was already handled.', 409)
  const payload = (action.payload ?? {}) as { score?: unknown; step?: unknown; topic?: unknown }

  const claim = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: 'suggested' },
    data: { status: 'approved', decided_by: who.userId, decided_at: new Date() },
  })
  if (claim.count === 0) throw new DecideError('Somebody already handled this.', 409)

  try {
    const { deps } = await context(accountId, lead)
    let done: string
    if (action.action === 'qualify') {
      const score = payload.score
      if (score !== 'hot' && score !== 'warm' && score !== 'cold') throw new DecideError('That rating is not valid.', 400)
      await deps.setScore(score)
      await deps.timeline(`Rated ${score} (agent suggestion applied)`, `Why: ${action.reason}`)
      done = `Rated ${score}.`
    } else if (action.action === 'mark_won') {
      // Step 7d-3: the lead is won through the lead page's own route (the close dialog's path); this only closes the
      // suggestion, and only once the lead really is won. The agent never marks a lead won.
      // 412, not 409: the card wins the lead only for this answer, never for 'already handled' or 'agent off'.
      if (!lead.converted_at) throw new DecideError('The lead is not marked won yet. Mark it won first, then try again.', 412)
      done = 'Marked won.'
    } else if (action.action === 'next_action' && payload.step === 'assign') {
      const who2 = await deps.assign()
      if (!who2) throw new DecideError('Nobody is available to take it right now.', 409)
      if (!who2.userId) throw new DecideError('The agent is set to leave new leads in the pool (Settings → AI Agents → Lead AI), so nobody was assigned.', 409)
      await deps.timeline('Assigned (agent suggestion applied)', `Why: ${who2.reason}`)
      done = `Assigned to ${who2.name}.`
    } else if (action.action === 'next_action' && payload.step === 'follow_up') {
      const made = await deps.createFollowUp({ title: 'Follow up (suggested by the agent)', note: `Why: ${action.reason}` })
      if (!made) throw new DecideError('Could not set a follow-up.', 409)
      await deps.timeline('Follow-up set (agent suggestion applied)', `Due ${made.dueText}. Why: ${action.reason}`)
      done = `Follow-up set for ${made.dueText}.`
    } else if (action.action === 'next_action' && payload.step === 'nudge') {
      await deps.nudge({ topic: typeof payload.topic === 'string' ? payload.topic : 'cold', text: action.reason })
      done = 'The owner was nudged.'
    } else {
      throw new DecideError('This one has to be done by hand.', 400)
    }
    await prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId }, data: { status: 'done' } })
    return { done }
  } catch (err) {
    await prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'suggested', decided_by: null, decided_at: null } }).catch(() => {})
    throw err
  }
}
