/**
 * Reads and writes the per-business agent profile (layer 2 instructions).
 *
 * Every query carries account_id. Saving runs in one transaction: the row is
 * written, the version goes up by one when the training text changed, and a
 * snapshot of it is kept. A restore writes a NEW version from an old
 * snapshot; nothing is ever deleted.
 *
 * Alerts (on/off, channels, kinds) live on the same row but are not part of
 * a snapshot: going back to an older wording must not switch alerts on or off.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import {
  DEFAULT_PROFILE, normalizeProfile, profileFromRow, sameTraining, trainingSnapshot,
  type AgentKey, type AgentProfile,
} from './profile'

export interface StoredProfile {
  profile: AgentProfile
  /** 0 = never trained. */
  version: number
  updatedAt: Date
}

export interface VersionSummary {
  version: number
  createdAt: Date
  createdBy: string | null
  /** A one-line description for the history list. */
  summary: string
}

/** The normalized profile, or null when the business never saved one. */
export async function loadProfile(accountId: string, agentKey: AgentKey): Promise<AgentProfile | null> {
  const row = await prisma.aiAgentProfile.findUnique({
    where: { account_id_agent_key: { account_id: accountId, agent_key: agentKey } },
  })
  return row ? profileFromRow(row as unknown as Record<string, unknown>) : null
}

export async function loadStoredProfile(accountId: string, agentKey: AgentKey): Promise<StoredProfile | null> {
  const row = await prisma.aiAgentProfile.findUnique({
    where: { account_id_agent_key: { account_id: accountId, agent_key: agentKey } },
  })
  if (!row) return null
  return { profile: profileFromRow(row as unknown as Record<string, unknown>), version: row.version, updatedAt: row.updated_at }
}

function dataOf(p: AgentProfile) {
  return {
    industry: p.industry,
    tone: p.tone,
    reply_language: p.reply_language,
    instructions: p.instructions,
    qualification_questions: p.qualification_questions as unknown as Prisma.InputJsonValue,
    hot_rules: p.hot_rules as unknown as Prisma.InputJsonValue,
    focus_products: p.focus_products as unknown as Prisma.InputJsonValue,
    never_say: p.never_say as unknown as Prisma.InputJsonValue,
    alerts_enabled: p.alerts_enabled,
    alert_channels: p.alert_channels as unknown as Prisma.InputJsonValue,
    alert_on: p.alert_on as unknown as Prisma.InputJsonValue,
  }
}

/**
 * Saves a profile that has already been through normalizeProfile.
 * Returns the stored profile and its version.
 */
export async function saveProfile(args: {
  accountId: string
  agentKey: AgentKey
  userId: string
  profile: AgentProfile
}): Promise<StoredProfile> {
  const { accountId, agentKey, userId, profile } = args
  return prisma.$transaction(async (tx) => {
    const key = { account_id_agent_key: { account_id: accountId, agent_key: agentKey } }
    const existing = await tx.aiAgentProfile.findUnique({ where: key })
    const before = existing ? profileFromRow(existing as unknown as Record<string, unknown>) : DEFAULT_PROFILE
    const changed = !sameTraining(before, profile)
    const data = dataOf(profile)
    const row = await tx.aiAgentProfile.upsert({
      where: key,
      create: { account_id: accountId, agent_key: agentKey, ...data, version: changed ? 1 : 0, updated_by: userId },
      // The increment happens inside the row lock, so two saves at once get
      // two different version numbers.
      update: { ...data, ...(changed ? { version: { increment: 1 } } : {}), updated_by: userId },
    })
    if (changed) {
      await tx.aiAgentProfileVersion.create({
        data: {
          account_id: accountId,
          agent_key: agentKey,
          version: row.version,
          snapshot: trainingSnapshot(profile) as unknown as Prisma.InputJsonValue,
          created_by: userId,
        },
      })
    }
    return { profile: profileFromRow(row as unknown as Record<string, unknown>), version: row.version, updatedAt: row.updated_at }
  })
}

function describe(s: Record<string, unknown>): string {
  const n = (k: string) => (Array.isArray(s[k]) ? (s[k] as unknown[]).length : 0)
  const text = typeof s.instructions === 'string' ? s.instructions.length : 0
  const parts = [typeof s.tone === 'string' ? s.tone : 'friendly']
  if (n('hot_rules')) parts.push(`${n('hot_rules')} hot rules`)
  if (n('qualification_questions')) parts.push(`${n('qualification_questions')} questions`)
  if (text) parts.push(`${text} characters of notes`)
  return parts.join(', ')
}

/** Newest first. Never returns more than `limit` rows. */
export async function listVersions(accountId: string, agentKey: AgentKey, limit = 30): Promise<VersionSummary[]> {
  const rows = await prisma.aiAgentProfileVersion.findMany({
    where: { account_id: accountId, agent_key: agentKey },
    orderBy: { version: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
  })
  return rows.map((r) => ({
    version: r.version,
    createdAt: r.created_at,
    createdBy: r.created_by,
    summary: describe((r.snapshot && typeof r.snapshot === 'object' ? r.snapshot : {}) as Record<string, unknown>),
  }))
}

export type RestoreResult =
  | { ok: true; stored: StoredProfile }
  | { ok: false; reason: 'not_found' | 'damaged' }

/**
 * Writes an old snapshot back as a NEW version. Alerts keep their current
 * settings. Nothing is deleted.
 */
export async function restoreVersion(args: { accountId: string; agentKey: AgentKey; userId: string; version: number }): Promise<RestoreResult> {
  const { accountId, agentKey, userId, version } = args
  if (!Number.isInteger(version) || version < 1) return { ok: false, reason: 'not_found' }
  const snap = await prisma.aiAgentProfileVersion.findUnique({
    where: { account_id_agent_key_version: { account_id: accountId, agent_key: agentKey, version } },
  })
  if (!snap) return { ok: false, reason: 'not_found' }
  const current = (await loadProfile(accountId, agentKey)) ?? DEFAULT_PROFILE
  const merged = normalizeProfile((snap.snapshot ?? {}) as Record<string, unknown>, current)
  if (!merged.ok) return { ok: false, reason: 'damaged' }
  const stored = await saveProfile({ accountId, agentKey, userId, profile: merged.profile })
  return { ok: true, stored }
}
