/**
 * The Lead AI agent's sweep, started from server.ts every few minutes
 * (loaded on demand — no next/server in anything reachable from here).
 *
 * Only workspaces whose mode is not 'off' are looked at. Each run takes a
 * bounded batch of the leads the agent has looked at least recently
 * (leads.lead_agent_checked_at, never-checked first), and stamps every lead it
 * takes, so the same few leads can never starve the rest. Every action is
 * claimed in lead_agent_actions first, so a restart or a second server never
 * acts twice on the same lead and day.
 *
 * Work that reaches people — pushes to staff, the Telegram nudge, the morning
 * brief, drafting and sending to customers — happens only while the team's
 * working hours are open (no hours set = always open). Rating, assigning and
 * planning a follow-up are internal and go on at any hour.
 */
import { Prisma } from '@prisma/client'
import { winBackRound } from './win-back'
import { fakeReasons, flaggedAmong, loadFakeInput, recordFakeCheck } from './fake-lead'
import { prisma } from '@/lib/db'
import { withJobAudit } from '@/lib/audit/actors'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayKey } from '@/lib/audit/zoned'
import { minutesNowIn } from '@/lib/agents/working-hours'
import { teamHoursNow } from '@/lib/ai/team-hours'
import { capabilitiesOf, normalizeMode } from './modes'
import { buildDeps, gatherFacts, LEAD_SELECT } from './deps'
import { runLead } from './run'
import { checkStamp } from './reply-hour'
import { claimAction, getAgentSettings } from './store'
import type { DecisionSettings } from './decisions/settings'
import { refreshAccountPoints } from '@/lib/leads/lead-points-store'
import { remindOverdueFollowUps } from '@/lib/leads/promise-reminders'
import { scanCustomerPromises, scanStaffPromises } from '@/lib/leads/promise-words-store'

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

  const teamOpen = (await teamHoursNow(accountId, now)).open
  const cutoff = new Date(now.getTime() - COOLDOWN_HOURS * 3_600_000)

  const leads = await prisma.lead.findMany({
    where: {
      account_id: accountId,
      status: { not: 'closed' },
      converted_at: null,
      lost_at: null,
      is_hidden: false,
      ai_suggested: false,
      OR: [{ lead_agent_checked_at: null }, { lead_agent_checked_at: { lt: cutoff } }],
    },
    orderBy: [{ lead_agent_checked_at: { sort: 'asc', nulls: 'first' } }, { updated_at: 'asc' }],
    take: LEADS_PER_ACCOUNT,
    select: LEAD_SELECT,
  })

  let actions = 0
  let nudges = 0
  let processed = 0

  // Step 3: a follow-up past its time tells its owner, and a supervisor a day later
  // (working hours only; Suggest sends nothing). Before the lead loop: it is a few
  // queries, no AI, and the AI work below must not use up its time.
  {
    const r = await remindOverdueFollowUps({ accountId, now, tz, teamOpen, canAlert: capabilitiesOf(mode).writesInternally })
    actions += r.reminded + r.escalated
  }
  for (const lead of leads) {
    if (Date.now() - started > RUN_BUDGET_MS) break
    let recheckAt: Date | undefined
    try {
      // Step 7b: a lead that may be fake is not assigned or followed up. It waits for a person to look.
      if (await mayBeFake(accountId, lead, now)) { processed++; continue }
      const { facts, chat } = await gatherFacts(lead, accountId, now, tz)
      const deps = await buildDeps({ lead, settings, mode, now, tz, chat, teamOpen })
      const r = await runLead(mode, facts, deps)
      recheckAt = r.recheckAt
      processed++
      actions += r.logged.length
      nudges += r.logged.filter((l) => l.action === 'nudge').length
    } catch (err) {
      console.error(`[lead-agent] lead ${lead.id} failed:`, err instanceof Error ? err.message : err)
    } finally {
      // Looked at, whatever came of it: it goes to the back of the queue. Raw SQL so updated_at stays put.
      // A draft waiting for the customer's hour is looked at again by then (step 6e).
      await markChecked(accountId, lead.id, checkStamp(now, recheckAt, COOLDOWN_HOURS * 3_600_000)).catch((err) => console.error('[lead-agent] could not stamp the check:', err instanceof Error ? err.message : err))
    }
  }

  // Step 2: the 0-100 score for the leads list, and one "going quiet" alert per silence
  // (sent only inside working hours). Arithmetic only, no AI.
  if (Date.now() - started <= RUN_BUDGET_MS) {
    const r = await refreshAccountPoints({ accountId, now, tz, teamOpen })
    actions += r.warned
  }


  // Step 3B: a customer's own promise with a day ("I'll pay on Friday") becomes a follow-up for the lead's
  // owner (Suggest only logs it). A few small AI calls, only for messages that name a time.
  if (Date.now() - started <= RUN_BUDGET_MS) {
    const r = await scanCustomerPromises({ accountId, mode, now, tz })
    actions += r.made + r.suggested
  }
  // Step 3 part C: what a team member promised the customer becomes their own follow-up.
  if (Date.now() - started <= RUN_BUDGET_MS) {
    const r = await scanStaffPromises({ accountId, mode, now, tz })
    actions += r.made + r.suggested
  }

  // Step 7a: an offer for leads lost for the reasons it answers. Drafts only: a person approves each one.
  if (Date.now() - started <= RUN_BUDGET_MS) {
    actions += await winBackRound({ accountId, settings, mode, now, tz, timeLeft: () => Date.now() - started <= RUN_BUDGET_MS })
  }

  // "Ask the owner when stuck": new chats that may be leads (one cheap AI call each, once per chat, ever).
  if (settings.decisions?.enabled && settings.decisions.askNewChatLeads !== 'off') {
    try {
      const { scanNewChats } = await import('./decisions/make-lead')
      actions += await scanNewChats({ accountId, mode, settings: settings.decisions, now })
    } catch (err) {
      console.error('[lead-agent] new-chat scan failed:', err instanceof Error ? err.message : err)
    }
  }

  // 1b extra (3): one customer on two chats (same number typed on Instagram / website as their WhatsApp): ask "merge?".
  // At most 5 a day, sent with the quiet batch; nothing merges unless a person presses Merge.
  if (settings.decisions?.enabled && Date.now() - started <= RUN_BUDGET_MS) {
    const { scanSamePeople } = await import('./decisions/merge-ask')
    actions += await scanSamePeople({ accountId, settings: settings.decisions, now })
  }

  // Staff-facing messages wait for the team's working hours.
  if (capabilitiesOf(mode).writesInternally && teamOpen) {
    if (nudges > 0) await tellAdminsOnTelegram(accountId, now, `Lead AI agent: ${nudges} lead${nudges === 1 ? '' : 's'} need${nudges === 1 ? 's' : ''} attention. Open Leads in the CRM.`, 'tg_nudge', `${dayKey(now, tz)}-${Math.floor(minutesNowIn(tz, now) / 180)}`)
    actions += await dailyBrief(accountId, now, tz)
    // Step 7e: on Monday, last week's "what I learned" report to owners and admins (once a week).
    if (minutesNowIn(tz, now) >= BRIEF_FROM_MINUTE && Date.now() - started <= RUN_BUDGET_MS) {
      const { weeklyLearned } = await import('./weekly-learned')
      actions += await weeklyLearned(accountId, now, tz)
    }
  }
  // Step 5: a good lead left waiting by its owner: ask the business owner whether to move it (at most 3 a day).
  // Part of "Ask who gets a lead when unsure", so that one switch turns both off.
  if (capabilitiesOf(mode).writesInternally && teamOpen && settings.decisions?.enabled && settings.decisions.askAssignWhenUnsure && Date.now() - started <= RUN_BUDGET_MS) {
    actions += await askAboutStuckLeads(accountId, now, tz, settings.decisions)
  }
  // 1b extra (3/4): a big lead writing right now that nobody called today: ask "call now?" (at most 3 a day, team hours).
  if (capabilitiesOf(mode).writesInternally && teamOpen && settings.decisions?.enabled && Date.now() - started <= RUN_BUDGET_MS) {
    actions += await askAboutBigLeads(accountId, now, tz, settings.decisions)
  }
  return { leads: processed, actions }
}

