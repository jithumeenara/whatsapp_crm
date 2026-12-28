/**
 * Settings and the action log. No next/server imports: the sweep that uses
 * this is started from server.ts.
 */
import { prisma } from '@/lib/db'
import { normalizeAssignMethod } from './routing'
import { normalizeDailyCap, normalizeMode, type AgentMode } from './modes'
import type { LogStatus } from './run'
import { decisionSettingsFromRow, type DecisionSettings } from './decisions/settings'

export interface AgentSettings {
  mode: AgentMode
  dailyCap: number
  template: string | null
  templateLanguage: string | null
  /** Who gets new leads: round_robin | least_busy | best_closer | specific | pool (see routing.ts). */
  assignMethod: string
  assignUserId: string | null
  /** "Ask the owner when stuck" (migration 218). Absent = off. */
  decisions?: DecisionSettings
}

export const OFF_SETTINGS: AgentSettings = { mode: 'off', dailyCap: 50, template: null, templateLanguage: null, assignMethod: 'round_robin', assignUserId: null }

export async function getAgentSettings(accountId: string): Promise<AgentSettings> {
  try {
    const row = await prisma.leadAgentSettings.findUnique({ where: { account_id: accountId } })
    if (!row) return OFF_SETTINGS
    return {
      mode: normalizeMode(row.mode),
      dailyCap: normalizeDailyCap(row.daily_send_cap),
      template: row.follow_up_template,
      templateLanguage: row.follow_up_template_language,
      assignMethod: normalizeAssignMethod(row.assign_method),
      assignUserId: row.assign_user_id,
      decisions: decisionSettingsFromRow(row as unknown as Record<string, unknown>),
    }
  } catch (err) {
    // A table that is not migrated yet means "off", never an error on every lead page.
    console.error('[lead-agent] could not read settings:', err instanceof Error ? err.message : err)
    return OFF_SETTINGS
  }
}

export function dedupeKeyFor(leadId: string | null, action: string, dayKey: string): string {
  return `${leadId ?? '-'}:${action}:${dayKey}`
}

/** Claims the log row for lead+action+day. null = somebody already did. */
export async function claimAction(a: {
  accountId: string
  leadId: string | null
  action: string
  status: LogStatus
  reason: string
  payload?: Record<string, unknown>
  dayKey: string
  /** Step 7d-1: an extra part of the dedupe key (one per customer message instead of one per day). */
  dedupe?: string
}): Promise<string | null> {
  try {
    const row = await prisma.leadAgentAction.create({
      data: {
        account_id: a.accountId,
        lead_id: a.leadId,
        action: a.action,
        status: a.status,
        reason: a.reason.slice(0, 600),
        payload: (a.payload ?? {}) as object,
        day_key: a.dayKey,
        dedupe_key: dedupeKeyFor(a.leadId, a.action, a.dayKey) + (a.dedupe ? `:${a.dedupe.slice(0, 80)}` : ''),
      },
      select: { id: true },
    })
    return row.id
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') return null
    throw err
  }
}

export async function finishAction(accountId: string, id: string, status: LogStatus, reason?: string, payload?: Record<string, unknown>): Promise<void> {
  await prisma.leadAgentAction.updateMany({
    where: { id, account_id: accountId },
    data: { status, ...(reason !== undefined ? { reason: reason.slice(0, 600) } : {}), ...(payload ? { payload: payload as object } : {}) },
  })
}

export interface Counters {
  qualified: number
  assigned: number
  followUps: number
  drafts: number
  sent: number
}

/** Today's numbers for the settings card. `since` is the start of the business day. */
export async function todaysCounters(accountId: string, since: Date): Promise<Counters> {
  const rows = await prisma.leadAgentAction.groupBy({
    by: ['action', 'status'],
    where: { account_id: accountId, created_at: { gte: since } },
    _count: { _all: true },
  })
  const n = (action: string, status?: string) =>
    rows.filter((r) => r.action === action && (!status || r.status === status)).reduce((s, r) => s + r._count._all, 0)
  return {
    qualified: n('qualify', 'done'),
    assigned: n('assign', 'done'),
    followUps: n('follow_up', 'done'),
    drafts: n('draft_message', 'draft') + n('draft_message', 'sent'),
    sent: n('send_message', 'sent'),
  }
}
