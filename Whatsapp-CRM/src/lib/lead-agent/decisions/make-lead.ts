/**
 * "Is this new chat a lead?" — the scan, the thresholds, and the lead the
 * answer creates. The thresholds are one pure function (tested on its own).
 * No next/server imports (the lead-agent sweep started by server.ts calls
 * scanNewChats).
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { emitToAccount } from '@/lib/socket'
import { leadOrigin } from '@/lib/leads/origin'
import { firstNameOf } from '../deps'
import { AGENT_CHANNELS, channelLabel, normalizeChannel } from '../channels'
import { capabilitiesOf, type AgentMode } from '../modes'
import { classifyEnquiry, type EnquiryVerdict } from './ai-calls'
import { cleanLine } from './text'
import type { AskNewChat, DecisionSettings } from './settings'
import { insertDecision } from './store'
import { decideIfLearned } from './learn'
import { withSnooze } from './ask'
import type { DecisionOption } from './contract'

const DAY = 86_400_000
export const SCAN_PER_RUN = 8
export const MIN_CUSTOMER_MESSAGES = 2
export const ASK_FROM = 30
export const AUTO_FROM = 75

export type MakeLeadAction = 'skip' | 'ask' | 'auto'

/**
 * How likely it is that this is an enquiry, 0-100: a "yes" counts as its confidence, a "no" as the rest, and
 * "unsure" is always worth a question (never below the ask line, never above the auto line).
 */
export function likelihood(v: Pick<EnquiryVerdict, 'isEnquiry' | 'confidence'>): number {
  if (v.isEnquiry === 'yes') return v.confidence
  if (v.isEnquiry === 'no') return 100 - v.confidence
  return Math.min(AUTO_FROM - 1, Math.max(ASK_FROM, v.confidence))
}

/**
 * ask: ask when unsure (30-75) or when the AI says yes. auto_confident: create the lead itself at 75 or more (Assist or
 * Autopilot only — Suggest never writes a lead), ask between 30 and 75. Under 30: nothing.
 */
export function makeLeadAction(setting: AskNewChat, mode: AgentMode, v: Pick<EnquiryVerdict, 'isEnquiry' | 'confidence'>): MakeLeadAction {
  if (setting === 'off') return 'skip'
  const p = likelihood(v)
  if (p < ASK_FROM) return 'skip'
  if (setting === 'auto_confident' && v.isEnquiry === 'yes' && p >= AUTO_FROM && capabilitiesOf(mode).writesInternally) return 'auto'
  return 'ask'
}

export const makeLeadOptions = (aiSaysYes: boolean): DecisionOption[] => withSnooze([
  { key: 'make_lead', label: 'Make it a lead', ...(aiSaysYes ? { recommended: true, why: 'The AI thinks this is an enquiry' } : {}) },
  { key: 'not_lead', label: 'Not a lead' },
  { key: 'write_reply', label: 'Write a reply' },
])

/**
 * The lead a "yes" creates, in the pool. One lead per contact, ever: the check and the insert run in one transaction
 * under a lock on the contact, so two answers (or an answer and another path that also locks) cannot make two. A contact
 * that already has a lead (open or closed: closed ones belong to the "returning enquiry" feature) gets no new one.
 * `approvedBy` is the first name of the person who said yes; without it the AI itself made the lead.
 */
