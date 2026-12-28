/**
 * Working one lead, the same way in every mode — and the only place that
 * decides which mode may do what.
 *
 * All side effects arrive through `deps`, so the tests can prove, with
 * spies, that Suggest writes nothing but its own log, that Assist never
 * messages a customer, and that Autopilot sends only past checkAutoSend.
 *
 * Every action first claims its row in the log (unique per lead, action and
 * business day). A restart, a second server or a double sweep therefore
 * finds the claim taken and does nothing.
 */
import { capabilitiesOf, type AgentMode } from './modes'
import { EARLY_MINUTES } from './reply-hour'
import { checkAutoSend, NO_EMAIL_REASON, type SendFacts } from './limits'
import { nextBestAction, planSteps, type LeadFacts, type PlanStep } from './plan'
import { NO_TEMPLATE_REASON, needsCustomerStart, type AgentChannel } from './channels'
import type { Assessment, Score } from './assess'
import { BOOKING_CHECK_ACTION, BOOKING_REPLY_WHY, MAX_SLOTS, withSlots, type OfferedSlot } from './booking'
import type { AmountFound } from './payment-amount'

/** Step 7d-2: why a payment-link card was made. */
export const PAYMENT_CARD_WHY = 'The customer asked to pay and is waiting for a reply. The amount was found in your own price list; check it before sending.'

export type LogStatus = 'suggested' | 'done' | 'draft' | 'approved' | 'rejected' | 'sent' | 'skipped'

/** A message to the team that the agent wants to raise. The real sender (deps.ts) adds the lead, chat, first name and channel. */
export interface AgentAlertRequest {
  kind: 'stuck' | 'needs_advice' | 'error'
  title: string
  why: string
  /** One or two concrete things the team can do. */
  actions: string[]
  /** The customer has been waiting since they last wrote. */
  sinceCustomer?: boolean
  /** About the whole workspace, not one lead (the AI budget): no lead in the alert, once per day. */
  workspaceWide?: boolean
  /** With workspaceWide: tells reasons apart, so each reason goes once a day per workspace. */
  dedupeKey?: string
}

