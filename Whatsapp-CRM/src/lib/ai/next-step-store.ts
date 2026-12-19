/**
 * The next-step suggestion in the database (migration 238): the switch
 * (ai_configs.next_step_settings) and the latest suggestion per
 * conversation (conversation_memory.next_step). Plain SQL, so a server
 * without the migration reads "off" and conversation notes keep saving.
 * Every read and write is scoped to the account. Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { parseNextStepSettings, readStoredNextStep, type NextStep, type NextStepMode } from './next-step'

const TTL_MS = 30_000
/** A suggestion older than this is not given to a reply. */
const FRESH_MS = 24 * 60 * 60 * 1000
const cache = new Map<string, { at: number; value: { mode: NextStepMode } }>()

export async function nextStepSettingsFor(accountId: string): Promise<{ mode: NextStepMode }> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: { mode: NextStepMode } = { mode: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ next_step_settings: unknown }>>(
      Prisma.sql`SELECT next_step_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseNextStepSettings(rows[0]?.next_step_settings)
  } catch {
    // No column yet (migration 238 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 238 not run). */
export async function setNextStepSettings(accountId: string, mode: NextStepMode): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET next_step_settings = ${JSON.stringify({ mode })}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[next-step] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

export async function loadNextStep(accountId: string, conversationId: string): Promise<NextStep | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ next_step: unknown }>>(
      Prisma.sql`SELECT next_step FROM conversation_memory WHERE conversation_id = ${conversationId}::uuid AND account_id = ${accountId}::uuid`,
    )
    return readStoredNextStep(rows[0]?.next_step)
  } catch {
    return null
  }
}

/** The newest suggestion among these conversations (all already this account's). */
export async function latestNextStep(accountId: string, conversationIds: readonly string[]): Promise<{ conversationId: string; step: NextStep } | null> {
  if (!conversationIds.length) return null
  try {
    const rows = await prisma.$queryRaw<Array<{ conversation_id: string; next_step: unknown }>>(
      Prisma.sql`SELECT conversation_id, next_step FROM conversation_memory
                 WHERE account_id = ${accountId}::uuid
                   AND conversation_id IN (${Prisma.join(conversationIds.map((id) => Prisma.sql`${id}::uuid`))})
                   AND next_step IS NOT NULL
                 ORDER BY updated_at DESC LIMIT 1`,
    )
    const step = readStoredNextStep(rows[0]?.next_step)
    return step ? { conversationId: rows[0].conversation_id, step } : null
  } catch {
    return null
  }
}

/** Written onto the conversation's memory row (saved just before). */
export async function saveNextStep(accountId: string, conversationId: string, step: NextStep): Promise<void> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE conversation_memory SET next_step = ${JSON.stringify(step)}::jsonb
                 WHERE conversation_id = ${conversationId}::uuid AND account_id = ${accountId}::uuid`,
    )
  } catch (err) {
    console.error('[next-step] suggestion not saved:', err instanceof Error ? err.message : err)
  }
}

/** Given to the next reply only in "act", and only while it is fresh. */
export async function nextStepForReply(accountId: string, conversationId: string | null | undefined): Promise<NextStep | null> {
  if (!conversationId) return null
  if ((await nextStepSettingsFor(accountId)).mode !== 'act') return null
  const step = await loadNextStep(accountId, conversationId)
  if (!step || Date.now() - Date.parse(step.at) > FRESH_MS) return null
  return step
}
