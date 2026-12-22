/**
 * Lead AI step 3, part B: a customer's own promise with a day on it becomes
 * a follow-up for the lead's owner.
 *
 * Each sweep pass looks at customers' messages from the last two days on
 * contacts with an open lead. A message that names no time is skipped for
 * free (hasTimeWord); one that does gets ONE small AI call (masked chat,
 * budget-checked, recorded as 'lead_agent' usage). A promise with a day:
 *   - Assist / Autopilot: a follow-up "Customer said they would ...", due
 *     that day (10:00 when no time was said), for the lead's owner - or its
 *     creator when nobody owns it - marked source 'customer_words' with the
 *     message id (one per message, ever) and the words themselves;
 *   - Suggest: only the agent's log says what it would have added.
 * Every message is looked at once (lead_agent_actions 'promise_scan'); a
 * budget stop or AI outage records nothing, so it is tried again later.
 * Nothing is made when the day has passed, or a follow-up for that contact
 * is already set within three hours of it (a call back the customer
 * assistant booked, say).
 * No next/server imports: called from the lead-agent sweep.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import type { AgentMode } from '@/lib/lead-agent/modes'
import { capabilitiesOf } from '@/lib/lead-agent/modes'
import { claimAction } from '@/lib/lead-agent/store'
import type { AiOutcome } from '@/lib/lead-agent/decisions/ai-calls'
import type { TranscriptRow } from '@/lib/ai/lead-summary'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'
import { dueFromPromise, hasTimeWord, promiseTitle, type CustomerPromise } from './promise-words'
import { dueText } from './promise-reminders'

/** AI calls per account per pass. */
export const SCAN_PER_PASS = 6
export const LOOKBACK_MS = 48 * 3_600_000
const CANDIDATES = 200
const CONTEXT_MESSAGES = 8
/** A follow-up for the same contact this close to the promised time already covers it. */
const OVERLAP_MS = 3 * 3_600_000
const ACTION = 'promise_scan'

export interface ScanResult {
  checked: number
  made: number
  suggested: number
}

interface Candidate {
  id: string
  conversation_id: string
  content_text: string | null
  transcript: string | null
  created_at: Date
  contact_id: string
  lead_id: string
  assigned_to: string | null
  lead_user_id: string
}

export interface PromiseDeps {
  read: (a: { accountId: string; rows: TranscriptRow[]; messageDate: string; conversationId: string; now: Date }) => Promise<AiOutcome<CustomerPromise | null>>
}

const defaultDeps: PromiseDeps = {
  read: async (a) => (await import('@/lib/lead-agent/decisions/ai-calls')).readCustomerPromise(a),
}

