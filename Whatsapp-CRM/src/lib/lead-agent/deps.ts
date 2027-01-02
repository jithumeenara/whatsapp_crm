/**
 * The real side effects behind runLead(). Loaded on demand by the sweep and
 * by the apply/approve routes. Every query is scoped by account_id.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { dayKey, dayStartIso } from '@/lib/audit/zoned'
import { localDate, zonedInstant } from '@/lib/agents/zoned-time'
import { teamHoursNow } from '@/lib/ai/team-hours'
import { accuracyPromptBlock, accuracyRulesFor } from '@/lib/ai/accuracy-rules'
import { aiBudgetState } from '@/lib/ai/budget'
import { buildSummaryTranscript } from '@/lib/ai/lead-summary'
import { generateAiReplyWithFallback } from '@/lib/ai/providers/registry'
import { recordAiUsage } from '@/lib/ai/usage'
import { chooseAssignee, recordAssignment } from '@/lib/agents/assign'
import { findAgents } from '@/lib/flows/agent-routing'
import { claimIfUnassigned } from '@/lib/leads/claim'
import { hoursUntouched } from '@/lib/leads/sla'
import { assignedAlertKey } from '@/lib/notifications/member-alerts'
import { loadProfile } from '@/lib/ai-agents/profile-store'
import { profilePromptBlock } from '@/lib/ai-agents/profile'
import { assessSystemPrompt, assessUserMessage, parseAssessment, type Assessment } from './assess'
import { pickSpread, zoneName } from './booking'
import { amountFromCatalog, amountFromKnowledge, catalogNamesItem, itemWords } from './payment-amount'
import { claimAction, finishAction } from './store'
import { capabilitiesOf } from './modes'
import { followUpGuardFacts } from './limits'
import { looksLikeQuestion } from './decisions/text'
import { AGENT_CHANNELS, channelLabel, hasReplyWindow, NO_TEMPLATE_REASON, normalizeChannel, outsideWindowReason, TEMPLATE_WHATSAPP_ONLY_REASON, type AgentChannel } from './channels'
import { DOUBT_TEXT, leadRouting, routeDoubt, type AssignMethod } from './routing'
import { chooseBestCloser } from './best-closer'
import { followUpAt, holdUntil, hourText, loadTeamRotas, loadUsualHour, nextDate, teamOpenAt, type UsualHour } from './reply-hour'
import { loadBestStyle, styleBlock, type BestStyle } from './best-style'
import { customerClock, EVENING_HOUR, isNightFor, loadFestivalCheck, openTimeOnDay, pastFestivals, type CustomerClock, type FestivalCheck } from './customer-clock'
import type { WorkingHours } from '@/lib/agents/working-hours'
import type { AgentSettings } from './store'
import type { AgentAlertRequest, RunDeps, TemplateChoice } from './run'
import type { LeadFacts } from './plan'
import type { AgentMode } from './modes'

export interface LeadRow {
  id: string
  account_id: string
  user_id: string
  title: string
  status: string
  score: string
  assigned_to: string | null
  contact_id: string | null
  updated_at: Date
  converted_at: Date | null
  lost_at: Date | null
  source: string
  notes: string | null
}

export const LEAD_SELECT = {
  id: true, account_id: true, user_id: true, title: true, status: true, score: true, assigned_to: true,
  contact_id: true, updated_at: true, converted_at: true, lost_at: true, source: true, notes: true,
} as const

const HOUR = 3_600_000
const DAY = 24 * HOUR

interface ChatState {
  /** The most recent chat, and the one a message goes out on. */
  conversationId: string | null
  /** That chat's channel; absent = WhatsApp. */
  channel?: AgentChannel
  /** When the customer last wrote in that chat (the reply window); absent = lastCustomerAt. */
  sendLastCustomerAt?: Date | null
  customerMessages: number
  lastSender: 'customer' | 'agent' | 'bot' | null
  lastAt: Date | null
  lastCustomerAt: Date | null
  humanActiveRecently: boolean
  rows: Array<{ sender_type: string; content_text: string | null; transcript: string | null; content_type: string | null; media_filename: string | null; created_at: Date }>
}

/** Which chat to read and send on, when it is not simply "where the customer wrote last" (a staff Approve sends on the chat the draft was written for). */
export interface ForcedChat {
  /** The conversation recorded in the draft. */
  conversationId?: string | null
  /** The channel recorded in the draft, for drafts that predate conversation ids. */
  channel?: string | null
}