export async function createLeadFromChat(args: { accountId: string; contactId: string; conversationId: string | null; userId: string; why: string; approvedBy?: string; activityTitle?: string }): Promise<{ id: string; created: boolean }> {
  const [contact, conv] = await Promise.all([
    prisma.contact.findFirst({ where: { id: args.contactId, account_id: args.accountId }, select: { name: true, user_id: true } }),
    args.conversationId ? prisma.conversation.findFirst({ where: { id: args.conversationId, account_id: args.accountId }, select: { channel: true } }) : null,
  ])
  if (!contact) throw new Error('contact not found in this workspace')
  const channel = normalizeChannel(conv?.channel)
  const origin = await leadOrigin({ accountId: args.accountId, contactId: args.contactId, conversationId: args.conversationId })
  const name = firstNameOf(contact.name)
  const title = name ? `${name} — ${channelLabel(channel)} enquiry` : `${channelLabel(channel)} enquiry`
  const activityTitle = args.activityTitle ?? (args.approvedBy ? `Created by Lead AI after ${args.approvedBy} approved` : 'Created by Lead AI (it was sure this is an enquiry)')

  const made = await prisma.$transaction(async (tx) => {
    // Serialises every create for this contact in this workspace; released when the transaction ends.
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`lead-for-contact:${args.accountId}:${args.contactId}`}))`)
    const existing = await tx.lead.findFirst({ where: { account_id: args.accountId, contact_id: args.contactId }, select: { id: true } })
    if (existing) return { id: existing.id, created: false as const, row: null }
    const lead = await tx.lead.create({
      data: {
        account_id: args.accountId,
        user_id: contact.user_id ?? args.userId,
        contact_id: args.contactId,
        title,
        source: channel,
        status: 'new',
        whatsapp_config_id: origin.whatsapp_config_id,
        ad_id: origin.ad_id,
      },
    })
    await tx.leadActivity.create({
      data: { account_id: args.accountId, lead_id: lead.id, contact_id: args.contactId, type: 'created', title: activityTitle, description: args.why.slice(0, 500) },
    })
    return { id: lead.id, created: true as const, row: lead }
  })
  if (made.row) emitToAccount(args.accountId, 'lead', { eventType: 'INSERT', new: made.row, old: {} })
  return { id: made.id, created: made.created }
}

export interface ScanDeps {
  classify: typeof classifyEnquiry
  /** The user a lead made by the agent itself is recorded under (the workspace owner). */
  ownerUserId(accountId: string): Promise<string | null>
}

const defaultDeps: ScanDeps = {
  classify: classifyEnquiry,
  async ownerUserId(accountId) {
    const p = await prisma.profile.findFirst({ where: { account_id: accountId, account_role: 'owner' }, select: { user_id: true }, orderBy: { created_at: 'asc' } })
    return p?.user_id ?? null
  },
}

/**
 * New chats from the last 24 hours with at least two customer messages and no lead for the contact, one cheap classify
 * call each — and only ever once per conversation (the decision row, even a "skipped" one, is the memory).
 * Returns how many decisions or leads it made.
 */
export async function scanNewChats(args: { accountId: string; mode: AgentMode; settings: DecisionSettings; now: Date }, deps: ScanDeps = defaultDeps): Promise<number> {
  const { accountId, settings, now } = args
  if (!settings.enabled || settings.askNewChatLeads === 'off' || args.mode === 'off') return 0
  const since = new Date(now.getTime() - DAY)
  // Chats where the customer wrote recently, newest first. Contacts that already have a lead are left out.
  const convs = await prisma.conversation.findMany({
    where: {
      account_id: accountId,
      channel: { in: [...AGENT_CHANNELS] },
      messages: { some: { sender_type: 'customer', created_at: { gte: since }, deleted_at: null } },
      contact: { is: { leads: { none: {} } } },
    },
    orderBy: { last_message_at: { sort: 'desc', nulls: 'last' } },
    select: { id: true, contact_id: true, channel: true },
    take: 60,
  })
  if (convs.length === 0) return 0
  const known = await prisma.leadAgentDecision.findMany({
    where: { account_id: accountId, dedupe_key: { in: convs.map((c) => `make_lead:${c.id}`) } },
    select: { dedupe_key: true },
  })
  const done = new Set(known.map((k) => k.dedupe_key))
  let made = 0
  let classified = 0
  for (const c of convs) {
    if (classified >= SCAN_PER_RUN) break
    if (done.has(`make_lead:${c.id}`)) continue
    // One chat failing (a database blip, a bad row) must not stop the rest, nor be recorded as done.
    try {
    const rows = await prisma.message.findMany({
      where: { conversation_id: c.id, sender_type: { in: ['customer', 'agent', 'bot'] }, deleted_at: null },
      orderBy: { created_at: 'desc' },
      take: 30,
      select: { sender_type: true, content_text: true, transcript: true, content_type: true, media_filename: true, created_at: true },
    })
    if (rows.filter((r) => r.sender_type === 'customer').length < MIN_CUSTOMER_MESSAGES) continue
    classified++
    const out = await deps.classify({ accountId, rows, conversationId: c.id, now })
    // Budget used up or the AI is down: nothing is recorded, so a later round tries again.
    if (!out.ok) {
      if (out.reason === 'budget' || out.reason === 'no_ai') break
      continue
    }
    const verdict = out.value
    const action = makeLeadAction(settings.askNewChatLeads, args.mode, verdict)
    const contact = await prisma.contact.findFirst({ where: { id: c.contact_id, account_id: accountId }, select: { name: true } })
    const name = firstNameOf(contact?.name) ?? 'New chat'
    const channel = channelLabel(normalizeChannel(c.channel))
    const question = {
      headline: `${name} wrote on ${channel}: is this a lead?`,
      fields: [
        { label: 'Customer', value: name },
        { label: 'Channel', value: channel },
        { label: 'AI says', value: `${verdict.isEnquiry} (${verdict.confidence}%)${verdict.why ? ` — ${verdict.why}` : ''}` },
      ].map((f) => ({ label: f.label, value: cleanLine(f.value, 160) })),
      options: makeLeadOptions(verdict.isEnquiry === 'yes'),
    }
    const base = { accountId, kind: 'make_lead' as const, urgent: false, leadId: null, conversationId: c.id, contactId: c.contact_id, question, recommendation: { verdict: verdict.isEnquiry, confidence: verdict.confidence }, dedupeKey: `make_lead:${c.id}` }
    if (action === 'skip') {
      await insertDecision({ ...base, status: 'cancelled', answer: { option: 'skipped', note: `The AI judged this not worth asking about (${verdict.isEnquiry}, ${verdict.confidence}%).` } })
    } else if (action === 'auto') {
      const owner = await deps.ownerUserId(accountId)
      if (!owner) continue
      // The lead first, the record after: a failure here leaves no record, so the chat is looked at again next round.
      await createLeadFromChat({ accountId, contactId: c.contact_id, conversationId: c.id, userId: owner, why: `The AI was ${verdict.confidence}% sure this chat is a sales enquiry. ${verdict.why}` })
      await insertDecision({ ...base, status: 'cancelled', answer: { option: 'auto_created', note: 'The AI was sure this was an enquiry, so it made the lead itself.' } })
      made++
    } else {
      const row = await insertDecision(base)
      if (row) {
        made++
        // Allowed to decide these itself (learn.ts): answered at once with its own suggestion, the owners told.
        await decideIfLearned(row, now)
      }
    }
    } catch (err) {
      console.error('[lead-decisions] could not look at a new chat:', err instanceof Error ? err.message : err)
    }
  }
  return made
}