export async function scanCustomerPromises(
  args: { accountId: string; mode: AgentMode; now: Date; tz: string },
  deps: PromiseDeps = defaultDeps,
): Promise<ScanResult> {
  const result: ScanResult = { checked: 0, made: 0, suggested: 0 }
  const { accountId, mode, now, tz } = args
  if (mode === 'off') return result
  const writes = capabilitiesOf(mode).writesInternally

  let candidates: Candidate[]
  try {
    candidates = await loadCandidates(accountId, now)
  } catch (err) {
    console.error('[promise-words] candidates not loaded:', err instanceof Error ? err.message : err)
    return result
  }

  for (const m of candidates) {
    if (result.checked >= SCAN_PER_PASS) break
    const words = (m.content_text ?? '').trim() || (m.transcript ?? '').trim()
    if (!hasTimeWord(words)) continue
    // One message failing must not stop the rest.
    try {
      const rows = await contextFor(m)
      result.checked++
      const out = await deps.read({ accountId, rows, messageDate: dayText(m.created_at, tz), conversationId: m.conversation_id, now })
      if (!out.ok) {
        if (out.reason === 'budget' || out.reason === 'no_ai') break
        await skip(accountId, m, 'The AI could not read this message.')
        continue
      }
      const p = out.value
      if (!p) {
        await skip(accountId, m, 'No promise with a day in it.')
        continue
      }
      const due = dueFromPromise(p, tz, now)
      if (!due) {
        await skip(accountId, m, `"${p.what}" - the day has passed or is too far away.`)
        continue
      }
      if (await alreadyCovered(accountId, m.contact_id, due)) {
        await skip(accountId, m, `"${p.what}" - a follow-up is already set for about then.`)
        continue
      }
      const title = promiseTitle(p)
      const when = dueText(due, tz)
      if (!writes) {
        const id = await claimAction({ accountId, leadId: m.lead_id, action: ACTION, status: 'suggested', reason: `Would add a follow-up: ${title} (${when}).`, payload: { messageId: m.id, kind: p.kind, due: due.toISOString() }, dayKey: m.id })
        if (id) result.suggested++
        continue
      }
      const id = await claimAction({ accountId, leadId: m.lead_id, action: ACTION, status: 'done', reason: `Added a follow-up: ${title} (${when}).`, payload: { messageId: m.id, kind: p.kind, due: due.toISOString() }, dayKey: m.id })
      if (!id) continue // another server took it
      if (await insertFollowUp(accountId, m, title, due, quoteOf(words), tz)) result.made++
    } catch (err) {
      console.error(`[promise-words] message ${m.id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return result
}

/** Customers' recent messages on contacts with an open lead, newest first, not looked at before. */
async function loadCandidates(accountId: string, now: Date): Promise<Candidate[]> {
  const since = new Date(now.getTime() - LOOKBACK_MS).toISOString()
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT m.id, m.conversation_id, m.content_text, m.transcript, m.created_at,
           c.contact_id, l.id AS lead_id, l.assigned_to, l.user_id AS lead_user_id
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id AND c.account_id = ${accountId}::uuid
    JOIN LATERAL (
      SELECT id, assigned_to, user_id FROM leads
      WHERE account_id = ${accountId}::uuid AND contact_id = c.contact_id
        AND status <> 'closed' AND lost_at IS NULL AND converted_at IS NULL
        AND is_hidden = false AND ai_suggested = false
      ORDER BY created_at DESC
      LIMIT 1
    ) l ON true
    WHERE m.sender_type = 'customer' AND m.deleted_at IS NULL
      AND m.created_at > ${since}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM lead_agent_actions a
        WHERE a.account_id = ${accountId}::uuid
          AND a.dedupe_key = l.id::text || ${`:${ACTION}:`} || m.id::text
      )
    ORDER BY m.created_at DESC
    LIMIT ${CANDIDATES}
  `)
}

/** A little of the chat up to and including the message, oldest first. */
async function contextFor(m: Candidate): Promise<TranscriptRow[]> {
  const rows = await prisma.message.findMany({
    where: { conversation_id: m.conversation_id, sender_type: { in: ['customer', 'agent', 'bot'] }, deleted_at: null, created_at: { lte: m.created_at } },
    orderBy: { created_at: 'desc' },
    take: CONTEXT_MESSAGES,
    select: { sender_type: true, content_text: true, transcript: true, content_type: true, media_filename: true, created_at: true },
  })
  return rows.reverse()
}

async function alreadyCovered(accountId: string, contactId: string, due: Date): Promise<boolean> {
  const from = new Date(due.getTime() - OVERLAP_MS).toISOString()
  const to = new Date(due.getTime() + OVERLAP_MS).toISOString()
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM follow_ups
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid AND status = 'pending'
      AND due_at BETWEEN ${from}::timestamptz AND ${to}::timestamptz
    LIMIT 1
  `)
  return rows.length > 0
}

async function insertFollowUp(accountId: string, m: Candidate, title: string, due: Date, quote: string, tz: string): Promise<boolean> {
  const owner = m.assigned_to ?? m.lead_user_id
  const note = cleanLine(`From the customer's message (${dueText(m.created_at, tz)}): "${quote}"`, 500)
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    INSERT INTO follow_ups (id, account_id, user_id, contact_id, lead_id, title, note, due_at, status, assigned_to,
                            source, source_message_id, source_quote, created_at, updated_at)
    VALUES (gen_random_uuid(), ${accountId}::uuid, ${owner}::uuid, ${m.contact_id}::uuid, ${m.lead_id}::uuid, ${title}, ${note},
            ${due.toISOString()}::timestamptz, 'pending', ${owner}::uuid,
            'customer_words', ${m.id}::uuid, ${quote}, now(), now())
    ON CONFLICT (account_id, source_message_id, source) WHERE source_message_id IS NOT NULL DO NOTHING
    RETURNING id
  `)
  return rows.length > 0
}

async function skip(accountId: string, m: Candidate, reason: string): Promise<void> {
  await claimAction({ accountId, leadId: m.lead_id, action: ACTION, status: 'skipped', reason, payload: { messageId: m.id }, dayKey: m.id })
}

/** The customer's words, one line, phone numbers shortened, at most 300 characters. */
function quoteOf(words: string): string {
  return cleanLine(maskPhones(words.replace(/\s+/g, ' ')), 300)
}

/** "Tuesday, 22 December 2026" in the business's zone - the day "tomorrow" is counted from. */
function dayText(d: Date, tz: string): string {
  return d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz })
}
