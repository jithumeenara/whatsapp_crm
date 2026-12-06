/**
 * The real side effects behind runLead(). Loaded on demand by the sweep and
 * by the apply/approve routes. Every query is scoped by account_id.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayKey, dayStartIso } from '@/lib/audit/zoned'
import { localDate, zonedInstant } from '@/lib/agents/zoned-time'
import { teamHoursNow } from '@/lib/ai/team-hours'
import { accuracyPromptBlock, accuracyRulesFor } from '@/lib/ai/accuracy-rules'
import { aiBudgetState } from '@/lib/ai/budget'
import { buildSummaryTranscript } from '@/lib/ai/lead-summary'
import { generateAiReplyWithFallback } from '@/lib/ai/providers/registry'
import { recordAiUsage } from '@/lib/ai/usage'
import { chooseAssignee, recordAssignment } from '@/lib/agents/assign'
import { claimIfUnassigned } from '@/lib/leads/claim'
import { hoursUntouched } from '@/lib/leads/sla'
import { assessSystemPrompt, assessUserMessage, parseAssessment, type Assessment } from './assess'
import { claimAction, finishAction } from './store'
import { AGENT_CHANNELS, hasReplyWindow, normalizeChannel, outsideWindowReason, TEMPLATE_WHATSAPP_ONLY_REASON, type AgentChannel } from './channels'
import { configuredLeadRouting } from './routing'
import type { AgentSettings } from './store'
import type { RunDeps, TemplateChoice } from './run'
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

async function readChat(accountId: string, contactId: string | null, now: Date): Promise<ChatState> {
  const empty: ChatState = { conversationId: null, customerMessages: 0, lastSender: null, lastAt: null, lastCustomerAt: null, humanActiveRecently: false, rows: [] }
  if (!contactId) return empty
  // Every channel the agent can write on; the most recently active chat is the one it sends on.
  const convs = await prisma.conversation.findMany({
    where: { account_id: accountId, contact_id: contactId, channel: { in: [...AGENT_CHANNELS] } },
    orderBy: { last_message_at: 'desc' },
    select: { id: true, channel: true },
    take: 3,
  })
  if (convs.length === 0) return empty
  const rows = await prisma.message.findMany({
    where: { conversation_id: { in: convs.map((c) => c.id) }, sender_type: { in: ['customer', 'agent', 'bot'] }, deleted_at: null },
    orderBy: { created_at: 'desc' },
    take: 60,
    select: { conversation_id: true, sender_type: true, content_text: true, transcript: true, content_type: true, media_filename: true, created_at: true },
  })
  const last = rows[0]
  const lastCustomer = rows.find((r) => r.sender_type === 'customer')
  const sendLastCustomer = rows.find((r) => r.sender_type === 'customer' && r.conversation_id === convs[0].id)
  return {
    conversationId: convs[0].id,
    channel: normalizeChannel(convs[0].channel),
    sendLastCustomerAt: sendLastCustomer?.created_at ?? null,
    customerMessages: rows.filter((r) => r.sender_type === 'customer').length,
    lastSender: last ? (last.sender_type as 'customer' | 'agent' | 'bot') : null,
    lastAt: last?.created_at ?? null,
    lastCustomerAt: lastCustomer?.created_at ?? null,
    humanActiveRecently: rows.some((r) => r.sender_type === 'agent' && now.getTime() - r.created_at.getTime() < 7 * DAY),
    rows,
  }
}

export async function gatherFacts(lead: LeadRow, accountId: string, now: Date, tz: string): Promise<{ facts: LeadFacts; chat: ChatState }> {
  const [chat, pending, settings, qualifiedToday] = await Promise.all([
    readChat(accountId, lead.contact_id, now),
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

export const NO_TEMPLATE_REASON = 'Outside 24 hours only an approved template can be sent — choose a follow-up template in Settings → AI Agents'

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

  return {
    channel,
    claim: (a) => claimAction({ accountId, leadId: lead.id, dayKey: today, ...a }),
    finish: (id, status, reason, payload) => finishAction(accountId, id, status, reason, payload),

    async assess(wantDraft): Promise<Assessment | 'budget' | null> {
      const budget = await aiBudgetState(accountId, now)
      if (budget.over) return 'budget'
      const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: accountId } })
      if (!aiConfig) return null
      const t = buildSummaryTranscript(chat.rows)
      if (t.used === 0) return null
      const rules = await accuracyRulesFor(accountId)
      const started = Date.now()
      try {
        const res = await generateAiReplyWithFallback(
          { ...aiConfig, temperature: Math.min(aiConfig.temperature, 0.3), max_tokens: Math.min(aiConfig.max_tokens || 500, 500) },
          assessSystemPrompt({ wantDraft, accuracyBlock: accuracyPromptBlock(rules), firstName: await firstName() }),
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
        return parseAssessment(res.reply ?? '', rules, wantDraft)
      } catch (err) {
        console.error('[lead-agent] AI call failed:', err instanceof Error ? err.message : err)
        return null
      }
    },

    async assign() {
      // The method the workspace chose for new leads (round robin when none); presence and hours are chooseAssignee's job.
      const routing = await configuredLeadRouting(accountId)
      const choice = await chooseAssignee({
        accountId, method: routing.method, scope: 'lead-agent',
        ...(routing.userId ? { userId: routing.userId } : {}),
        ...(routing.teamUserIds ? { teamUserIds: routing.teamUserIds } : {}),
      })
      if (!choice.userId) return null
      // keepUpdatedAt: the agent's own claim must not make a stale lead look worked.
      const ok = await claimIfUnassigned({ accountId, leadId: lead.id, userId: choice.userId, how: 'by the Lead AI agent', keepUpdatedAt: true })
      if (!ok) return null
      await recordAssignment({
        accountId, recordType: 'lead', recordId: lead.id, previousUserId: null, newUserId: choice.userId,
        source: 'lead_agent', method: routing.method, reason: choice.reason,
      })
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
      if (!dueAt) {
        const tomorrow = localDate(tz, new Date(now.getTime() + DAY))
        dueAt = tomorrow ? zonedInstant(tz, tomorrow, '10:30') : null
      }
      if (!dueAt || dueAt.getTime() <= now.getTime()) dueAt = new Date(now.getTime() + DAY)
      await prisma.followUp.create({
        data: {
          account_id: accountId, user_id: ownerId, contact_id: lead.contact_id, lead_id: lead.id,
          title, note, due_at: dueAt, assigned_to: lead.assigned_to,
        },
      })
      const dueText = new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(dueAt)
      return { dueText }
    },

    async nudge({ topic, text }) {
      const { sendPushToUser } = await import('@/lib/push')
      const people = new Set<string>()
      if (lead.assigned_to) people.add(lead.assigned_to)
      if (topic === 'sla' || !lead.assigned_to) {
        const sups = await prisma.profile.findMany({
          where: { account_id: accountId, account_role: { in: ['owner', 'admin', 'supervisor'] } },
          select: { user_id: true },
        })
        sups.forEach((s) => people.add(s.user_id))
      }
      await Promise.all([...people].map((id) =>
        sendPushToUser(id, { title: 'Lead needs attention', body: `${lead.title}: ${text}`.slice(0, 180), tag: `lead-agent-${lead.id}`, data: { url: `/leads/${lead.id}` } }).catch(() => {}),
      ))
    },

    async timeline(title, why) {
      await prisma.leadActivity.create({
        data: { account_id: accountId, lead_id: lead.id, contact_id: lead.contact_id, user_id: null, type: 'note', title, description: why.slice(0, 1000), metadata: { source: 'lead_agent' } },
      })
    },

    async sendFacts(kind) {
      const [team, contact, dnd, sentRows, tmpl] = await Promise.all([
        teamHoursNow(accountId, now),
        lead.contact_id ? prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: accountId }, select: { opt_in_status: true } }) : null,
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
      ])
      const startIso = dayStartIso(today, tz)
      const dayStart = startIso ? new Date(startIso) : new Date(now.getTime() - DAY)
      const mine = sentRows.filter((r) => r.lead_id === lead.id)
      const lastAuto = mine.reduce<Date | null>((m, r) => (!m || r.created_at > m ? r.created_at : m), null)
      return {
        channel,
        customerStarted: customerAt !== null,
        optInStatus: contact?.opt_in_status ?? 'unknown',
        doNotDisturb: dnd > 0,
        leadStatus: lead.status,
        leadLost: lead.lost_at !== null,
        leadWon: lead.converted_at !== null,
        inWorkingHours: team.open,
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
      }
    },

    async outwardOpen() {
      return args.teamOpen ?? (await teamHoursNow(accountId, now)).open
    },

    async followUpTemplate(): Promise<TemplateChoice> {
      // Only WhatsApp has templates: on Instagram/Messenger outside 24 hours there is nothing to send, and the reason says so.
      if (channel !== 'whatsapp') return { ok: false, reason: hasReplyWindow(channel) ? outsideWindowReason(channel) : TEMPLATE_WHATSAPP_ONLY_REASON }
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

    async heldDraft() {
      const row = await prisma.leadAgentAction.findFirst({
        where: { account_id: accountId, lead_id: lead.id, action: 'draft_message', status: 'draft', day_key: today },
        select: { id: true, payload: true },
      })
      const p = (row?.payload ?? {}) as Record<string, unknown>
      if (!row || p.held !== 'outside_hours' || typeof p.text !== 'string') return null
      return { id: row.id, payload: p }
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
