/**
 * "Who gets new leads" for the Lead AI agent: its own setting in Settings →
 * AI Agents → Lead AI → Mode & limits (lead_agent_settings.assign_method and
 * assign_user_id). Editing an automation never changes it.
 *
 *   round_robin  the team takes turns (the default)
 *   least_busy   the person with the fewest open chats
 *   best_closer  the person who wins most leads like this one (best-closer.ts)
 *   specific     one person, when they are an active member of THIS workspace;
 *                otherwise round robin
 *   pool         the agent assigns nobody: the lead stays in the pool
 *
 * Who is online and on shift is still decided by chooseAssignee.
 *
 * No next/server imports: this is reachable from the sweep started by server.ts.
 */
import { prisma } from '@/lib/db'

export const ASSIGN_METHODS = ['round_robin', 'least_busy', 'best_closer', 'specific', 'pool'] as const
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

/** The router could not choose with confidence: ask the owner instead of guessing. */
export type RouteDoubt = 'nobody_available' | 'chosen_person_away' | 'tie'

export interface RouteAgent {
  userId: string
  role: string
  online: boolean
  onShift: boolean
  openConversations: number
}

/**
 * Pure. Mirrors chooseAssignee's own rules for who is eligible (the team is the agents and supervisors, or everybody
 * when a business has only owners and admins; eligible = signed in and on shift) and says when the pick would be a guess:
 *  - nobody eligible;
 *  - "one person" is chosen but is offline or off shift;
 *  - "least busy" and two or more eligible people share the lowest load (a tie, with at least one open chat each).
 * Round robin takes turns by design, so it is never in doubt while somebody is eligible; best closer takes turns
 * when nobody stands out, so it too is only in doubt when nobody is available.
 */
export function routeDoubt(method: AssignMethod, namedUserId: string | undefined, agents: RouteAgent[]): RouteDoubt | null {
  if (method === 'pool') return null
  if (method === 'specific') {
    const named = agents.find((a) => a.userId === namedUserId)
    if (named && !(named.online && named.onShift)) return 'chosen_person_away'
    return null
  }
  const working = agents.filter((a) => a.role === 'agent' || a.role === 'supervisor')
  const team = working.length > 0 ? working : agents
  if (team.length === 0) return null
  const eligible = team.filter((a) => a.online && a.onShift)
  if (eligible.length === 0) return 'nobody_available'
  if (method === 'least_busy') {
    const min = Math.min(...eligible.map((a) => a.openConversations))
    if (min > 0 && eligible.filter((a) => a.openConversations === min).length > 1) return 'tie'
  }
  return null
}

export const DOUBT_TEXT: Record<RouteDoubt, string> = {
  nobody_available: 'Nobody on the team is online and on shift right now.',
  chosen_person_away: 'The person chosen in settings is offline or off shift.',
  tie: 'Two or more people are equally free.',
}
