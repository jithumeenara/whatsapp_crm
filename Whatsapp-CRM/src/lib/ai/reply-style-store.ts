/**
 * Reply style in the database: the account's check mode
 * (ai_configs.style_settings, migration 230) and whether this message
 * starts a session. Plain SQL for the setting, so a server without the
 * migration reads "off". Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { loadCompanyProfile } from './company-profile'
import { isNewSession, parseStyleSettings, type StyleSettings } from './reply-style'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: StyleSettings }>()

export async function styleSettingsFor(accountId: string): Promise<StyleSettings> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: StyleSettings = { checks: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ style_settings: unknown }>>(
      Prisma.sql`SELECT style_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseStyleSettings(rows[0]?.style_settings)
  } catch {
    // No column yet (migration 230 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 230 not run). */
export async function setStyleSettings(accountId: string, settings: StyleSettings): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET style_settings = COALESCE(style_settings, '{}'::jsonb) || ${JSON.stringify({ checks: settings.checks })}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[reply-style] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * For one reply: does the customer's latest message start a conversation
 * or a business day, and what are the account's checks. The newest
 * message is the one being answered (stored before any reply runs); the
 * one before it decides.
 */
export async function replyStyleFor(accountId: string, conversationId: string | null | undefined): Promise<{ newSession: boolean; checks: StyleSettings['checks'] }> {
  const [settings, profile, rows] = await Promise.all([
    styleSettingsFor(accountId),
    loadCompanyProfile(accountId).catch(() => null),
    conversationId
      ? prisma.message
          .findMany({
            where: { conversation_id: conversationId, conversation: { account_id: accountId }, sender_type: { in: ['customer', 'agent', 'bot'] } },
            orderBy: { created_at: 'desc' },
            take: 2,
            select: { created_at: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
  ])
  const timezone = profile?.timezone?.trim() || 'Asia/Kolkata'
  const previous = rows[1]?.created_at ?? null
  return { newSession: isNewSession(previous, new Date(), timezone), checks: settings.checks }
}
