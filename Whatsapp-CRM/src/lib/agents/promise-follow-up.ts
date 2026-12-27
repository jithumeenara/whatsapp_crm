/**
 * "Our team will contact you" leaves a call in somebody's list.
 *
 * Owner rule: a promise the system makes has something scheduled to keep
 * it (ask-callback.ts keeps the same rule for an unanswered handover). A
 * plain reply that promises a colleague (promise-person.ts) used to send
 * only an alert, and on 27 Dec 2026 that alert reached nobody — WhatsApp
 * alerts off, nobody on Telegram — so the promise lived nowhere.
 *
 * One open row per contact: a second promise in the same chat adds
 * nothing. A time the customer names later (schedule_callback) writes its
 * own row and closes this placeholder, and so do offered times
 * (ask-callback.ts). Any industry; never throws.
 */

import { prisma } from '@/lib/db'
import { callbackSlots } from './callback-slots'
import { anyOwner, loadAccountHours } from './ask-callback'

/** Exact title: also how schedule_callback finds the placeholder to close.
 *  Not "Call back…": advance-offers.ts reads an open "Call back" row as
 *  "times already offered" and would skip the time buttons (review). */
export const PROMISE_TITLE = 'Contact the customer — the assistant said a colleague will be in touch'

/** A call back keeps a promise made now only if it is due in this window:
 *  not one set for next week, nor one long overdue (owner, 2026-12-27). */
const KEEPS_PROMISE_BEFORE_MS = 2 * 60 * 60_000
const KEEPS_PROMISE_AFTER_MS = 24 * 60 * 60_000

/** No working hours to read: due this long after the promise. */
const FALLBACK_MINUTES = 60

export async function keepContactPromise(args: {
  accountId: string
  conversationId: string
  customerMessage: string
  now?: Date
}): Promise<{ followUpId: string; created: boolean } | null> {
  const now = args.now ?? new Date()
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { id: args.conversationId, account_id: args.accountId },
      select: { id: true, contact_id: true, assigned_agent_id: true },
    })
    if (!conversation?.contact_id) return null
    const contactId = conversation.contact_id

    const slots = callbackSlots(await loadAccountHours(args.accountId), now)
    const dueAt = slots[0]?.at ?? new Date(now.getTime() + FALLBACK_MINUTES * 60_000)
    const owner = await anyOwner(args.accountId)
    if (!owner) return null
    const asked = args.customerMessage.replace(/\s+/g, ' ').trim().slice(0, 300)

    // Twice is once: two replies a second apart both promise — the lock
    // makes the second see the first's row.
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`promise-follow-up:${args.accountId}:${contactId}`}))`
      const open = await tx.followUp.findFirst({
        // An arranged call back due soon (a time they named or tapped) keeps
        // the promise already: no second, earlier one (review 2026-12-27).
        where: {
          account_id: args.accountId, contact_id: contactId, status: 'pending',
          OR: [
            { title: PROMISE_TITLE },
            {
              title: { startsWith: 'Call back' },
              due_at: { gte: new Date(now.getTime() - KEEPS_PROMISE_BEFORE_MS), lte: new Date(now.getTime() + KEEPS_PROMISE_AFTER_MS) },
            },
            // Arranged in this chat lately ("call me Tuesday"), whenever due:
            // the row exists, so the tool really saved it (review).
            { title: { startsWith: 'Call back' }, created_at: { gte: new Date(now.getTime() - KEEPS_PROMISE_AFTER_MS) } },
          ],
        },
        select: { id: true },
      })
      if (open) return { followUpId: open.id, created: false }
      const row = await tx.followUp.create({
        data: {
          account_id: args.accountId,
          user_id: owner,
          contact_id: contactId,
          assigned_to: conversation.assigned_agent_id ?? null,
          title: PROMISE_TITLE,
          note: `The assistant told the customer a colleague will contact them. They had asked: "${asked}". Set to the next working time until they name one.`,
          due_at: dueAt,
        },
        select: { id: true },
      })
      return { followUpId: row.id, created: true }
    })
  } catch (err) {
    console.error('[promise-follow-up] not written:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The customer named a time (schedule_callback wrote that row): the placeholder goes. */
export async function closePromiseFollowUps(accountId: string, contactId: string): Promise<void> {
  try {
    await prisma.followUp.updateMany({
      where: { account_id: accountId, contact_id: contactId, status: 'pending', title: PROMISE_TITLE },
      data: { status: 'skipped', completed_at: new Date() },
    })
  } catch (err) {
    console.error('[promise-follow-up] not closed:', err instanceof Error ? err.message : err)
  }
}
