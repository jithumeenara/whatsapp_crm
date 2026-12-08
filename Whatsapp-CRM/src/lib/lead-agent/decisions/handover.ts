/**
 * Handing a lead to a person after a decision: the assignment (atomic, only
 * while the lead is still unassigned), a brief for them, and — when the
 * business allows it and the chat's rules allow it — one fixed-wording
 * message to the customer in their own language.
 *
 * Never throws for the parts after the assignment: a brief or customer
 * message that fails must not undo an assignment that happened.
 * No next/server imports.
 */
import { prisma } from '@/lib/db'
import { recordAssignment } from '@/lib/agents/assign'
import { claimIfUnassigned } from '@/lib/leads/claim'
import { assignedAlertKey } from '@/lib/notifications/member-alerts'
import { isAssignableMember } from '../routing'
import { firstNameOf } from '../deps'
import { briefFor } from './ai-calls'
import { loadLeadContext, type LeadContext } from './lead-context'
import { detectHandoverLanguage, handoverMessage } from './text'
import { textSendBlock } from './send-rules'
import { sendBriefToAgent } from './brief-send'

export interface HandoverResult {
  assigned: boolean
  /** The agent's first name, when assigned. */
  name: string
  /** A fixed-wording message went to the customer. */
  customerMessaged: boolean
  note: string
}

export async function handOverLead(args: {
  accountId: string
  leadId: string
  toUserId: string
  /** The person who decided; null when the sweep did. */
  decidedBy: string | null
  /** Send the customer the fixed "<name> will help you" message (settings: handover_customer_message). */
  tellCustomer: boolean
  conversationId?: string | null
  now?: Date
}): Promise<HandoverResult> {
  const now = args.now ?? new Date()
  const none = (note: string): HandoverResult => ({ assigned: false, name: '', customerMessaged: false, note })
  if (!(await isAssignableMember(args.accountId, args.toUserId))) return none('That person can no longer take leads.')
  const profile = await prisma.profile.findFirst({ where: { account_id: args.accountId, user_id: args.toUserId }, select: { full_name: true } })
  const name = firstNameOf(profile?.full_name) ?? 'A colleague'

  const claimed = await claimIfUnassigned({ accountId: args.accountId, leadId: args.leadId, userId: args.toUserId, how: 'after an owner decision', keepUpdatedAt: true })
  if (!claimed) return none('The lead already has an owner, so nothing was changed.')
  const eventId = await recordAssignment({
    accountId: args.accountId, recordType: 'lead', recordId: args.leadId, previousUserId: null, newUserId: args.toUserId,
    actorUserId: args.decidedBy, source: 'lead_agent', method: 'decision', reason: `${name} was chosen after the owner was asked`,
  })

  let customerMessaged = false
  try {
    const ctx = await loadLeadContext(args.accountId, args.leadId, { actorUserId: args.decidedBy ?? args.toUserId, conversationId: args.conversationId ?? null, now })
    if (ctx) {
      await ctx.deps.timeline('Agent assigned this lead', `After an owner decision, it went to ${name}.`).catch(() => {})
      await tellAgent(ctx, args.accountId, args.leadId, args.toUserId, now, eventId)
      if (args.tellCustomer) customerMessaged = await tellCustomer(ctx, name)
    }
  } catch (err) {
    console.error('[lead-decisions] hand-over follow-up failed:', err instanceof Error ? err.message : err)
  }
  return { assigned: true, name, customerMessaged, note: customerMessaged ? `Assigned to ${name}. The customer was told.` : `Assigned to ${name}.` }
}

async function tellAgent(ctx: LeadContext, accountId: string, leadId: string, userId: string, now: Date, eventId: string | null | undefined): Promise<void> {
  try {
    const brief = await briefFor({ accountId, rows: ctx.chat.rows, conversationId: ctx.chat.conversationId, now })
    const first = firstNameOf(
      ctx.lead.contact_id ? (await prisma.contact.findFirst({ where: { id: ctx.lead.contact_id, account_id: accountId }, select: { name: true } }))?.name : null,
    )
    // One message to the agent: their own Telegram + bell + push through notifyMember.
    const { notifyMember } = await import('@/lib/notifications/notify-member')
    const told = await notifyMember({
      accountId, userId, kind: 'lead_assigned',
      title: 'A lead was handed to you',
      body: (brief.lines[0] ?? `${first ?? 'A customer'} is waiting.`).slice(0, 160),
      fields: brief.lines.slice(1, 4).map((l, i) => ({ label: String(i + 2), value: l })),
      link: `/leads/${leadId}`, leadId, conversationId: ctx.chat.conversationId,
      dedupeKey: assignedAlertKey(leadId, eventId),
    })
    // The older Admin Chat brief is only for "no Telegram linked" or "no bot": not for a member who muted
    // this alert or is in quiet hours (their choice), and not for a duplicate that was skipped.
    const noTelegramRoute = told.telegram === 'not_linked' || (told.stored && told.telegram === 'skipped')
    if (noTelegramRoute) {
      await sendBriefToAgent({ accountId, userId, leadId, conversationId: ctx.chat.conversationId, customerName: first, lines: brief.lines, now })
    }
  } catch (err) {
    console.error('[lead-decisions] could not brief the agent:', err instanceof Error ? err.message : err)
  }
}

/** The fixed message, in the customer's language, only when the chat's own rules allow a text. */
async function tellCustomer(ctx: LeadContext, agentName: string): Promise<boolean> {
  try {
    const facts = await ctx.deps.sendFacts('text')
    if (textSendBlock(facts)) return false
    const customerLines = ctx.chat.rows.filter((r) => r.sender_type === 'customer').slice(0, 8).map((r) => r.content_text ?? r.transcript ?? '')
    await ctx.deps.send('text', handoverMessage(detectHandoverLanguage(customerLines), agentName))
    return true
  } catch (err) {
    console.error('[lead-decisions] could not tell the customer:', err instanceof Error ? err.message : err)
    return false
  }
}
