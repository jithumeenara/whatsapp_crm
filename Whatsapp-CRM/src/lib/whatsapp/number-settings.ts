/**
 * Per-number settings (migration 185): the team a new chat on this number
 * goes to (round robin) and the assistant's persona on this number.
 * Plain SQL, scoped by account, failing soft on a database without the
 * table (then nothing changes: no assignment, no persona).
 */

import { onConversationAssigned } from '@/lib/automations/assignment-trigger'
import { prisma } from '@/lib/db'

export interface NumberSettings {
  assign_mode: 'none' | 'round_robin'
  team_user_ids: string[]
  ai_persona: string | null
}
export const DEFAULT_NUMBER_SETTINGS: NumberSettings = { assign_mode: 'none', team_user_ids: [], ai_persona: null }
export const PERSONA_MAX = 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function numberSettings(accountId: string, configId: string): Promise<NumberSettings> {
  try {
    const rows = await prisma.$queryRaw<Array<{ assign_mode: string; team_user_ids: string[] | null; ai_persona: string | null }>>`
      SELECT assign_mode, team_user_ids::text[] AS team_user_ids, ai_persona FROM whatsapp_number_settings
      WHERE whatsapp_config_id = ${configId}::uuid AND account_id = ${accountId}::uuid`
    const r = rows[0]
    if (!r) return DEFAULT_NUMBER_SETTINGS
    return { assign_mode: r.assign_mode === 'round_robin' ? 'round_robin' : 'none', team_user_ids: (r.team_user_ids ?? []).filter((x) => UUID.test(x)), ai_persona: r.ai_persona }
  } catch {
    return DEFAULT_NUMBER_SETTINGS
  }
}

export async function saveNumberSettings(accountId: string, configId: string, s: NumberSettings): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO whatsapp_number_settings (whatsapp_config_id, account_id, assign_mode, team_user_ids, ai_persona, updated_at)
    VALUES (${configId}::uuid, ${accountId}::uuid, ${s.assign_mode}, ${s.team_user_ids}::uuid[], ${s.ai_persona}, now())
    ON CONFLICT (whatsapp_config_id) DO UPDATE SET assign_mode = EXCLUDED.assign_mode, team_user_ids = EXCLUDED.team_user_ids,
      ai_persona = EXCLUDED.ai_persona, updated_at = now()`
}

/**
 * A brand-new chat on this number: hand it to the next person of the
 * number's team, in turn. Only when nobody is assigned yet (conditional
 * update), and only to someone still in this workspace. Never throws.
 */
export async function assignByNumber(accountId: string, configId: string, conversationId: string): Promise<string | null> {
  try {
    const s = await numberSettings(accountId, configId)
    if (s.assign_mode !== 'round_robin' || s.team_user_ids.length === 0) return null
    const members = await prisma.profile.findMany({
      where: { account_id: accountId, user_id: { in: s.team_user_ids } },
      select: { user_id: true },
    })
    const team = s.team_user_ids.filter((id) => members.some((m) => m.user_id === id))
    if (team.length === 0) return null
    // Advance the pointer atomically, then pick from it.
    const rows = await prisma.$queryRaw<Array<{ idx: number }>>`
      UPDATE whatsapp_number_settings SET last_assigned_index = (last_assigned_index + 1) % ${team.length}::int
      WHERE whatsapp_config_id = ${configId}::uuid AND account_id = ${accountId}::uuid
      RETURNING last_assigned_index AS idx`
    const pick = team[Math.max(0, Number(rows[0]?.idx ?? 0)) % team.length]
    const n = await prisma.conversation.updateMany({
      where: { id: conversationId, account_id: accountId, assigned_agent_id: null },
      data: { assigned_agent_id: pick },
    })
    if (n.count > 0) onConversationAssigned({ accountId, conversationId, agentId: pick, previousAgentId: null })
    return n.count > 0 ? pick : null
  } catch (err) {
    console.warn('[number-settings] assign skipped:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The assistant's persona on the number this conversation is on, if one is set. */
export async function personaForConversation(accountId: string, conversationId: string): Promise<string | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ ai_persona: string | null }>>`
      SELECT s.ai_persona FROM conversations c
      JOIN whatsapp_number_settings s ON s.whatsapp_config_id = c.whatsapp_config_id AND s.account_id = c.account_id
      WHERE c.id = ${conversationId}::uuid AND c.account_id = ${accountId}::uuid`
    const p = rows[0]?.ai_persona?.trim()
    return p ? p.slice(0, PERSONA_MAX) : null
  } catch {
    return null
  }
}
