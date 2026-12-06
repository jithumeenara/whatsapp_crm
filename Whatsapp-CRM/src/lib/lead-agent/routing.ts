/**
 * The lead routing method the workspace already chose, for the Lead AI
 * agent's "give this lead to someone" step.
 *
 * There is no account-wide routing setting: the method lives in the "Create
 * lead" automation step (assign_method / assign_to / team_user_ids). The agent
 * reads the most recently changed active one, so it hands out leads the way
 * the team set it up. Nothing set, or something unusable, means round robin.
 * Who is online and on shift is still decided by chooseAssignee.
 *
 * No next/server imports: this is reachable from the sweep started by server.ts.
 */
import { prisma } from '@/lib/db'

export type AgentRouting = {
  method: 'round_robin' | 'least_busy' | 'specific'
  userId?: string
  teamUserIds?: string[]
}

export const DEFAULT_ROUTING: AgentRouting = { method: 'round_robin' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One step's stored config -> a usable routing, or null (pool, unknown method, no valid person). Pure. */
export function routingFromConfig(config: unknown): AgentRouting | null {
  if (!config || typeof config !== 'object') return null
  const c = config as { assign_method?: unknown; assign_to?: unknown; team_user_ids?: unknown }
  // Older automations stored only assign_to ('pool' or a user id).
  const method = typeof c.assign_method === 'string'
    ? c.assign_method
    : typeof c.assign_to === 'string' && c.assign_to !== 'pool' ? 'specific' : 'pool'
  if (method === 'specific') {
    return typeof c.assign_to === 'string' && UUID.test(c.assign_to) ? { method: 'specific', userId: c.assign_to } : null
  }
  if (method !== 'round_robin' && method !== 'least_busy') return null
  const team = Array.isArray(c.team_user_ids) ? c.team_user_ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)) : []
  return { method, ...(team.length > 0 ? { teamUserIds: team } : {}) }
}

export async function configuredLeadRouting(accountId: string): Promise<AgentRouting> {
  try {
    const steps = await prisma.automationStep.findMany({
      where: { step_type: 'create_lead', automation: { account_id: accountId, is_active: true } },
      orderBy: { automation: { updated_at: 'desc' } },
      take: 10,
      select: { step_config: true },
    })
    for (const s of steps) {
      const r = routingFromConfig(s.step_config)
      if (r) return r
    }
  } catch (err) {
    console.error('[lead-agent] could not read the routing method:', err instanceof Error ? err.message : err)
  }
  return DEFAULT_ROUTING
}
