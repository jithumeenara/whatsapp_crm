/**
 * Hard ceilings on the assistant answering on its own, that hold even
 * when an account switches the per-chat reply limit off.
 *
 * Security review (2026-11-29): on Instagram and Messenger another
 * business's bot can DM this one; with "No reply limit" the two answer
 * each other for ever, paid per turn. And throwaway accounts are free
 * there, so many of them could each spend a chat's allowance.
 *
 * In memory on purpose: no next/server import (this sits in the
 * server.ts import graph) and no extra query per message. The server is
 * one process; a restart only resets the window early.
 */

const HOUR_MS = 60 * 60_000

/** Replies one conversation may get from the assistant in an hour, whatever
 *  the account's own limit says. A person does not need more. */
export const HARD_REPLIES_PER_CONVERSATION_HOUR = 20

/** AI replies one account may send per hour on the free-to-join channels
 *  (Instagram, Messenger). Past it, messages wait in the Inbox. */
export const SOCIAL_REPLIES_PER_ACCOUNT_HOUR = 200

const SOCIAL = new Set(['instagram', 'facebook'])

/** Only on Instagram/Messenger, where any business can DM another and
 *  accounts are free. On WhatsApp "No reply limit" stays exactly that
 *  (turn-limit.test.ts pins the owner's choice). */
export function overConversationCeiling(replyTimes: Date[], channel: string, now: number = Date.now()): boolean {
  if (!SOCIAL.has(channel)) return false
  const since = now - HOUR_MS
  let n = 0
  for (const t of replyTimes) if (t.getTime() > since) n++
  return n >= HARD_REPLIES_PER_CONVERSATION_HOUR
}

const accountHits = new Map<string, number[]>()

/** Takes one social reply slot for the account; false when the hour is full.
 *  Other channels are not limited here. */
export function takeSocialSlot(accountId: string, channel: string, now: number = Date.now()): boolean {
  if (!SOCIAL.has(channel)) return true
  const since = now - HOUR_MS
  const hits = (accountHits.get(accountId) ?? []).filter((t) => t > since)
  if (hits.length >= SOCIAL_REPLIES_PER_ACCOUNT_HOUR) {
    accountHits.set(accountId, hits)
    return false
  }
  hits.push(now)
  accountHits.set(accountId, hits)
  // Keep the map from growing with accounts that went quiet.
  if (accountHits.size > 5000) {
    for (const [k, v] of accountHits) if (!v.some((t) => t > since)) accountHits.delete(k)
  }
  return true
}

/** Tests only. */
export function resetAutoReplyGuard(): void {
  accountHits.clear()
}