async function readChat(accountId: string, contactId: string | null, now: Date, forced?: ForcedChat): Promise<ChatState> {
  const empty: ChatState = { conversationId: null, customerMessages: 0, lastSender: null, lastAt: null, lastCustomerAt: null, humanActiveRecently: false, rows: [] }
  if (!contactId) return empty
  // Every channel the agent can write on.
  let candidates = await prisma.conversation.findMany({
    where: { account_id: accountId, contact_id: contactId, channel: { in: [...AGENT_CHANNELS] } },
    orderBy: { last_message_at: 'desc' },
    select: { id: true, channel: true },
    take: 5,
  })
  // A draft's own chat, even when it has since dropped out of the five most recent.
  const wanted = forced?.conversationId
  if (wanted && !candidates.some((c) => c.id === wanted)) {
    const one = await prisma.conversation.findFirst({
      where: { id: wanted, account_id: accountId, contact_id: contactId, channel: { in: [...AGENT_CHANNELS] } },
      select: { id: true, channel: true },
    })
    if (one) candidates = [...candidates, one]
  }
  if (candidates.length === 0) return empty

  // The newest message the CUSTOMER wrote, per chat — its own query, so other chats and our own
  // messages can never push it out of a window of mixed rows.
  const perChat = await prisma.message.groupBy({
    by: ['conversation_id'],
    where: { conversation_id: { in: candidates.map((c) => c.id) }, sender_type: 'customer', deleted_at: null },
    _max: { created_at: true },
  })
  const customerAt = new Map<string, Date>()
  for (const r of perChat) if (r._max.created_at) customerAt.set(r.conversation_id, r._max.created_at)

  // The chat we send on: the one the customer wrote in last. Our own outbound messages (a staff email
  // yesterday) do not count; last_message_at only breaks a tie, and decides when nobody has written.
  let send = candidates[0]
  if (forced?.conversationId) {
    const f = candidates.find((c) => c.id === forced.conversationId)
    if (!f) return empty
    send = f
  } else if (forced?.channel) {
    const ch = normalizeChannel(forced.channel)
    const f = candidates.find((c) => normalizeChannel(c.channel) === ch)
    if (!f) return empty
    send = f
  } else {
    for (const c of candidates) {
      const at = customerAt.get(c.id)
      const best = customerAt.get(send.id)
      if (at && (!best || at > best)) send = c
    }
  }

  // The transcript: the send chat first, then the next most recent chats.
  const readIds = [send.id, ...candidates.filter((c) => c.id !== send.id).slice(0, 2).map((c) => c.id)]
  const rows = await prisma.message.findMany({
    where: { conversation_id: { in: readIds }, sender_type: { in: ['customer', 'agent', 'bot'] }, deleted_at: null },
    orderBy: { created_at: 'desc' },
    take: 60,
    select: { conversation_id: true, sender_type: true, content_text: true, transcript: true, content_type: true, media_filename: true, created_at: true },
  })
  const last = rows[0]
  let lastCustomerAt: Date | null = null
  for (const at of customerAt.values()) if (!lastCustomerAt || at > lastCustomerAt) lastCustomerAt = at
  return {
    conversationId: send.id,
    channel: normalizeChannel(send.channel),
    sendLastCustomerAt: customerAt.get(send.id) ?? null,
    customerMessages: rows.filter((r) => r.sender_type === 'customer').length,
    lastSender: last ? (last.sender_type as 'customer' | 'agent' | 'bot') : null,
    lastAt: last?.created_at ?? null,
    lastCustomerAt,
    humanActiveRecently: rows.some((r) => r.sender_type === 'agent' && now.getTime() - r.created_at.getTime() < 7 * DAY),
    rows,
  }
}

export async function gatherFacts(lead: LeadRow, accountId: string, now: Date, tz: string, forced?: ForcedChat): Promise<{ facts: LeadFacts; chat: ChatState }> {
  const [chat, pending, settings, qualifiedToday] = await Promise.all([
    readChat(accountId, lead.contact_id, now, forced),
    prisma.followUp.count({ where: { account_id: accountId, lead_id: lead.id, status: 'pending' } }),
    prisma.leadSettings.findUnique({ where: { account_id: accountId }, select: { sla_warn_hours: true, sla_breach_hours: true } }),
    prisma.leadAgentAction.count({ where: { account_id: accountId, lead_id: lead.id, action: 'qualify', day_key: dayKey(now, tz) } }),
  ])
  const facts: LeadFacts = {
    status: lead.status,
    assignedTo: lead.assigned_to,
    lost: lead.lost_at !== null,
    won: lead.converted_at !== null,
    score: lead.score,
    hoursUntouched: hoursUntouched(lead.updated_at, now),
    slaWarnHours: settings?.sla_warn_hours ?? 24,
    slaBreachHours: settings?.sla_breach_hours ?? 72,
    hasPendingFollowUp: pending > 0,
    customerMessages: chat.customerMessages,
    lastSender: chat.lastSender,
    hoursSinceLastMessage: chat.lastAt ? (now.getTime() - chat.lastAt.getTime()) / HOUR : null,
    qualifiedRecently: qualifiedToday > 0,
  }
  return { facts, chat }
}

