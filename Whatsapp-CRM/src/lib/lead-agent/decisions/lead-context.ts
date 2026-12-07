/**
 * Loads one lead with the chat it is about and the side-effect helpers of the
 * Lead AI agent (deps.ts), for the decisions that must send a message or
 * write to the lead. Every query carries account_id. No next/server imports.
 */
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { buildDeps, gatherFacts, LEAD_SELECT } from '../deps'
import { getAgentSettings } from '../store'
import { normalizeMode } from '../modes'

export async function loadLeadContext(accountId: string, leadId: string, opts: { actorUserId?: string; conversationId?: string | null; now?: Date } = {}) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, account_id: accountId }, select: LEAD_SELECT })
  if (!lead) return null
  const now = opts.now ?? new Date()
  const tz = await businessTimezone(accountId)
  const settings = await getAgentSettings(accountId)
  const { chat } = await gatherFacts(lead, accountId, now, tz, opts.conversationId ? { conversationId: opts.conversationId } : undefined)
  const deps = await buildDeps({ lead, settings, mode: normalizeMode(settings.mode), now, tz, chat, actorUserId: opts.actorUserId })
  return { lead, deps, chat, now, tz, settings }
}

export type LeadContext = NonNullable<Awaited<ReturnType<typeof loadLeadContext>>>
