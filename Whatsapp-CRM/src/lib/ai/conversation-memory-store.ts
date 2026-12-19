/**
 * Conversation memory in the database (migration 229), and its switch
 * (ai_configs.memory_settings). Plain SQL, like retrieval-settings.ts: a
 * server without the migration reads "off" and "nothing known", and never
 * fails a reply over it. Every read and write is scoped to the account.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { parseMemorySettings, readStoredMemory, type ConversationMemory, type MemorySettings } from './conversation-memory'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: MemorySettings }>()

export async function memorySettingsFor(accountId: string): Promise<MemorySettings> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: MemorySettings = { mode: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ memory_settings: unknown }>>(
      Prisma.sql`SELECT memory_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseMemorySettings(rows[0]?.memory_settings)
  } catch {
    // No column yet (migration 229 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 229 not run). */
export async function setMemorySettings(accountId: string, settings: MemorySettings): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET memory_settings = ${JSON.stringify({ mode: settings.mode })}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[conversation-memory] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

export async function loadMemory(accountId: string, conversationId: string): Promise<{ memory: ConversationMemory; updatedAt: Date } | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ memory: unknown; updated_at: Date }>>(
      Prisma.sql`SELECT memory, updated_at FROM conversation_memory
                 WHERE conversation_id = ${conversationId}::uuid AND account_id = ${accountId}::uuid`,
    )
    if (!rows[0]) return null
    return { memory: readStoredMemory(rows[0].memory), updatedAt: rows[0].updated_at }
  } catch {
    return null
  }
}

/** The memory a reply is given: only when the account's memory is "act".
 *  "observe" records it for staff and leaves replies exactly as before. */
export async function memoryForReply(accountId: string, conversationId: string | null | undefined): Promise<ConversationMemory | null> {
  if (!conversationId) return null
  if ((await memorySettingsFor(accountId)).mode !== 'act') return null
  return (await loadMemory(accountId, conversationId))?.memory ?? null
}

/**
 * Saved only for a conversation of this account, and never over a memory
 * that has read newer messages (two replies finishing out of order).
 */
export async function saveMemory(args: {
  accountId: string
  conversationId: string
  memory: ConversationMemory
  lastMessageAt: Date
}): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO conversation_memory (conversation_id, account_id, memory, last_message_at, updated_at)
    SELECT c.id, c.account_id, ${JSON.stringify(args.memory)}::jsonb, ${args.lastMessageAt}, now()
      FROM conversations c
     WHERE c.id = ${args.conversationId}::uuid AND c.account_id = ${args.accountId}::uuid
    ON CONFLICT (conversation_id) DO UPDATE
       SET memory = EXCLUDED.memory, last_message_at = EXCLUDED.last_message_at, updated_at = now()
     WHERE conversation_memory.account_id = EXCLUDED.account_id
       AND (conversation_memory.last_message_at IS NULL OR conversation_memory.last_message_at <= EXCLUDED.last_message_at)
  `)
}