export interface RunDeps {
  /** The channel of the chat messages go out on (absent = WhatsApp). Recorded in the draft and send payloads. */
  channel?: string
  /** The chat messages go out on. Recorded in the draft so a staff Approve sends on that same chat. */
  conversationId?: string | null
  /** Tells the team on Telegram / WhatsApp (when the business switched it on). Never throws; a failure must not stop the run. */
  alert?(a: AgentAlertRequest): Promise<void>
  /** Claims a log row; null when this lead+action+day already has one. */
  claim(a: { action: string; status: LogStatus; reason: string; payload?: Record<string, unknown>; dedupe?: string }): Promise<string | null>
  finish(id: string, status: LogStatus, reason?: string, payload?: Record<string, unknown>): Promise<void>
  /** One AI call (cached by the caller for the run). 'budget' = spend limit reached. */
  assess(wantDraft: boolean, booking?: boolean, payment?: boolean): Promise<Assessment | 'budget' | null>
  // internal writes — never called in suggest mode
  /** null = could not assign. userId null = the workspace's setting is to leave new leads in the pool; `reason` says so. */
  assign(): Promise<{ userId: string; name: string; reason: string } | { userId: null; reason: string } | null>
  setScore(score: Score): Promise<void>
  createFollowUp(a: { title: string; note: string }): Promise<{ dueText: string } | null>
  nudge(a: { topic: string; text: string }): Promise<void>
  timeline(title: string, why: string): Promise<void>
  // customer messages — draftsMessages for staging, send only in autopilot
  sendFacts(kind: 'text' | 'template'): Promise<Omit<SendFacts, 'mode'>>
  /** `tpl` is given for a template: exactly the template the draft showed. */
  send(kind: 'text' | 'template', text: string, tpl?: TemplateSend): Promise<void>
  /** The team's working hours are open now (no hours set = open). Staff pushes, drafts and sends wait for it. */
  outwardOpen(): Promise<boolean>
  /** The follow-up template with the first name filled in — what a customer outside 24 hours would get. */
  followUpTemplate(): Promise<TemplateChoice>
  /** Today's draft that Autopilot held only because the team was off, or for the customer's usual hour, if any. */
  heldDraft(): Promise<{ id: string; payload: Record<string, unknown> } | null>
  /** Step 6e: Autopilot waits for the hour this customer usually writes, later today. null = send now. */
  customerHourHold?(kind: 'text' | 'template'): Promise<{ until: Date; text: string } | null>
  /** Marks a draft as held only while it is still a draft (a person may have approved it meanwhile). */
  holdDraft?(id: string, reason: string, payload: Record<string, unknown>): Promise<boolean>
  /** draft -> approved, conditional. false = somebody else (staff Approve) already took it. */
  claimDraft(id: string): Promise<boolean>
  /** Step 7d-1: the business books through Google Calendar. */
  bookingOn?(): Promise<boolean>
  /** Step 7d-1: tells the customer's newest message apart (null = no customer message). */
  lastCustomerKey?(): string | null
  /** Step 7d-1: older booking replies of this lead still waiting for approval are closed (a newer one replaces them). */
  closeOldBookingReplies?(): Promise<void>
  /** Step 7d-1: up to three free times from that calendar, already labelled ([] = nothing free). */
  bookingSlots?(): Promise<OfferedSlot[]>
  /** Step 7d-2: this chat is on WhatsApp and its number has a payment gateway connected. */
  paymentOn?(): Promise<boolean>
  /** Step 7d-2: the amount for what the customer wants to pay for, from the catalog or customer-safe knowledge; null = not certain. */
  paymentAmount?(item: string): Promise<AmountFound | null>
  /** Step 7d-2: older payment cards of this lead still waiting for approval are closed (a newer one replaces them). */
  closeOldPaymentCards?(): Promise<void>
  /** Step 7d-2: a payment card was already made for this customer message (on any day). */
  paymentCardMade?(customerKey: string): Promise<boolean>
  /**
   * A customer is waiting for a person (the 'waiting' nudge just went out). Lets "ask the owner when stuck" ask what to do
   * when the customer's question is one the knowledge base cannot answer. true = it asked, so the plain "customer is waiting"
   * alert is not sent as well. Never throws into the run.
   */
  onWaiting?(): Promise<boolean | void>
}

export interface TemplateSend { name: string; params: string[]; language?: string | null }
export type TemplateFailure = 'outside_window' | 'template_whatsapp_only' | 'no_template'
export type TemplateChoice =
  | { ok: true; name: string; language: string | null; params: string[]; text: string }
  | { ok: false; reason: string; code?: TemplateFailure }

/** The sends the agent skipped because of a channel's rules: a person may want to step in. */
const ADVICE: Record<string, { title: string; actions: string[] }> = {
  outside_window: {
    title: 'Cannot message this customer now',
    actions: ['Reach them another way, for example a phone call.', 'Reply as soon as they write again.'],
  },
  template_whatsapp_only: {
    // A different title from outside_window: a workspace-wide alert is told apart by its title in the daily log.
    title: 'Cannot message this customer on this channel',
    actions: ['Message the customer yourself on that channel.'],
  },
  no_template: {
    title: 'No follow-up template to send',
    actions: ['Choose a follow-up template in Settings → AI Agents → Lead AI.', 'Or message the customer yourself.'],
  },
}

export interface RunResult {
  /** Actions logged in this run, by action name and final status. */
  logged: Array<{ action: string; status: LogStatus }>
  /** Suggest only: what Assist / Autopilot would have done, recorded and not done (practice_* rows). */
  practiced: Array<{ action: string; status: LogStatus }>
  /** Step 6e: a draft waits for the customer's hour; the sweep looks at this lead again by then. */
  recheckAt?: Date
}