/** The first word of a person's name, when it looks like a name. */
export function firstNameOf(name: string | null | undefined): string | null {
  const t = (name ?? '').trim().split(/\s+/)[0] ?? ''
  return /^\p{L}[\p{L}.'-]{1,20}$/u.test(t) && !/\d/.test(t) ? t : null
}

export { NO_TEMPLATE_REASON }

/** Workspace-wide alerts (the AI budget, an AI outage) go out once per business day; this process remembers having tried. */
const workspaceAlertDay = new Map<string, string>()

export async function buildDeps(args: {
  lead: LeadRow
  settings: AgentSettings
  mode: AgentMode
  now: Date
  tz: string
  chat: ChatState
  /** The person who approved the send; messages they approve go out as them. */
  actorUserId?: string
  /** The team's hours are open now, when the caller already knows (the sweep reads it once per workspace). */
  teamOpen?: boolean
}): Promise<RunDeps> {
  const { lead, settings, now, tz, chat } = args
  const accountId = lead.account_id
  const today = dayKey(now, tz)
  const ownerId = lead.assigned_to ?? lead.user_id
  const senderId = args.actorUserId ?? ownerId

  // The customer's own first name — never the lead's title ("Website enquiry" is not a name).
  let nameLoaded = false
  let cachedName: string | null = null
  const firstName = async (): Promise<string | null> => {
    if (!nameLoaded) {
      nameLoaded = true
      const c = lead.contact_id
        ? await prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: accountId }, select: { name: true } })
        : null
      cachedName = firstNameOf(c?.name)
    }
    return cachedName
  }
  const approvedTemplate = (name: string, language?: string | null) =>
    prisma.messageTemplate.findFirst({
      where: { account_id: accountId, name, status: 'APPROVED', ...(language ? { language } : {}) },
      select: { body_text: true },
    })

  const channel: AgentChannel = chat.channel ?? 'whatsapp'
  // When the customer last wrote in the chat we send on (older callers pass only lastCustomerAt).
  const customerAt = chat.sendLastCustomerAt !== undefined ? chat.sendLastCustomerAt : chat.lastCustomerAt

  // Step 6e: the hour this customer usually writes, and the team's hours, loaded once per lead and only when needed.
  let usualMemo: Promise<UsualHour | null> | undefined
  const usual = () => (usualMemo ??= loadUsualHour(accountId, lead.contact_id ?? null, tz, now))
  let rotasMemo: Promise<WorkingHours[]> | undefined
  // Step 6d: the customer's own clock (from their phone's country code) and the business's festival days.
  let clockMemo: Promise<CustomerClock | null> | undefined
  const clock = () => (clockMemo ??= lead.contact_id
    ? prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: accountId }, select: { phone: true } })
        .then((c) => customerClock(c?.phone, tz, now))
        .catch((err) => { console.warn('[lead-agent] customer clock not read:', err instanceof Error ? err.message : err); return null })
    : Promise.resolve(null))
  // Step 6c: the style of replies that won sales here, read once per lead.
  let styleMemo: Promise<BestStyle | null> | undefined
  const bestStyle = () => (styleMemo ??= loadBestStyle({ accountId, channel, source: lead.source ?? null, now }))
  let festivalMemo: Promise<FestivalCheck> | undefined
  const festival = () => (festivalMemo ??= loadFestivalCheck(accountId))
  /** The team is in, and it is not night where the customer is. */
  const openAt = async () => {
    const [rotas, c] = await Promise.all([(rotasMemo ??= loadTeamRotas(accountId)), clock()])
    return (at: Date) => teamOpenAt(rotas, at, tz) && !isNightFor(c, at)
  }

  /**
   * S8 (conversation-intelligence plan): the customer said no (S5 reading),
   * Meta's verdict on earlier sends to this number, and the templates
   * already sent since they last wrote. A read that fails adds nothing
   * (the other limits still apply). Never throws.
   */
  const s8Guard = async () => {
    try {
      const [autoRows, errors, stage] = await Promise.all([
        prisma.leadAgentAction.findMany({
          where: { account_id: accountId, lead_id: lead.id, action: 'send_message', status: 'sent', created_at: { gte: new Date(now.getTime() - 30 * DAY) } },
          select: { created_at: true, payload: true },
          orderBy: { created_at: 'desc' },
          take: 20,
        }),
        lead.contact_id
          ? prisma.broadcastRecipient.findMany({
              where: { contact_id: lead.contact_id, broadcast: { account_id: accountId }, error_message: { not: null }, created_at: { gte: new Date(now.getTime() - 90 * DAY) } },
              select: { error_message: true, created_at: true, sent_at: true },
              orderBy: { created_at: 'desc' },
              take: 10,
            })
          : [],
        chat.conversationId
          ? import('@/lib/ai/temperature-store').then(async (m) => ((await m.temperatureSettingsFor(accountId)).mode !== 'act' ? null : m.loadStage(accountId, chat.conversationId!)))
          : null,
      ])
      return followUpGuardFacts({
        now,
        lastCustomerAt: customerAt,
        autoSends: autoRows.map((r) => ({
          at: r.created_at,
          kind: r.payload && typeof r.payload === 'object' && (r.payload as { kind?: unknown }).kind === 'template' ? ('template' as const) : ('text' as const),
        })),
        broadcastErrors: errors.map((e) => ({ at: e.sent_at ?? e.created_at, message: e.error_message ?? '' })),
        stage: stage ? { stage: stage.stage, at: stage.at } : null,
      })
    } catch (err) {
      console.error('[lead-agent] follow-up guard not read:', err instanceof Error ? err.message : err)
      return {}
    }
  }

  /** Tells the team. Waits for working hours like every staff-facing message, and never throws. */
  const alertTeam = async (a: AgentAlertRequest & { oncePerDay?: boolean }): Promise<void> => {
    let memo: string | null = null
    try {
      if (!(args.teamOpen ?? (await teamHoursNow(accountId, now)).open)) return
      if (a.workspaceWide || a.oncePerDay) {
        memo = `${accountId}:${a.kind}:${a.dedupeKey ?? ''}`
        if (workspaceAlertDay.get(memo) === today) return
        // Held while this one is delivered, so a second lead does not send it too; released below if delivery failed.
        workspaceAlertDay.set(memo, today)
        if (workspaceAlertDay.size > 2000) workspaceAlertDay.clear()
      }
      const { sendAgentAlert } = await import('@/lib/ai-agents/alerts')
      const res = await sendAgentAlert({
        accountId, agentKey: 'lead', kind: a.kind, title: a.title,
        text: a.workspaceWide && a.dedupeKey ? `${a.why} This can affect several leads.` : a.why, actions: a.actions, now,
        ...(a.workspaceWide
          ? { leadId: null, conversationId: null }
          : {
              leadId: lead.id, conversationId: chat.conversationId, customerName: await firstName(), channel,
              ...(a.sinceCustomer && chat.lastCustomerAt ? { since: chat.lastCustomerAt } : {}),
            }),
      })
      if (memo && res?.skipped === 'error') workspaceAlertDay.delete(memo)
    } catch (err) {
      if (memo) workspaceAlertDay.delete(memo)
      console.error('[lead-agent] alert failed:', err instanceof Error ? err.message : err)
    }
  }
  const alertsOn = capabilitiesOf(args.mode).writesInternally
  const decisionSettings = settings.decisions

  /** The router is unsure: raise an "assign" decision (urgent). null = carry on as usual. */
  const askWhoShouldTake = async (routing: { method: AssignMethod; userId?: string }): Promise<{ userId: null; reason: string } | null> => {
    if (!decisionSettings?.enabled || !decisionSettings.askAssignWhenUnsure) return null
    try {
      const doubt = routeDoubt(routing.method, routing.userId, await findAgents({ accountId }))
      if (!doubt) return null
      const { raiseAssign } = await import('./decisions/raise')
      const res = await raiseAssign({
        accountId, lead: { id: lead.id, title: lead.title, source: lead.source, contact_id: lead.contact_id },
        customerName: await firstName(), conversationId: chat.conversationId, why: DOUBT_TEXT[doubt], dayKey: today, settings: decisionSettings, now,
      })
      if (res === 'decided') return { userId: null, reason: 'Not sure who should take it, so the Lead AI chose itself, as it was allowed to after the owner took its suggestion 10 times.' }
      if (res === 'asked') return { userId: null, reason: `Not sure who should take it (${DOUBT_TEXT[doubt]}), so the owner was asked.` }
      if (res === 'open') return { userId: null, reason: 'The owner was already asked who should take it and has not answered yet.' }
      if (res === 'owner_pool') return { userId: null, reason: 'The owner chose to leave this lead in the pool.' }
      return null
    } catch (err) {
      console.error('[lead-agent] could not ask who should take the lead:', err instanceof Error ? err.message : err)
      return null
    }
  }

  // Step 7d-1: read once per run; a failure counts as off.
  let bookingOnce: Promise<boolean> | undefined
  const bookingOn = () =>
    (bookingOnce ??= import('@/lib/google/calendar').then((m) => m.calendarBookingEnabled(accountId)).catch(() => false))
  // Step 7d-2: a payment link goes only on WhatsApp, through the gateway of this chat's own number. Read once; a failure counts as off.
  let paymentOnce: Promise<boolean> | undefined
  const paymentOn = () =>
    (paymentOnce ??=
      channel !== 'whatsapp' || !chat.conversationId
        ? Promise.resolve(false)
        : import('@/lib/payments/send-request').then(async (m) => (await m.paymentGatewayFor(accountId, chat.conversationId!)) !== null).catch(() => false))

  return {
    channel,
    conversationId: chat.conversationId,
    alert: (a) => alertTeam(a),
    claim: (a) => claimAction({ accountId, leadId: lead.id, dayKey: today, ...a }),
    bookingOn: () => bookingOn(),
    lastCustomerKey: () => (chat.lastCustomerAt ? String(chat.lastCustomerAt.getTime()) : null),
    async closeOldBookingReplies() {
      await prisma.leadAgentAction.updateMany({
        where: { account_id: accountId, lead_id: lead.id, action: 'draft_message', status: 'draft', payload: { path: ['booking_reply'], equals: true } },
        data: { status: 'skipped', reason: 'Replaced by a newer reply with free times.' },
      })
    },
    paymentOn: () => paymentOn(),
    async paymentAmount(item) {
      if (!(await paymentOn())) return null
      const words = itemWords(item)
      if (words.length === 0) return null
      // The catalog first: a product's own price. In stock, INR, exactly one match. Searched by name, so no limit hides a second match.
      const CATALOG_LIMIT = 500
      const products = await prisma.product.findMany({
        where: { account_id: accountId, AND: words.map((w) => ({ name: { contains: w, mode: 'insensitive' as const } })) },
        select: { name: true, price: true, currency: true, availability: true },
        take: CATALOG_LIMIT + 1,
      })
      if (products.length > CATALOG_LIMIT) return null
      const fromCatalog = amountFromCatalog(item, products)
      if (fromCatalog) return fromCatalog
      // The catalog has it but is not sure (two of that name, no price, out of stock): no amount from anywhere else.
      if (catalogNamesItem(item, products)) return null
      // Then what the customer AI may say: customer-audience, still valid, never staff-only or people data.
      const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } })
      if (!aiConfig) return null
      const { loadKnowledge } = await import('@/lib/ai/knowledge-store')
      const k = await loadKnowledge(aiConfig.id, 'customer')
      return amountFromKnowledge(item, k.documents ?? [], k.qaPairs ?? [])
    },
    async paymentCardMade(customerKey) {
      const row = await prisma.leadAgentAction.findFirst({
        where: { account_id: accountId, lead_id: lead.id, action: 'payment_link', dedupe_key: { endsWith: `:payment:${customerKey}`.slice(0, 81) } },
        select: { id: true },
      })
      return row !== null
    },
    async closeOldPaymentCards() {
      await prisma.leadAgentAction.updateMany({
        where: { account_id: accountId, lead_id: lead.id, action: 'payment_link', status: 'draft' },
        data: { status: 'skipped', reason: 'Replaced by a newer payment link.' },
      })
    },
    async bookingSlots() {
      if (!(await bookingOn())) return []
      const { freeSlots } = await import('@/lib/google/calendar')
      // Labels are in the business's zone (the calendar's); the zone is named so a customer abroad is not misled.
      return pickSpread(await freeSlots(accountId, { days: 7, limit: 200 }), tz)
        .map((s) => ({ start: s.start, label: `${s.label} (${zoneName(tz, new Date(s.start))})` }))
    },
    finish: (id, status, reason, payload) => finishAction(accountId, id, status, reason, payload),

    async assess(wantDraft, askBooking, askPayment): Promise<Assessment | 'budget' | null> {
      const budget = await aiBudgetState(accountId, now)
      if (budget.over) return 'budget'
      const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: accountId } })
      if (!aiConfig) return null
      const t = buildSummaryTranscript(chat.rows)
      if (t.used === 0) return null
      const rules = await accuracyRulesFor(accountId)
      // The business's own instructions (layer 2). Not saved, or the table not there yet: the prompt is what it always was.
      const profile = await loadProfile(accountId, 'lead').catch((err) => {
        console.error('[lead-agent] could not read the agent profile:', err instanceof Error ? err.message : err)
        return null
      })
      const businessBlock = profilePromptBlock(profile)
      const style = wantDraft ? await bestStyle() : null
      // Step 7d-1: only a business that books through its calendar is asked whether the customer wants to book.
      const booking = wantDraft && askBooking === true ? await bookingOn() : false
      // Step 7d-2: and only a chat whose number takes payments whether the customer wants to pay.
      const payment = wantDraft && askPayment === true ? await paymentOn() : false
      const started = Date.now()
      try {
        const res = await generateAiReplyWithFallback(
          { ...aiConfig, temperature: Math.min(aiConfig.temperature, 0.3), max_tokens: Math.min(aiConfig.max_tokens || 500, 500) },
          assessSystemPrompt({ wantDraft, accuracyBlock: accuracyPromptBlock(rules), firstName: await firstName(), booking, payment, ...(businessBlock ? { businessBlock } : {}), ...(style ? { styleBlock: styleBlock(style) } : {}) }),
          assessUserMessage({
            title: lead.title,
            fields: [`Source: ${lead.source}`, `Status: ${lead.status}`, `Current rating: ${lead.score}`, lead.notes ? `Notes: ${lead.notes.slice(0, 300)}` : ''].filter(Boolean),
            transcript: t.text,
          }),
        )
        void recordAiUsage({
          accountId, provider: res.usedProvider, model: res.usedModel ?? 'unknown', feature: 'lead_agent',
          tokens: res.usage, latencyMs: Date.now() - started, conversationId: chat.conversationId,
        })
        const parsed = parseAssessment(res.reply ?? '', rules, wantDraft, { payment })
        return parsed && parsed.draft && style ? { ...parsed, styleWon: style.won } : parsed
      } catch (err) {
        console.error('[lead-agent] AI call failed:', err instanceof Error ? err.message : err)
        if (alertsOn) {
          // One alert a day for the workspace: an outage hits every lead in the sweep.
          await alertTeam({
            kind: 'error', oncePerDay: true, title: 'The AI could not read a conversation',
            why: 'The AI service did not answer, so the Lead AI agent could not rate leads or write messages just now. It tries again on the next round.',
            actions: ['Check the AI provider and key in Settings → AI.', 'If it keeps happening, tell your admin.'],
          })
        }
        return null
      }
    },

    async assign() {
      // The agent's own "Who gets new leads" setting; presence and hours are chooseAssignee's job.
      const routing = await leadRouting(accountId, settings)
      if (routing.method === 'pool') return { userId: null, reason: 'Left in the pool by setting (Settings → AI Agents → Lead AI → Who gets new leads).' }
      // "Ask the owner when stuck": when the router would only be guessing, ask a person instead of assigning.
      const asked = await askWhoShouldTake(routing)
      if (asked) return asked
      const choice = routing.method === 'best_closer'
        ? await chooseBestCloser({ accountId, source: lead.source ?? null, now, scope: 'lead-agent' })
        : await chooseAssignee({
            accountId, method: routing.method, scope: 'lead-agent',
            ...(routing.userId ? { userId: routing.userId } : {}),
          })
      if (!choice.userId) return null
      // keepUpdatedAt: the agent's own claim must not make a stale lead look worked.
      const ok = await claimIfUnassigned({ accountId, leadId: lead.id, userId: choice.userId, how: 'by the Lead AI agent', keepUpdatedAt: true })
      if (!ok) return null
      const eventId = await recordAssignment({
        accountId, recordType: 'lead', recordId: lead.id, previousUserId: null, newUserId: choice.userId,
        source: 'lead_agent', method: routing.method, reason: choice.reason,
      })
      // Tell the person (their own Telegram, the bell and push): one message per assignment, never throws.
      await import('@/lib/notifications/notify-member')
        .then((m) => m.notifyMember({
          accountId, userId: choice.userId as string, kind: 'lead_assigned',
          title: 'A new lead was given to you', body: lead.title,
          link: `/leads/${lead.id}`, leadId: lead.id, dedupeKey: assignedAlertKey(lead.id, eventId),
        }))
        .catch(() => {})
      return { userId: choice.userId, name: choice.name ?? '', reason: choice.reason }
    },

    async setScore(score) {
      // Raw on purpose: prisma.lead.update would move updated_at, and a lead the agent only re-rated is not a lead somebody worked.
      await prisma.$executeRaw(Prisma.sql`UPDATE leads SET score = ${score} WHERE id = ${lead.id}::uuid AND account_id = ${accountId}::uuid`)
    },

    async createFollowUp({ title, note }) {
      // Hot leads: in two hours. Others: tomorrow at 10:30 in the business's own zone.
      const inTwo = new Date(now.getTime() + 2 * HOUR)
      let dueAt: Date | null = lead.score === 'hot' ? inTwo : null
      // Step 6e: tomorrow at the hour this customer usually writes, when the team is in then.
      let usualNote = ''
      if (!dueAt) {
        const u = await usual()
        const at = u ? followUpAt({ now, tz, hour: u.hour, openAt: await openAt() }) : null
        if (u && at) { dueAt = at; usualNote = `They usually write ${hourText(u.hour)}.` }
      }
      // Step 6d: no learned hour and the customer is abroad: their evening, when the team is in then.
      if (!dueAt) {
        const c = await clock()
        const theirToday = c ? localDate(c.tz, now) : null
        const theirTomorrow = theirToday ? nextDate(theirToday) : null
        const at = c && theirTomorrow ? zonedInstant(c.tz, theirTomorrow, `${String(EVENING_HOUR).padStart(2, '0')}:00`) : null
        if (c && at && at.getTime() > now.getTime() && (await openAt())(at)) { dueAt = at; usualNote = `Their evening in ${c.label}.` }
      }
      if (!dueAt) {
        const tomorrow = localDate(tz, new Date(now.getTime() + DAY))
        dueAt = tomorrow ? zonedInstant(tz, tomorrow, '10:30') : null
      }
      if (!dueAt || dueAt.getTime() <= now.getTime()) dueAt = new Date(now.getTime() + DAY)
      // Step 6d: never on a festival day the owner turned on; the next day, same time.
      const moved = pastFestivals(dueAt, tz, await festival())
      dueAt = moved.dueAt
      if (moved.skipped.length) usualNote = [usualNote, `Moved past ${moved.skipped.join(', ')}.`].filter(Boolean).join(' ')
      // Step 6d: a customer abroad never gets a follow-up in their night; the first time that day that suits both.
      if (lead.score !== 'hot') {
        const c = await clock()
        if (c && isNightFor(c, dueAt)) {
          const better = openTimeOnDay(dueAt, tz, await openAt())
          if (better && better.getTime() > now.getTime()) { dueAt = better; usualNote = [usualNote, `Their daytime in ${c.label}.`].filter(Boolean).join(' ') }
        }
      }
      await prisma.followUp.create({
        data: {
          account_id: accountId, user_id: ownerId, contact_id: lead.contact_id, lead_id: lead.id,
          title, note: usualNote ? [note, usualNote].filter(Boolean).join(' ') : note, due_at: dueAt, assigned_to: lead.assigned_to,
        },
      })
      const dueText = new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(dueAt)
      return { dueText }
    },

    async nudge({ topic, text }) {
      const people = new Set<string>()
      if (lead.assigned_to) people.add(lead.assigned_to)
      if (topic === 'sla' || !lead.assigned_to) {
        const sups = await prisma.profile.findMany({
          where: { account_id: accountId, account_role: { in: ['owner', 'admin', 'supervisor'] } },
          select: { user_id: true },
        })
        sups.forEach((s) => people.add(s.user_id))
      }
      // Each person: stored in their bell, on their own Telegram, and pushed (notifyMember does all three and never throws).
      // One per person, lead, topic and business day.
      const { notifyMember } = await import('@/lib/notifications/notify-member')
      await Promise.all([...people].map((id) =>
        notifyMember({
          accountId, userId: id, kind: 'lead_ai_decision',
          title: 'Lead needs attention', body: `${lead.title}: ${text}`.slice(0, 180),
          link: `/leads/${lead.id}`, leadId: lead.id, dedupeKey: `lead_attention:${lead.id}:${topic}:${today}`,
        }).catch(() => {}),
      ))
    },

    async timeline(title, why) {
      await prisma.leadActivity.create({
        data: { account_id: accountId, lead_id: lead.id, contact_id: lead.contact_id, user_id: null, type: 'note', title, description: why.slice(0, 1000), metadata: { source: 'lead_agent' } },
      })
    },

    async sendFacts(kind) {
      const [team, contact, dnd, sentRows, tmpl, guard] = await Promise.all([
        teamHoursNow(accountId, now),
        lead.contact_id ? prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: accountId }, select: { opt_in_status: true, email: true } }) : null,
        lead.contact_id
          ? prisma.contactTag.count({ where: { contact_id: lead.contact_id, tag: { account_id: accountId, name: { in: DND_TAG_NAMES, mode: 'insensitive' } } } })
          : 0,
        prisma.leadAgentAction.findMany({
          where: { account_id: accountId, action: 'send_message', status: 'sent', created_at: { gte: new Date(now.getTime() - 7 * DAY) } },
          select: { lead_id: true, created_at: true },
        }),
        // Templates exist only on WhatsApp.
        settings.template && channel === 'whatsapp'
          ? prisma.messageTemplate.count({ where: { account_id: accountId, name: settings.template, status: 'APPROVED' } })
          : 0,
        s8Guard(),
      ])
      const startIso = dayStartIso(today, tz)
      const dayStart = startIso ? new Date(startIso) : new Date(now.getTime() - DAY)
      const mine = sentRows.filter((r) => r.lead_id === lead.id)
      const lastAuto = mine.reduce<Date | null>((m, r) => (!m || r.created_at > m ? r.created_at : m), null)
      const [theirClock, festivalOf] = await Promise.all([clock(), festival()])
      return {
        channel,
        customerStarted: customerAt !== null,
        ...(channel === 'email' ? { hasEmail: Boolean(contact?.email?.trim()) } : {}),
        optInStatus: contact?.opt_in_status ?? 'unknown',
        doNotDisturb: dnd > 0,
        leadStatus: lead.status,
        leadLost: lead.lost_at !== null,
        leadWon: lead.converted_at !== null,
        inWorkingHours: team.open,
        festivalToday: festivalOf(localDate(tz, now)),
        customerNight: theirClock && isNightFor(theirClock, now) ? theirClock.label : null,
        // WhatsApp, Instagram, Messenger: the customer's last message in this chat is under 24 hours old. Other channels have no window.
        windowOpen: hasReplyWindow(channel) ? customerAt !== null && now.getTime() - customerAt.getTime() < DAY : true,
        kind,
        hasApprovedTemplate: tmpl > 0,
        lastSender: chat.lastSender,
        humanActiveRecently: chat.humanActiveRecently,
        customerRepliedSinceAuto: lastAuto !== null && chat.lastCustomerAt !== null && chat.lastCustomerAt > lastAuto,
        sentToLeadLast24h: mine.filter((r) => now.getTime() - r.created_at.getTime() < DAY).length,
        sentToLeadLast7d: mine.length,
        sentTodayInWorkspace: sentRows.filter((r) => r.created_at >= dayStart).length,
        dailyCap: settings.dailyCap,
        ...guard,
      }
    },

    async outwardOpen() {
      return args.teamOpen ?? (await teamHoursNow(accountId, now)).open
    },

    async followUpTemplate(): Promise<TemplateChoice> {
      // Only WhatsApp has templates: on Instagram/Messenger outside 24 hours there is nothing to send, and the reason says so.
      if (channel !== 'whatsapp') {
        return hasReplyWindow(channel)
          ? { ok: false, reason: outsideWindowReason(channel), code: 'outside_window' }
          : { ok: false, reason: TEMPLATE_WHATSAPP_ONLY_REASON, code: 'template_whatsapp_only' }
      }
      if (!settings.template) return { ok: false, reason: NO_TEMPLATE_REASON }
      const t = await approvedTemplate(settings.template, settings.templateLanguage)
      const vars = (t?.body_text.match(/\{\{\d+\}\}/g) ?? []).length
      if (!t || vars > 1) return { ok: false, reason: 'The follow-up template chosen in Settings → AI Agents must be approved and use at most one variable.' }
      const name = (await firstName()) ?? 'there'
      return {
        ok: true, name: settings.template, language: settings.templateLanguage,
        params: vars === 1 ? [name] : [], text: t.body_text.replace(/\{\{\d+\}\}/g, name),
      }
    },

    async customerHourHold(kind) {
      const u = await usual()
      if (!u) return null
      // Only a text is bound by the 24-hour window; an approved template can go later.
      const windowEndsAt = kind === 'text' && hasReplyWindow(channel) && customerAt ? new Date(customerAt.getTime() + DAY) : null
      const until = holdUntil({ now, tz, hour: u.hour, windowEndsAt, openAt: await openAt() })
      if (!until) return null
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(until)
      return { until, text: `Waiting until ${time}, when this customer usually writes.` }
    },

    async heldDraft() {
      const row = await prisma.leadAgentAction.findFirst({
        where: { account_id: accountId, lead_id: lead.id, action: 'draft_message', status: 'draft', day_key: today },
        select: { id: true, payload: true },
      })
      const p = (row?.payload ?? {}) as Record<string, unknown>
      // Step 7a: a win-back message is never Autopilot's to send.
      if (typeof p.win_back_offer_id === 'string') return null
      if (!row || (p.held !== 'outside_hours' && p.held !== 'customer_hour' && p.held !== 'customer_night') || typeof p.text !== 'string') return null
      return { id: row.id, payload: p }
    },

    async onWaiting() {
      if (!decisionSettings?.enabled || !decisionSettings.askUnknownAnswers) return false
      // Only a question: the last thing the customer wrote, and nobody answered it.
      const lastCustomer = chat.rows.find((r) => r.sender_type === 'customer')
      const text = ((lastCustomer?.content_text ?? '').trim() || (lastCustomer?.transcript ?? '').trim())
      if (!lastCustomer || chat.lastSender !== 'customer' || !chat.conversationId || !looksLikeQuestion(text)) return false
      const { knowledgeIsWeak } = await import('./decisions/unknown')
      if ((await knowledgeIsWeak(accountId, text)) !== true) return false
      const { raiseUnknownAnswer } = await import('./decisions/raise')
      const res = await raiseUnknownAnswer({
        accountId, lead: { id: lead.id, contact_id: lead.contact_id }, customerName: await firstName(), channelLabel: channelLabel(channel),
        conversationId: chat.conversationId, customerQuestion: text, askedAt: lastCustomer.created_at, settings: decisionSettings, now,
      })
      return res === 'asked'
    },

    async holdDraft(id, reason, payload) {
      const r = await prisma.leadAgentAction.updateMany({
        where: { id, account_id: accountId, status: 'draft' },
        data: { reason: reason.slice(0, 600), payload: payload as object },
      })
      return r.count > 0
    },

    async claimDraft(id) {
      const r = await prisma.leadAgentAction.updateMany({
        where: { id, account_id: accountId, status: 'draft' },
        data: { status: 'approved', decided_at: new Date() },
      })
      return r.count > 0
    },

    async send(kind, text, tpl) {
      if (!chat.conversationId || !lead.contact_id) throw new Error('no chat to send on for this lead')
      if (channel !== 'whatsapp') {
        // Instagram, Messenger, Telegram, website and email: the same sender the chatbot and automations use. It
        // sends through fetch (so the development send guard still stops it) and saves the message in the Inbox.
        if (kind !== 'text') throw new Error(TEMPLATE_WHATSAPP_ONLY_REASON)
        const f = await import('@/lib/flows/meta-send')
        await f.engineSendText({ accountId, userId: senderId, conversationId: chat.conversationId, contactId: lead.contact_id, text })
        return
      }
      const m = await import('@/lib/automations/meta-send')
      if (kind === 'text') {
        await m.engineSendText({ accountId, userId: senderId, conversationId: chat.conversationId, contactId: lead.contact_id, text })
        return
      }
      const templateName = tpl?.name ?? settings.template
      if (!templateName) throw new Error('no follow-up template chosen')
      const language = tpl ? tpl.language : settings.templateLanguage
      const t = await approvedTemplate(templateName, language)
      const vars = (t?.body_text.match(/\{\{\d+\}\}/g) ?? []).length
      if (!t || vars > 1) throw new Error('the follow-up template must be approved and use at most one variable')
      const params = tpl ? tpl.params : vars === 1 ? [(await firstName()) ?? 'there'] : []
      await m.engineSendTemplate({
        accountId, userId: senderId, conversationId: chat.conversationId, contactId: lead.contact_id,
        templateName, language: language ?? undefined, params,
      })
    },
  }
}

export const DND_TAG_NAMES = ['dnd', 'do not disturb', 'do not contact', 'do-not-disturb', 'no contact']
