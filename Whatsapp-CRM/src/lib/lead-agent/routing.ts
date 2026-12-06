/**
 * "Who gets new leads" for the Lead AI agent: its own setting in Settings →
 * AI Agents → Lead AI → Mode & limits (lead_agent_settings.assign_method and
 * assign_user_id). Editing an automation never changes it.
 *
 *   round_robin  the team takes turns (the default)
 *   least_busy   the person with the fewest open chats
 *   specific     one person, when they are an active member of THIS workspace;
 *                otherwise round robin
 *   pool         the agent assigns nobody: the lead stays in the pool
 *
 * Who is online and on shift is still decided by chooseAssignee.
 *
 * No next/server imports: this is reachable from the sweep started by server.ts.
 */
import { prisma } from '@/lib/db'

export const ASSIGN_METHODS = ['round_robin', 'least_busy', 'specific', 'pool'] as const
export type AssignMethod = (typeof ASSIGN_METHODS)[number]

export interface AgentRouting {
  method: AssignMethod
  userId?: string
}

export const DEFAULT_ASSIGN_METHOD: AssignMethod = 'round_robin'

/** Roles that can reply: a viewer never gets work. Same list the other routing uses (findAgents). */
export const ASSIGNABLE_ROLES = ['owner', 'supervisor', 'admin', 'agent'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Anything not on the list is round robin. Pure. */
export function normalizeAssignMethod(value: unknown): AssignMethod {
  return (ASSIGN_METHODS as readonly string[]).includes(value as string) ? (value as AssignMethod) : DEFAULT_ASSIGN_METHOD
}

/** True when this person can take leads in this workspace now (a removed member sits in a holding account, so fails). */
export async function isAssignableMember(accountId: string, userId: string): Promise<boolean> {
  if (!UUID.test(userId)) return false
  const row = await prisma.profile.findFirst({
    where: { account_id: accountId, user_id: userId, account_role: { in: [...ASSIGNABLE_ROLES] } },
    select: { user_id: true },
  })
  return row !== null
}

export async function leadRouting(accountId: string, setting: { assignMethod?: string | null; assignUserId?: string | null }): Promise<AgentRouting> {
  const method = normalizeAssignMethod(setting.assignMethod)
  if (method !== 'specific') return { method }
  try {
    if (setting.assignUserId && (await isAssignableMember(accountId, setting.assignUserId))) {
      return { method: 'specific', userId: setting.assignUserId }
    }
  } catch (err) {
    console.error('[lead-agent] could not check the chosen person:', err instanceof Error ? err.message : err)
  }
  return { method: DEFAULT_ASSIGN_METHOD }
}