/** Step 7b: checks the lead and saves the outcome. true = flagged, so Lead AI leaves it alone. Never throws. */
async function mayBeFake(accountId: string, lead: { id: string; contact_id: string | null }, now: Date): Promise<boolean> {
  // No contact: no number, name or email to judge by.
  if (!lead.contact_id) return false
  try {
    const input = await loadFakeInput(accountId, lead.id)
    return await recordFakeCheck(accountId, lead.id, fakeReasons(input), now)
  } catch (err) {
    console.error(`[lead-agent] fake check failed for ${lead.id}:`, err instanceof Error ? err.message : err)
    return false
  }
}

async function markChecked(accountId: string, leadId: string, now: Date): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    UPDATE leads SET lead_agent_checked_at = ${now.toISOString()}::timestamptz
    WHERE id = ${leadId}::uuid AND account_id = ${accountId}::uuid
  `)
}

async function tellAdminsOnTelegram(accountId: string, now: Date, text: string, action: string, slot: string): Promise<void> {
  const claimed = await claimAction({ accountId, leadId: null, action, status: 'done', reason: text, dayKey: slot }).catch(() => null)
  if (!claimed) return
  const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
  await sendTelegramAdminNotice(accountId, text, now)
}

/** The workspace's own currency, for a deal saved without one. */
async function accountCurrency(accountId: string): Promise<string> {
  try {
    const a = await prisma.account.findUnique({ where: { id: accountId }, select: { default_currency: true } })
    return a?.default_currency || 'USD'
  } catch (err) {
    console.error('[lead-agent] could not read the workspace currency:', err instanceof Error ? err.message : err)
    return 'USD'
  }
}

/** Looked for stuck leads at most this often per workspace (in memory: a restart only means one early look). */
const STUCK_SCAN_MS = 30 * 60_000
/** Stuck leads looked at per check (the best first): enough to step past ones already decided this week. */
const STUCK_LOOK_AT = 20
const lastStuckScan = new Map<string, number>()
// The big-lead scan reads the same at-risk rows: every 10 minutes is enough inside a 60-minute "writing now" window.
const BIG_SCAN_MS = 10 * 60_000
const lastBigScan = new Map<string, number>()

/** Big leads looked at per run (the best first). */
const BIG_LOOK_AT = 10
/** Read before skipping the ones already called or flagged, so those do not take the places. */
const BIG_READ_AT = 40

async function askAboutBigLeads(accountId: string, now: Date, tz: string, decisions: DecisionSettings): Promise<number> {
  const last = lastBigScan.get(accountId)
  if (last !== undefined && now.getTime() - last < BIG_SCAN_MS) return 0
  lastBigScan.set(accountId, now.getTime())
  try {
    const { loadAtRiskRows } = await import('./at-risk')
    const { calledSince, loadDealLines, pickBigLeads, raiseBigLead } = await import('./decisions/big-call')
    const currency = await accountCurrency(accountId)
    const leads = pickBigLeads(await loadAtRiskRows(accountId, now), await loadDealLines(accountId, now, currency), now, currency).slice(0, BIG_READ_AT)
    if (leads.length === 0) return 0
    const { localDate, zonedInstant } = await import('@/lib/agents/zoned-time')
    const today = localDate(tz, now)
    // Start of the business day; an unknown zone falls back to the last 24 hours.
    const dayStart = (today && zonedInstant(tz, today, '00:00')) || new Date(now.getTime() - 24 * 3_600_000)
    const [fake, called] = await Promise.all([flaggedAmong(accountId, leads.map((l) => l.id)), calledSince(accountId, leads, dayStart)])
    const owners = [...new Set(leads.map((l) => l.assignedTo).filter((x): x is string => !!x))]
    const profiles = owners.length ? await prisma.profile.findMany({ where: { account_id: accountId, user_id: { in: owners } }, select: { user_id: true, full_name: true } }) : []
    const nameOf = new Map(profiles.map((p) => [p.user_id, p.full_name ?? '']))
    let asked = 0
    for (const l of leads.filter((x) => !fake.has(x.id) && !called.has(x.id)).slice(0, BIG_LOOK_AT)) {
      const r = await raiseBigLead({ accountId, lead: l, ownerName: l.assignedTo ? nameOf.get(l.assignedTo) ?? null : null, dayKey: dayKey(now, tz), dayStart, settings: decisions, now })
      if (r === 'asked' || r === 'queued') asked++
      if (r === 'capped') break
    }
    return asked
  } catch (err) {
    console.error('[lead-agent] big-lead check failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

async function askAboutStuckLeads(accountId: string, now: Date, tz: string, decisions: DecisionSettings): Promise<number> {
  const last = lastStuckScan.get(accountId)
  if (last !== undefined && now.getTime() - last < STUCK_SCAN_MS) return 0
  lastStuckScan.set(accountId, now.getTime())
  try {
    const { loadAtRiskRows, pickAtRisk, stuckCandidates } = await import('./at-risk')
    const { raiseStuckLead, MAX_STUCK_ASKS_PER_DAY } = await import('./decisions/raise')
    const settings = await prisma.leadSettings.findUnique({ where: { account_id: accountId }, select: { sla_warn_hours: true } })
    // Not cut to three first: a lead already decided this week is skipped ('open') and must not take a place.
    const leads = stuckCandidates(pickAtRisk(await loadAtRiskRows(accountId, now), now, settings?.sla_warn_hours ?? 24, await accountCurrency(accountId))).slice(0, STUCK_LOOK_AT)
    if (leads.length === 0) return 0
    // Step 7b: no question about a lead that may be fake.
    const fake = await flaggedAmong(accountId, leads.map((l) => l.id))
    const owners = [...new Set(leads.map((l) => l.assignedTo).filter((x): x is string => !!x))]
    const profiles = await prisma.profile.findMany({ where: { account_id: accountId, user_id: { in: owners } }, select: { user_id: true, full_name: true } })
    const nameOf = new Map(profiles.map((p) => [p.user_id, (p.full_name ?? '').trim().split(/\s+/)[0] || 'its owner']))
    let asked = 0
    for (const l of leads) {
      if (!l.assignedTo || fake.has(l.id)) continue
      const r = await raiseStuckLead({
        accountId, lead: { id: l.id, contact_id: l.contactId, source: l.source }, ownerId: l.assignedTo, ownerName: nameOf.get(l.assignedTo) ?? 'its owner',
        customerName: l.name, waitingHours: l.waitingHours ?? 0, score: l.points, conversationId: l.conversationId,
        dayKey: dayKey(now, tz), settings: decisions, now,
      })
      if (r === 'asked' || r === 'queued') asked++
      if (r === 'capped' || asked >= MAX_STUCK_ASKS_PER_DAY) break
    }
    return asked
  } catch (err) {
    console.error('[lead-agent] stuck-lead check failed:', err instanceof Error ? err.message : err)
    return 0
  }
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
  const counts = [
    `${unassigned} lead${unassigned === 1 ? '' : 's'} without an owner`,
    `${cold} going cold`,
    `${dueToday} follow-up${dueToday === 1 ? '' : 's'} due today`,
    `${drafts} message draft${drafts === 1 ? '' : 's'} waiting for approval`,
  ]
  // Step 5: the good leads slipping today and what their open deals are worth. A failure leaves the counts.
  let risk: string[] = []
  try {
    const { atRiskLines, loadAtRiskRows, pickAtRisk } = await import('./at-risk')
    risk = atRiskLines(pickAtRisk(await loadAtRiskRows(accountId, now), now, warn, await accountCurrency(accountId)))
  } catch (err) {
    console.error('[lead-agent] money-at-risk lines failed:', err instanceof Error ? err.message : err)
  }
  const lines = ['Lead AI agent, morning summary:', ...counts, ...(risk.length > 0 ? ['', ...risk] : [])]
  const text = lines.join('\n')
  const { sendPushToUser } = await import('@/lib/push')
  const people = await prisma.profile.findMany({
    where: { account_id: accountId, account_role: { in: ['owner', 'admin', 'supervisor'] } },
    select: { user_id: true },
  })
  await Promise.all(people.map((p) => sendPushToUser(p.user_id, { title: 'Leads: morning summary', body: [...(risk[0] ? [risk[0]] : []), ...counts].join(', ').slice(0, 180), tag: 'lead-agent-brief', data: { url: '/leads' } }).catch(() => {})))
  // The bell too, so the summary is still there after the push is gone. Telegram and push are sent above.
  const { notifyMember } = await import('@/lib/notifications/notify-member')
  await Promise.all(people.map((p) => notifyMember({
    accountId, userId: p.user_id, kind: 'reminder', title: 'Leads: morning summary',
    body: [...(risk[0] ? [risk[0]] : []), ...counts, ...risk.slice(1).filter((v) => !v.startsWith('• '))].join(', '),
    fields: risk.filter((v) => v.startsWith('• ')).map((v) => ({ label: 'Lead', value: v.slice(2) })),
    link: '/leads', dedupeKey: `lead-brief:${day}`, skipTelegram: true, skipPush: true, now,
  })))
  const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
  await sendTelegramAdminNotice(accountId, text, now)
  return 1
}