export async function runLead(mode: AgentMode, facts: LeadFacts, d: RunDeps): Promise<RunResult> {
  const out: RunResult = { logged: [], practiced: [] }
  const caps = capabilitiesOf(mode)
  if (!caps.recommends) return out

  const steps = planSteps(facts)
  if (steps.length === 0) return out

  const log = (action: string, status: LogStatus) => out.logged.push({ action, status })
  const channel = d.channel ?? 'whatsapp'
  // The chat is recorded in drafts, so a staff Approve sends on the chat the draft was written for.
  const chatRef: Record<string, unknown> = d.conversationId ? { channel, conversation_id: d.conversationId } : { channel }
  /** Alerts are a courtesy: whatever goes wrong with one, the run goes on. */
  const tell = async (a: AgentAlertRequest) => {
    if (!d.alert) return
    try {
      await d.alert(a)
    } catch (err) {
      console.error('[lead-agent] alert failed:', err instanceof Error ? err.message : err)
    }
  }
  const adviceFor = async (code: string, why: string) => {
    const a = ADVICE[code]
    // The same cause hits every lead of the workspace, so it is ONE alert per reason per day, not one per lead.
    if (a) await tell({ kind: 'needs_advice', workspaceWide: true, dedupeKey: code, title: a.title, why, actions: a.actions })
  }

  // Shared by every mode: each is read at most once per run.
  let assessment: Assessment | 'budget' | null | undefined
  let base: Omit<SendFacts, 'mode'> | undefined
  const getBase = async () => (base ??= await d.sendFacts('text'))
  let outward: boolean | undefined
  const isOutwardOpen = async () => (outward ??= await d.outwardOpen())
  const hasDraftStep = steps.some((s) => s.kind === 'draft_message')
  // The model writes a text only when a text can actually be sent: inside the
  // 24-hour window and while the team is working. Otherwise the draft is the
  // approved template and no AI call is spent on one.
  const getAssessment = async () => {
    if (assessment === undefined) {
      // No message can be written (no email address, chat not started, customer said no): none is asked of the model.
      const wantDraft = (hasDraftStep || bookingAsk || paymentAsk) && (await isOutwardOpen()) && (await getBase()).windowOpen && !draftStop(await getBase())
      // Step 7d-1 / 7d-2: the booking and payment instructions are for the waiting customer's reply only, never the 24-hour follow-up.
      assessment = paymentAsk ? await d.assess(wantDraft, bookingAsk, true) : bookingAsk ? await d.assess(wantDraft, true) : await d.assess(wantDraft)
      // Suggest alerts nobody: the budget note is for the modes that would have acted.
      if (assessment === 'budget' && caps.writesInternally) {
        await tell({
          kind: 'needs_advice', workspaceWide: true,
          title: 'The AI budget is used up',
          why: 'The monthly AI budget is used up, so the Lead AI agent cannot rate leads or write messages.',
          actions: ['Raise the AI budget in Settings → AI.', 'Or wait for next month: assigning and follow-ups still work.'],
        })
      }
    }
    return assessment
  }

  // Step 7d-1: a customer waiting for a person, inside the window, in working hours, at a business that
  // books through its calendar, is read once per customer message for "wants to book" (the marker is
  // claimed first, so a sweep every few minutes does not ask the AI again). Assist / Autopilot only.
  // Step 7d-2: the same single read also asks "wants to pay", when this chat's number takes payments.
  let bookingAsk = false
  let paymentAsk = false
  const customerKey = d.lastCustomerKey?.() ?? ''
  if (caps.writesInternally && (d.bookingOn || d.paymentOn) && steps.some((s) => s.kind === 'nudge' && s.topic === 'waiting')) {
    try {
      const b = await getBase()
      // A customer who asked to stop messages: a reply could not be approved anyway (decide.ts).
      if ((await isOutwardOpen()) && b.windowOpen && b.optInStatus !== 'opted_out' && !draftStop(b)) {
        const booking = d.bookingOn ? await d.bookingOn() : false
        const payment = d.paymentOn ? await d.paymentOn().catch(() => false) : false
        if ((booking || payment) && (await d.claim({ action: BOOKING_CHECK_ACTION, status: 'done', reason: BOOKING_REPLY_WHY, dedupe: customerKey })) !== null) {
          bookingAsk = booking
          paymentAsk = payment
        }
      }
    } catch (err) {
      console.error('[lead-agent] booking check failed:', err instanceof Error ? err.message : err)
    }
  }

  // ── Suggest: one card, plus the rating if it can be worked out. No writes. ──
  // It is also the rehearsal (step 4): what Assist / Autopilot would have done is
  // recorded as practice_* rows, and nothing of it is done.
  if (!caps.writesInternally) {
    const top = nextBestAction(steps)
    if (top) {
      const id = await d.claim({ action: 'next_action', status: 'suggested', reason: top.why, payload: { step: top.kind, topic: top.topic ?? null, others: steps.map((s) => s.kind) } })
      if (id) log('next_action', 'suggested')
    }
    await rehearse()
    return out
  }

  // ── Assist / Autopilot ──
  for (const step of steps) {
    await doStep(step)
  }
  if (bookingAsk) await bookingReply()
  if (paymentAsk) await paymentCard()
  return out

  /** Step 7d-2: a payment link for staff to check and send. Never sent by the agent; the amount is never the model's. */
  async function paymentCard(): Promise<void> {
    const a = await getAssessment()
    if (!a || a === 'budget' || a.wants !== 'payment' || !a.item) return
    let found: AmountFound | null = null
    try {
      found = (await d.paymentAmount?.(a.item)) ?? null
    } catch (err) {
      console.error('[lead-agent] could not look up the amount:', err instanceof Error ? err.message : err)
    }
    // Not certain of the amount: no card at all.
    if (!found) return
    // The same customer message read again after midnight: the card made (or rejected) for it stands.
    if (customerKey && (await d.paymentCardMade?.(customerKey))) return
    await d.closeOldPaymentCards?.()
    const id = await d.claim({ action: 'payment_link', status: 'draft', reason: PAYMENT_CARD_WHY, payload: chatRef, dedupe: `payment:${customerKey}` })
    if (!id) return
    await d.finish(id, 'draft', PAYMENT_CARD_WHY, {
      // A catalog product's own name; otherwise the item, every word of which was found on the price line.
      amount: found.amount, currency: 'INR', description: (found.source === 'catalog' ? found.label : a.item).slice(0, 80),
      source: { type: found.source, label: found.label, ...(found.line ? { line: found.line } : {}) }, language: a.language, ...chatRef,
    })
    log('payment_link', 'draft')
  }

  /** Step 7d-1: the reply with free times. Never sent by the agent; staff approve it. */
  async function bookingReply(): Promise<void> {
    const a = await getAssessment()
    if (!a || a === 'budget' || a.wants !== 'booking' || !a.draft) return
    let slots: OfferedSlot[] = []
    try {
      slots = ((await d.bookingSlots?.()) ?? []).slice(0, MAX_SLOTS)
    } catch (err) {
      console.error('[lead-agent] could not read free times:', err instanceof Error ? err.message : err)
    }
    // Never a booking message without times.
    if (slots.length === 0) return
    // One list of times at a time: an older reply still waiting is closed first.
    await d.closeOldBookingReplies?.()
    // Its own key: a follow-up drafted earlier today does not block it.
    const id = await d.claim({ action: 'draft_message', status: 'draft', reason: BOOKING_REPLY_WHY, payload: chatRef, dedupe: `booking:${customerKey}` })
    if (!id) return
    await d.finish(id, 'draft', BOOKING_REPLY_WHY, {
      text: withSlots(a.draft, slots), kind: 'text', language: a.language, booking_reply: true, booking_slots: slots, ...chatRef,
    })
    log('draft_message', 'draft')
  }

  async function doStep(step: PlanStep): Promise<void> {
    switch (step.kind) {
      case 'assign': {
        const id = await d.claim({ action: 'assign', status: 'done', reason: step.why })
        if (!id) return
        const who = await d.assign()
        if (!who) return skip(id, 'assign', 'Nobody is available to take it right now, so it stays in the pool.')
        if (!who.userId) return skip(id, 'assign', who.reason)
        await d.finish(id, 'done', who.reason, { user_id: who.userId })
        await d.timeline('Agent assigned this lead', `Why: ${who.reason}`)
        { log('assign', 'done'); return }
      }
      case 'qualify': {
        const id = await d.claim({ action: 'qualify', status: 'done', reason: step.why })
        if (!id) return
        const a = await getAssessment()
        if (a === 'budget') return skip(id, 'qualify', 'The monthly AI budget is used up.')
        if (!a) return skip(id, 'qualify', 'Could not read the conversation well enough.')
        if (a.score !== facts.score) await d.setScore(a.score)
        await d.finish(id, 'done', a.reason, { score: a.score, language: a.language })
        await d.timeline(`Agent rated this lead ${a.score}`, `Why: ${a.reason}`)
        { log('qualify', 'done'); return }
      }
      case 'follow_up': {
        const id = await d.claim({ action: 'follow_up', status: 'done', reason: step.why })
        if (!id) return
        const made = await d.createFollowUp({ title: 'Follow up (suggested by the agent)', note: `Why: ${step.why}` })
        if (!made) return skip(id, 'follow_up', 'Could not set a follow-up.')
        await d.finish(id, 'done', step.why, { due: made.dueText })
        await d.timeline('Agent set a follow-up', `Due ${made.dueText}. Why: ${step.why}`)
        { log('follow_up', 'done'); return }
      }
      case 'nudge': {
        // A push to staff waits for working hours; nothing is claimed, so it runs when they open.
        if (!(await isOutwardOpen())) return
        const id = await d.claim({ action: 'nudge', status: 'done', reason: step.why, payload: { topic: step.topic ?? null } })
        if (!id) return
        await d.nudge({ topic: step.topic ?? 'cold', text: step.why })
        await d.timeline('Agent nudged the owner', `Why: ${step.why}`)
        log('nudge', 'done')
        // A customer waiting for a person, or a lead past the overdue limit: tell the team on Telegram / WhatsApp too.
        if (step.topic === 'waiting') {
          let asked = false
          if (d.onWaiting) {
            try {
              asked = (await d.onWaiting()) === true
            } catch (err) {
              console.error('[lead-agent] could not ask about the waiting customer:', err instanceof Error ? err.message : err)
            }
          }
          if (!asked) {
            await tell({
              kind: 'stuck', sinceCustomer: true, title: 'A customer is waiting for a reply', why: step.why,
              actions: ['Open the chat and reply to the customer.', 'If it is not yours, hand the lead to a colleague.'],
            })
          }
        } else if (step.topic === 'sla') {
          await tell({
            kind: 'stuck', title: 'A lead is overdue', why: step.why,
            actions: ['Open the lead and contact the customer.', 'If the lead is dead, mark it lost.'],
          })
        }
        return
      }
      case 'draft_message': {
        if (!(await isOutwardOpen())) return
        const id = await d.claim({ action: 'draft_message', status: 'draft', reason: step.why, payload: chatRef })
        if (!id) {
          // Already drafted today. Autopilot may still send a draft held only for the team's hours or the customer's hour.
          if (!caps.sendsMessages) return
          const held = await d.heldDraft()
          if (held) await deliver(held.id, step.why, held.payload)
          return
        }
        const made = await composeDraft()
        if ('skip' in made) {
          await skip(id, 'draft_message', made.skip)
          if (made.advice) await adviceFor(made.advice, made.skip)
          return
        }
        const payload = made.payload
        await d.finish(id, 'draft', step.why, payload)
        log('draft_message', 'draft')
        if (!caps.sendsMessages) return
        await deliver(id, step.why, payload)
        return
      }
      default:
        return
    }
  }

  /** Why no message can be written for this lead at all (null = one can). Checked before any AI is asked for a draft. */
  function draftStop(b: Omit<SendFacts, 'mode'>): string | null {
    // Email needs an address. Nothing to write, nothing to throw: skip with the reason.
    if (channel === 'email' && b.hasEmail === false) return NO_EMAIL_REASON
    // Telegram, website and email: nothing may be sent before the customer wrote, so no draft either.
    if (needsCustomerStart(channel as AgentChannel) && b.customerStarted !== true) {
      return 'The customer has not written on this chat yet, so there is nothing to reply to. (customer_not_started)'
    }
    // S8: nothing is written for a customer who said no, or a number WhatsApp has stopped — not even a draft.
    const stop = checkAutoSend({ ...b, mode: 'autopilot', kind: b.windowOpen ? 'text' : 'template' })
    if (!stop.allow && (stop.code === 'not_interested' || stop.code === 'meta_opted_out' || stop.code === 'meta_unreachable')) {
      return `${stop.reason} (${stop.code})`
    }
    return null
  }

  /**
   * The message this lead would get now, under every rule the real draft follows.
   * One place, so the rehearsal (Suggest) can never drift from what Assist drafts.
   */
  /** aiAllowed false (the rehearsal with no rating due): a text is recorded as not written instead of spending an AI call on it. */
  async function composeDraft(aiAllowed = true): Promise<{ payload: Record<string, unknown> } | { skip: string; advice?: string }> {
    const b = await getBase()
    const stopped = draftStop(b)
    if (stopped) return { skip: stopped }
    if (b.windowOpen) {
      if (!aiAllowed) return { payload: { kind: 'text', not_written: true, ...chatRef } }
      const a = await getAssessment()
      if (a === 'budget') return { skip: 'The monthly AI budget is used up.' }
      if (!a || !a.draft) return { skip: 'No safe message could be written for this lead.' }
      return { payload: { text: a.draft, kind: 'text', language: a.language, ...(a.styleWon ? { style_won: a.styleWon } : {}), ...chatRef } }
    }
    // Outside 24 hours only an approved template can go out, so that is the draft.
    const tpl = await d.followUpTemplate()
    if (!tpl.ok) return { skip: tpl.reason, advice: tpl.code ?? (tpl.reason === NO_TEMPLATE_REASON ? 'no_template' : undefined) }
    return { payload: { kind: 'template', template: tpl.name, template_language: tpl.language, params: tpl.params, text: tpl.text, ...chatRef } }
  }

  /**
   * Suggest (step 4, the rehearsal): the rating as before, then what Assist /
   * Autopilot would have done, each claimed once a day as a practice_* row.
   * Nothing is done: no assign (the router's turn is not taken), no score, no
   * follow-up, no nudge, no alert, no send.
   */
  async function rehearse(): Promise<void> {
    if (steps.some((s) => s.kind === 'qualify')) {
      const a = await getAssessment()
      if (a && a !== 'budget') {
        const id = await d.claim({ action: 'qualify', status: 'suggested', reason: a.reason, payload: { score: a.score } })
        if (id) log('qualify', 'suggested')
      }
    }
    const practise = async (action: string, why: string, extra: Record<string, unknown> = {}) => {
      const id = await d.claim({ action, status: 'suggested', reason: why, payload: { practice: true, ...extra } })
      if (id) out.practiced.push({ action, status: 'suggested' })
      return id
    }
    for (const step of steps) {
      if (step.kind === 'assign') await practise('practice_assign', step.why)
      else if (step.kind === 'follow_up') await practise('practice_follow_up', step.why)
      // A push to staff and a customer message wait for working hours, as the real ones do.
      else if (step.kind === 'nudge' && (await isOutwardOpen())) await practise('practice_nudge', step.why, { topic: step.topic ?? 'cold' })
      else if (step.kind === 'draft_message' && (await isOutwardOpen())) {
        const id = await d.claim({ action: 'practice_draft', status: 'suggested', reason: step.why, payload: { practice: true, ...chatRef } })
        if (!id) continue
        // A failure here must not leave a blank practice row: it is closed with the reason.
        let made: Awaited<ReturnType<typeof composeDraft>>
        try {
          // The text rides on the rating's AI call; with no rating due it is not written (no extra AI cost).
          made = await composeDraft(steps.some((s) => s.kind === 'qualify'))
        } catch (err) {
          console.error('[lead-agent] practice message failed:', err instanceof Error ? err.message : err)
          made = { skip: 'The message could not be prepared.' }
        }
        if ('skip' in made) {
          await d.finish(id, 'skipped', made.skip, { practice: true, ...chatRef })
          out.practiced.push({ action: 'practice_draft', status: 'skipped' })
          continue
        }
        // Would Autopilot have sent it? The same check deliver() makes.
        const kind = made.payload.kind === 'template' ? 'template' : 'text'
        const verdict = checkAutoSend({ ...(await getBase()), mode: 'autopilot', kind })
        await d.finish(id, 'suggested', step.why, {
          practice: true, ...made.payload, would_send: verdict.allow, ...(verdict.allow ? {} : { held: verdict.code, held_reason: verdict.reason }),
        })
        out.practiced.push({ action: 'practice_draft', status: 'suggested' })
      }
    }
  }

  /** Autopilot: send a staged draft if every limit passes, claiming it first so a staff Approve cannot also send it. */
  async function deliver(draftId: string, why: string, payload: Record<string, unknown>): Promise<void> {
    // Step 7a: a win-back message always waits for a person, in every mode.
    if (typeof payload.win_back_offer_id === 'string') return
    // Step 7d-1: a booking reply always waits for a person, in every mode.
    if (payload.booking_reply === true) return
    const text = typeof payload.text === 'string' ? payload.text : ''
    const kind: 'text' | 'template' = payload.kind === 'template' ? 'template' : 'text'
    const tpl: TemplateSend | undefined = kind === 'template' && typeof payload.template === 'string'
      ? {
          name: payload.template,
          params: Array.isArray(payload.params) ? payload.params.filter((p): p is string => typeof p === 'string') : [],
          language: typeof payload.template_language === 'string' ? payload.template_language : null,
        }
      : undefined
    if (!text || (kind === 'template' && !tpl)) return
    // A draft belongs to the chat it was written on. Never send it on another one, and never rewrite its chat reference.
    const recorded = typeof payload.conversation_id === 'string' ? payload.conversation_id : null
    if (recorded) {
      const recordedChannel = typeof payload.channel === 'string' ? payload.channel : 'whatsapp'
      if (d.conversationId !== recorded || recordedChannel !== channel) {
        await d.finish(draftId, 'draft', 'This draft was written for another chat, so it was not sent. Your team can send it from the lead.', payload)
        return
      }
    }
    const verdict = checkAutoSend({ ...(await getBase()), mode, kind })
    if (!verdict.allow) {
      await d.finish(draftId, 'draft', verdict.reason, { ...payload, held: verdict.code })
      await adviceFor(verdict.code, verdict.reason)
      return
    }
    // Step 6e: their usual hour is still to come today: wait for it (the next rounds send it then).
    if (d.customerHourHold && d.holdDraft) {
      const hold = await d.customerHourHold(kind).catch(() => null)
      if (hold) {
        // Conditional: a draft a person approved meanwhile is theirs; nothing more happens here.
        if (await d.holdDraft(draftId, hold.text, { ...payload, held: 'customer_hour' })) {
          out.recheckAt = new Date(hold.until.getTime() - EARLY_MINUTES * 60_000)
        }
        return
      }
    }
    // Take the draft before anything leaves: a person clicking Approve at the same moment finds it taken.
    if (!(await d.claimDraft(draftId))) return
    // Claim the send in the log too, so it can only leave once.
    const sent = await d.claim({ action: 'send_message', status: 'sent', reason: why, payload: { text, kind, ...chatRef } })
    if (!sent) {
      await d.finish(draftId, 'draft')
      return
    }
    try {
      if (tpl) await d.send(kind, text, tpl)
      else await d.send(kind, text)
    } catch (err) {
      await d.finish(sent, 'skipped', 'The message could not be sent.', { error: err instanceof Error ? err.message.slice(0, 200) : 'failed' })
      await d.finish(draftId, 'draft', 'The message could not be sent, so it is kept for your team.', payload)
      await tell({
        kind: 'error', title: 'A follow-up could not be sent',
        why: 'The message to the customer could not be sent. It is kept as a draft for your team.',
        actions: ['Open the lead and send the message yourself.', 'If it keeps happening, tell your admin.'],
      })
      return
    }
    // The channel it really went out on (a draft held for hours may have been written on another chat).
    const sentPayload: Record<string, unknown> = recorded ? { ...payload } : { ...payload, ...chatRef }
    delete sentPayload.held
    await d.finish(draftId, 'sent', why, sentPayload)
    await d.timeline('Agent sent a follow-up', `Why: ${why}`)
    log('send_message', 'sent')
  }

  async function skip(id: string, action: string, why: string): Promise<void> {
    await d.finish(id, 'skipped', why)
    log(action, 'skipped')
  }
}
