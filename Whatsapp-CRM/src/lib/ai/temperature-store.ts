/**
 * Lead temperature in the database (migration 237): the switch
 * (ai_configs.temperature_settings) and the latest reading per
 * conversation (conversation_memory.stage). Plain SQL, so a server
 * without the migration reads "off" and conversation notes keep saving.
 * Every read and write is scoped to the account. Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { STAGE_LABEL, mayApplyScore, parseTemperatureSettings, readStoredStage, scoreForStage, type StageReading, type TemperatureSettings } from './temperature'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: TemperatureSettings }>()

export async function temperatureSettingsFor(accountId: string): Promise<TemperatureSettings> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: TemperatureSettings = { mode: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ temperature_settings: unknown }>>(
      Prisma.sql`SELECT temperature_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseTemperatureSettings(rows[0]?.temperature_settings)
  } catch {
    // No column yet (migration 237 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 237 not run). */
export async function setTemperatureSettings(accountId: string, settings: TemperatureSettings): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET temperature_settings = ${JSON.stringify({ mode: settings.mode })}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[temperature] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

export async function loadStage(accountId: string, conversationId: string): Promise<StageReading | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ stage: unknown }>>(
      Prisma.sql`SELECT stage FROM conversation_memory WHERE conversation_id = ${conversationId}::uuid AND account_id = ${accountId}::uuid`,
    )
    return readStoredStage(rows[0]?.stage)
  } catch {
    return null
  }
}

/** The newest reading among these conversations (all already this account's). */
export async function latestStage(accountId: string, conversationIds: readonly string[]): Promise<{ conversationId: string; reading: StageReading } | null> {
  if (!conversationIds.length) return null
  try {
    const rows = await prisma.$queryRaw<Array<{ conversation_id: string; stage: unknown }>>(
      Prisma.sql`SELECT conversation_id, stage FROM conversation_memory
                 WHERE account_id = ${accountId}::uuid
                   AND conversation_id IN (${Prisma.join(conversationIds.map((id) => Prisma.sql`${id}::uuid`))})
                   AND stage IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1`,
    )
    const reading = readStoredStage(rows[0]?.stage)
    return reading ? { conversationId: rows[0].conversation_id, reading } : null
  } catch {
    return null
  }
}

/** Written onto the conversation's memory row (saved just before). */
export async function saveStage(accountId: string, conversationId: string, reading: StageReading): Promise<void> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE conversation_memory SET stage = ${JSON.stringify(reading)}::jsonb
                 WHERE conversation_id = ${conversationId}::uuid AND account_id = ${accountId}::uuid`,
    )
  } catch (err) {
    console.error('[temperature] reading not saved:', err instanceof Error ? err.message : err)
  }
}

export async function scoreOptions(accountId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ score_options: unknown }>>(
      Prisma.sql`SELECT score_options FROM lead_settings WHERE account_id = ${accountId}::uuid`,
    )
    const raw = rows[0]?.score_options
    if (!Array.isArray(raw)) return ['Hot', 'Warm', 'Cold']
    return raw.map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' && 'label' in v ? String((v as { label: unknown }).label) : '')).filter(Boolean)
  } catch {
    return ['Hot', 'Warm', 'Cold']
  }
}

/**
 * "act": move the open lead's score to match the reading — only when no
 * person (or the Lead AI agent) chose it, and atomically (the score must
 * still be what was read). Logged on the lead's timeline. Returns the
 * reading with `applied` updated when it changed something.
 */
export async function applyStageToLead(args: { accountId: string; conversationId: string; reading: StageReading }): Promise<StageReading> {
  const { accountId, conversationId, reading } = args
  try {
    const conv = await prisma.conversation.findFirst({ where: { id: conversationId, account_id: accountId }, select: { contact_id: true } })
    if (!conv?.contact_id) return reading
    const lead = await prisma.lead.findFirst({
      where: { account_id: accountId, contact_id: conv.contact_id, status: { not: 'closed' } },
      orderBy: { updated_at: 'desc' },
      select: { id: true, score: true },
    })
    if (!lead) return reading
    const target = scoreForStage(reading.stage, await scoreOptions(accountId))
    if (!mayApplyScore({ current: lead.score, target, leadId: lead.id, applied: reading.applied ?? null })) return reading

    const moved = await prisma.lead.updateMany({
      where: { id: lead.id, account_id: accountId, score: lead.score },
      data: { score: target! },
    })
    if (moved.count !== 1) return reading
    const quote = reading.evidence[0] ? ` Customer: "${reading.evidence[0]}"` : ''
    await prisma.leadActivity
      .create({
        data: {
          account_id: accountId,
          lead_id: lead.id,
          contact_id: conv.contact_id,
          user_id: null,
          type: 'note',
          title: `AI set the score to ${target} (${STAGE_LABEL[reading.stage]})`,
          description: `${reading.reason || 'From the conversation.'}${quote}`.slice(0, 600),
          metadata: { source: 'lead_temperature', stage: reading.stage, from: lead.score, to: target },
        },
      })
      .catch((err) => console.error('[temperature] timeline note not written:', err instanceof Error ? err.message : err))
    return { ...reading, applied: { lead_id: lead.id, score: target! } }
  } catch (err) {
    console.error('[temperature] score not applied:', err instanceof Error ? err.message : err)
    return reading
  }
}
