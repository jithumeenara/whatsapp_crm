/**
 * The Lead AI agent's sweep, started from server.ts every few minutes
 * (loaded on demand — no next/server in anything reachable from here).
 *
 * Only workspaces whose mode is not 'off' are looked at. Each run takes a
 * bounded batch of the leads that have waited longest since the agent last
 * touched them; every action is claimed in lead_agent_actions first, so a
 * restart or a second server never acts twice on the same lead and day.
 */
import { prisma } from '@/lib/db'
import { withJobAudit } from '@/lib/audit/actors'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayKey } from '@/lib/audit/zoned'
import { minutesNowIn } from '@/lib/agents/working-hours'
import { capabilitiesOf, normalizeMode } from './modes'
import { buildDeps, gatherFacts, LEAD_SELECT } from './deps'
import { runLead } from './run'
import { claimAction, getAgentSettings } from './store'

export const ACCOUNTS_PER_RUN = 20
export const LEADS_PER_ACCOUNT = 25
export const COOLDOWN_HOURS = 3
export const RUN_BUDGET_MS = 50_000
/** The daily brief goes out after this local time. */
export const BRIEF_FROM_MINUTE = 9 * 60

export interface SweepResult {
  accounts: number
  leads: number
  actions: number
}

export async function sweepLeadAgent(now: Date = new Date()): Promise<SweepResult> {
  return withJobAudit('lead-agent', () => run(now), (r) => r.actions)
}

async function run(now: Date): Promise<SweepResult> {
  const result: SweepResult = { accounts: 0, leads: 0, actions: 0 }
  const started = Date.now()
  const rows = await prisma.leadAgentSettings.findMany({
    where: { mode: { in: ['suggest', 'assist', 'autopilot'] } },
    select: { account_id: true },
    orderBy: { updated_at: 'asc' },
    take: ACCOUNTS_PER_RUN,
  })
  for (const { account_id } of rows) {
    if (Date.now() - started > RUN_BUDGET_MS) break
    try {
      const r = await sweepAccount(account_id, now, started)
      result.accounts++
      result.leads += r.leads
      result.actions += r.actions
    } catch (err) {
      console.error(`[lead-agent] ${account_id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return result
}

export async function sweepAccount(accountId: string, now: Date, started = Date.now()): Promise<{ leads: number; actions: number }> {
  const settings = await getAgentSettings(accountId)
  const mode = normalizeMode(settings.mode)
  if (mode === 'off') return { leads: 0, actions: 0 }
  const tz = await businessTimezone(accountId)

  const recent = await prisma.leadAgentAction.findMany({
    where: { account_id: accountId, lead_id: { not: null }, created_at: { gte: new Date(now.getTime() - COOLDOWN_HOURS * 3_600_000) } },
    select: { lead_id: true },
    distinct: ['lead_id'],
    take: 5000,
  })
  const skipIds = recent.map((r) => r.lead_id!).filter(Boolean)

  const leads = await prisma.lead.findMany({
    where: {
      account_id: accountId,
      status: { not: 'closed' },
      converted_at: null,
      lost_at: null,
      is_hidden: false,
      ai_suggested: false,
      ...(skipIds.length ? { id: { notIn: skipIds } } : {}),
    },
    orderBy: { updated_at: 'asc' },
    take: LEADS_PER_ACCOUNT,
    select: LEAD_SELECT,
  })

  let actions = 0
  let nudges = 0
  let processed = 0
  for (const lead of leads) {
    if (Date.now() - started > RUN_BUDGET_MS) break
    try {
      const { facts, chat } = await gatherFacts(lead, accountId, now, tz)
      const deps = await buildDeps({ lead, settings, mode, now, tz, chat })
      const r = await runLead(mode, facts, deps)
      processed++
      actions += r.logged.length
      nudges += r.logged.filter((l) => l.action === 'nudge').length
    } catch (err) {
      console.error(`[lead-agent] lead ${lead.id} failed:`, err instanceof Error ? err.message : err)
    }
  }

  if (capabilitiesOf(mode).writesInternally) {
    if (nudges > 0) await tellAdminsOnTelegram(accountId, now, `Lead AI agent: ${nudges} lead${nudges === 1 ? '' : 's'} need${nudges === 1 ? 's' : ''} attention. Open Leads in the CRM.`, 'tg_nudge', `${dayKey(now, tz)}-${Math.floor(minutesNowIn(tz, now) / 180)}`)
    actions += await dailyBrief(accountId, now, tz)
  }
  return { leads: processed, actions }
}

async function tellAdminsOnTelegram(accountId: string, now: Date, text: string, action: string, slot: string): Promise<void> {
  const claimed = await claimAction({ accountId, leadId: null, action, status: 'done', reason: text, dayKey: slot }).catch(() => null)
  if (!claimed) return
  const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
  await sendTelegramAdminNotice(accountId, text, now)
}

/** One short morning summary for owners, admins and supervisors. */
async function dailyBrief(accountId: string, now: Date, tz: string): Promise<number> {
  if (minutesNowIn(tz, now) < BRIEF_FROM_MINUTE) return 0
  const day = dayKey(now, tz)
  const settings = await prisma.leadSettings.findUnique({ where: { account_id: accountId }, select: { sla_warn_hours: true } })
  const warn = settings?.sla_warn_hours ?? 24
  const claimed = await claimAction({ accountId, leadId: null, action: 'daily_brief', status: 'done', reason: 'Morning summary', dayKey: day })
  if (!claimed) return 0

  const open = { account_id: accountId, status: { not: 'closed' }, converted_at: null, lost_at: null, is_hidden: false, ai_suggested: false }
  const [unassigned, cold, drafts, dueToday] = await Promise.all([
    prisma.lead.count({ where: { ...open, assigned_to: null } }),
    warn > 0 ? prisma.lead.count({ where: { ...open, updated_at: { lt: new Date(now.getTime() - warn * 3_600_000) } } }) : 0,
    prisma.leadAgentAction.count({ where: { account_id: accountId, status: 'draft' } }),
    prisma.followUp.count({ where: { account_id: accountId, status: 'pending', due_at: { lt: new Date(now.getTime() + 12 * 3_600_000) } } }),
  ])
  const lines = [
    `Lead AI agent, morning summary:`,
    `${unassigned} lead${unassigned === 1 ? '' : 's'} without an owner`,
    `${cold} going cold`,
    `${dueToday} follow-up${dueToday === 1 ? '' : 's'} due today`,
    `${drafts} message draft${drafts === 1 ? '' : 's'} waiting for approval`,
  ]
  const text = lines.join('\n')
  const { sendPushToUser } = await import('@/lib/push')
  const people = await prisma.profile.findMany({
    where: { account_id: accountId, account_role: { in: ['owner', 'admin', 'supervisor'] } },
    select: { user_id: true },
  })
  await Promise.all(people.map((p) => sendPushToUser(p.user_id, { title: 'Leads: morning summary', body: lines.slice(1).join(', ').slice(0, 180), tag: 'lead-agent-brief', data: { url: '/leads' } }).catch(() => {})))
  const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
  await sendTelegramAdminNotice(accountId, text, now)
  return 1
}
