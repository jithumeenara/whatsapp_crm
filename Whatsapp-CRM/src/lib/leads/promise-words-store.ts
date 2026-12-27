/**
 * Lead AI step 3, part B: a customer's own promise with a day on it becomes
 * a follow-up for the lead's owner.
 *
 * Each sweep pass looks at customers' messages from the last two days on
 * contacts with an open lead. A message that names no time is skipped for
 * free (a rough SQL filter, then hasTimeWord); one that does gets ONE small
 * AI call (masked chat, budget-checked, recorded as 'lead_agent' usage). A
 * promise with a day:
 *   - Assist / Autopilot: a follow-up "Customer said they would ...", due
 *     that day (10:00 when no time was said), for the lead's owner - its
 *     creator, else a workspace owner, when that person is not an active
 *     member - marked source 'customer_words' with the message id (one per
 *     message, ever) and the words themselves;
 *   - Suggest: only the agent's log says what it would have added, under
 *     its own key, so switching to Assist later still makes it.
 * Rules:
 *  - each message is looked at once per mode (lead_agent_actions); a budget
 *    stop or an AI outage records nothing and ends the pass, so it is tried
 *    again later; an answer that cannot be read, or a message that fails,
 *    only skips that message, and after MAX_TRIES it is logged as skipped
 *    (an error before the AI answered, such as a database outage, never counts),
 *    so one bad message never blocks the rest;
 *  - the follow-up is written first and logged after, so the log never says
 *    "added" for one that does not exist;
 *  - at most one message per chat per pass, and none for a customer who
 *    already has MAX_OPEN_PER_CONTACT open promise follow-ups;
 *  - nothing is made when the day has passed, lies before the message was
 *    written, is more than a year away, or a follow-up for that contact is
 *    already set within three hours of it (a call back the customer
 *    assistant booked, say);
 *  - a server without migration 243 reads nothing and spends no AI.
 *
 * Part C (scanStaffPromises): the same for what a TEAM MEMBER typed to the
 * customer ("I'll call you back with the price on Friday"). Only messages a
 * person typed (sender_type 'agent', with a sender, no bot_source), plain
 * text that was not a failed send - never the AI's, a template or a note.
 * The follow-up "You told the customer you would ..." goes to that team
 * member while they are active, else the lead's owner, creator or a
 * workspace owner; source 'staff_words', its own log keys.
 * No next/server imports: called from the lead-agent sweep.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { dayKey } from '@/lib/audit/zoned'
import { zonedInstant } from '@/lib/agents/zoned-time'
import type { AgentMode } from '@/lib/lead-agent/modes'
import { capabilitiesOf } from '@/lib/lead-agent/modes'
import { claimAction } from '@/lib/lead-agent/store'
import { flaggedAmong } from '@/lib/lead-agent/fake-lead'
import type { AiOutcome } from '@/lib/lead-agent/decisions/ai-calls'
import type { TranscriptRow } from '@/lib/ai/lead-summary'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'
import { dueFromPromise, hasTimeWord, promiseTitle, SQL_TIME_HINT, staffPromiseTitle, type CustomerPromise } from './promise-words'
import { dueText } from './promise-reminders'

/** AI calls per account per pass. */
export const SCAN_PER_PASS = 6
export const LOOKBACK_MS = 48 * 3_600_000
/** Open promise follow-ups one customer may have before no more are made. */
export const MAX_OPEN_PER_CONTACT = 3
const CANDIDATES = 200
const CONTEXT_MESSAGES = 8
/** A follow-up for the same contact this close to the promised time already covers it. */
const OVERLAP_MS = 3 * 3_600_000

/** Whose words are read: the customer's (part B) or the team's (part C). */
interface Side {
  name: string
  source: 'customer_words' | 'staff_words'
  /** The same, as a fixed SQL literal (never from input). */
  sourceSql: Prisma.Sql
  actionWrite: string
  actionSuggest: string
  /** Which messages count (m = messages). */
  senderSql: Prisma.Sql
  /** byWriter: the follow-up goes to the person whose words they were. */
  title: (p: CustomerPromise, byWriter: boolean) => string
  noteFrom: string
  /** Who gets the follow-up, first active member wins (then a workspace owner). */
  owners: (m: Candidate) => Array<string | null>
  /** The words read: a customer's voice note counts by its transcript. */
  words: (m: Candidate) => string
  /**
   * What already covers it: a follow-up for the contact within 3 hours
   * ('near'), or anything pending for the contact that day ('day') - a team
   * promise with no time said must not double a call back booked for the evening.
   */
  covered: 'near' | 'day'
  /** A message is read only once it is this old: a tag written just after the save (API-key sends) is in place by then. */
  settleMs: number
}

const CUSTOMER: Side = {
  name: 'customer',
  source: 'customer_words',
  sourceSql: Prisma.sql`'customer_words'`,
  actionWrite: 'promise_scan',
  actionSuggest: 'promise_scan_suggest',
  senderSql: Prisma.sql`m.sender_type = 'customer'`,
  title: (p) => promiseTitle(p),
  noteFrom: "From the customer's message",
  owners: (m) => [m.assigned_to, m.lead_user_id],
  words: (m) => (m.content_text ?? '').trim() || (m.transcript ?? '').trim(),
  covered: 'near',
  settleMs: 0,
}

const STAFF: Side = {
  name: 'team',
  source: 'staff_words',
  sourceSql: Prisma.sql`'staff_words'`,
  actionWrite: 'staff_promise_scan',
  actionSuggest: 'staff_promise_scan_suggest',
  senderSql: Prisma.sql`m.sender_type = 'agent' AND m.sender_id IS NOT NULL AND m.bot_source IS NULL AND m.content_type = 'text' AND m.status <> 'failed'`,
  title: staffPromiseTitle,
  noteFrom: 'From your message to the customer',
  owners: (m) => [m.sender_id, m.assigned_to, m.lead_user_id],
  words: (m) => (m.content_text ?? '').trim(),
  covered: 'day',
  // API-key sends are tagged bot_source 'api' a moment after they are saved (whatsapp/send POST).
  settleMs: 2 * 60_000,
}
/** Passes one message may fail (unreadable answer, an error) before it is given up on. */
const MAX_TRIES = 2
const TRIES_KEPT = 5_000
/** Failed tries per message, kept in memory (a restart only gives a message more tries). */
const tries = new Map<string, number>()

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
  sender_id: string | null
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
const staffDeps: PromiseDeps = {
  read: async (a) => (await import('@/lib/lead-agent/decisions/ai-calls')).readStaffPromise(a),
}

let columnsKnown = false
let missingWarned = false

type ScanArgs = { accountId: string; mode: AgentMode; now: Date; tz: string }

export function scanCustomerPromises(args: ScanArgs, deps: PromiseDeps = defaultDeps): Promise<ScanResult> {
  return scanPromises(CUSTOMER, args, deps)
}

export function scanStaffPromises(args: ScanArgs, deps: PromiseDeps = staffDeps): Promise<ScanResult> {
  return scanPromises(STAFF, args, deps)
}

async function scanPromises(side: Side, args: ScanArgs, deps: PromiseDeps): Promise<ScanResult> {
  const result: ScanResult = { checked: 0, made: 0, suggested: 0 }
  const { accountId, mode, now, tz } = args
  if (mode === 'off') return result
  const writes = capabilitiesOf(mode).writesInternally
  const action = writes ? side.actionWrite : side.actionSuggest

  let candidates: Candidate[]
  try {
    if (!(await hasPromiseColumns())) return result
    candidates = await loadCandidates(side, accountId, now, action)
    // Step 7b: Lead AI does not follow up a lead that may be fake. A team member's own promise still counts.
    if (side.name === 'customer' && candidates.length) {
      const fake = await flaggedAmong(accountId, candidates.map((m) => m.lead_id))
      if (fake.size) candidates = candidates.filter((m) => !fake.has(m.lead_id))
    }
  } catch (err) {
    console.error(`[promise-words] ${side.name} candidates not loaded:`, err instanceof Error ? err.message : err)
    return result
  }

  const chatsThisPass = new Set<string>()
  const openByContact = new Map<string, number>()
  /** Counts a failed try; true when the message has had its last one. */
  const failedTry = (m: Candidate): boolean => {
    const key = `${accountId}:${action}:${m.id}`
    const n = (tries.get(key) ?? 0) + 1
    if (n >= MAX_TRIES) {
      tries.delete(key)
      return true
    }
    if (tries.size >= TRIES_KEPT) tries.clear()
    tries.set(key, n)
    return false
  }
  for (const m of candidates) {
    if (result.checked >= SCAN_PER_PASS) break
    if (chatsThisPass.has(m.conversation_id)) continue
    const words = side.words(m)
    if (!hasTimeWord(words)) continue
    // One message failing must not stop the rest.
    let answered = false
    try {
      let open = openByContact.get(m.contact_id)
      if (open === undefined) {
        open = await openPromises(side, accountId, m.contact_id)
        openByContact.set(m.contact_id, open)
      }
      if (open >= MAX_OPEN_PER_CONTACT) continue
      chatsThisPass.add(m.conversation_id)
      const rows = await contextFor(m)
      result.checked++
      const out = await deps.read({ accountId, rows, messageDate: dayText(m.created_at, tz), conversationId: m.conversation_id, now })
      answered = out.ok
      if (!out.ok) {
        if (out.reason === 'empty') {
          await log(accountId, m, action, 'skipped', 'The message has no words to read.')
          continue
        }
        if (out.reason === 'unreadable') {
          // This answer only: the next message is still read.
          if (failedTry(m)) await log(accountId, m, action, 'skipped', 'The AI answer could not be read twice; given up.')
          continue
        }
        // Budget, no AI or an outage: nothing learned; try again next pass.
        break
      }
      const p = out.value
      if (!p) {
        await log(accountId, m, action, 'skipped', 'No promise with a day in it.')
        continue
      }
      const due = dueFromPromise(p, tz, now)
      if (!due || p.date < dayKey(m.created_at, tz)) {
        await log(accountId, m, action, 'skipped', `"${p.what}" - the day has passed, comes before the message, or is too far away.`)
        continue
      }
      if (await alreadyCovered(side, accountId, m.contact_id, due, tz)) {
        await log(accountId, m, action, 'skipped', `"${p.what}" - a follow-up is already set for about then.`)
        continue
      }
      let title = side.title(p, true)
      const when = dueText(due, tz)
      const payload = { messageId: m.id, kind: p.kind, due: due.toISOString() }
      if (!writes) {
        if (await log(accountId, m, action, 'suggested', `Would add a follow-up: ${title} (${when}).`, payload)) result.suggested++
        continue
      }
      // Written first: a failed insert throws to the catch below and logs nothing, so it is tried again.
      const owner = await activeOwner(side, accountId, m)
      if (!owner) {
        await log(accountId, m, action, 'skipped', 'Nobody active to give the follow-up to.')
        continue
      }
      if (owner !== m.sender_id) title = side.title(p, false)
      const made = await insertFollowUp(side, accountId, m, owner, title, due, quoteOf(words), tz)
      if (made) {
        await log(accountId, m, action, 'done', `Added a follow-up: ${title} (${when}).`, payload)
        result.made++
        openByContact.set(m.contact_id, open + 1)
      } else {
        await log(accountId, m, action, 'skipped', 'A follow-up from this message already exists.', payload)
      }
    } catch (err) {
      console.error(`[promise-words] message ${m.id} failed:`, err instanceof Error ? err.message : err)
      // Only a message that fails after the AI answered counts: a database outage gives up on nothing.
      if (answered && failedTry(m)) {
        await log(accountId, m, action, 'skipped', 'Failed twice; given up.').catch((e: unknown) =>
          console.error('[promise-words] give-up not logged:', e instanceof Error ? e.message : e))
      }
    }
  }
  return result
}

/** Migration 243 applied? Checked until it is, then remembered. */
async function hasPromiseColumns(): Promise<boolean> {
  if (columnsKnown) return true
  const rows = await prisma.$queryRaw<Array<{ ok: number }>>(Prisma.sql`
    SELECT 1 AS ok FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'follow_ups' AND column_name = 'source_message_id'
    LIMIT 1
  `)
  if (rows.length) {
    columnsKnown = true
    return true
  }
  if (!missingWarned) {
    missingWarned = true
    console.warn('[promise-words] not run: migration 243 is not applied')
  }
  return false
}

/** Customers' recent messages on contacts with an open lead, newest first, not looked at before in this mode. */
async function loadCandidates(side: Side, accountId: string, now: Date, action: string): Promise<Candidate[]> {
  const since = new Date(now.getTime() - LOOKBACK_MS).toISOString()
  const until = new Date(now.getTime() - side.settleMs).toISOString()
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT m.id, m.conversation_id, m.content_text, m.transcript, m.sender_id, m.created_at,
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
    WHERE ${side.senderSql} AND m.deleted_at IS NULL
      AND m.created_at > ${since}::timestamptz
      AND m.created_at <= ${until}::timestamptz
      AND COALESCE(NULLIF(btrim(m.content_text), ''), m.transcript, '') ~* ${SQL_TIME_HINT}
      AND NOT EXISTS (
        SELECT 1 FROM lead_agent_actions a
        WHERE a.account_id = ${accountId}::uuid
          AND a.dedupe_key = l.id::text || ${`:${action}:`} || m.id::text
      )
    ORDER BY m.created_at DESC
    LIMIT ${CANDIDATES}
  `)
}

async function openPromises(side: Side, accountId: string, contactId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
    SELECT count(*)::int AS n FROM follow_ups
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid
      AND status = 'pending' AND source = ${side.sourceSql}
  `)
  return rows[0]?.n ?? 0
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

async function alreadyCovered(side: Side, accountId: string, contactId: string, due: Date, tz: string): Promise<boolean> {
  let from = new Date(due.getTime() - OVERLAP_MS).toISOString()
  let to = new Date(due.getTime() + OVERLAP_MS).toISOString()
  if (side.covered === 'day') {
    const start = zonedInstant(tz, dayKey(due, tz), '00:00')
    if (start) {
      from = start.toISOString()
      to = new Date(start.getTime() + 86_400_000 - 1).toISOString()
    }
  }
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM follow_ups
    WHERE account_id = ${accountId}::uuid AND contact_id = ${contactId}::uuid AND status = 'pending'
      AND due_at BETWEEN ${from}::timestamptz AND ${to}::timestamptz
    LIMIT 1
  `)
  return rows.length > 0
}

/** The lead's owner, else its creator, else a workspace owner - whoever is still an active member here. */
async function activeOwner(side: Side, accountId: string, m: Candidate): Promise<string | null> {
  for (const userId of side.owners(m)) {
    if (!userId) continue
    const p = await prisma.profile.findFirst({ where: { account_id: accountId, user_id: userId }, select: { user_id: true } })
    if (p) return p.user_id
  }
  const boss = await prisma.profile.findFirst({ where: { account_id: accountId, account_role: 'owner' }, select: { user_id: true } })
  return boss?.user_id ?? null
}

async function insertFollowUp(side: Side, accountId: string, m: Candidate, owner: string, title: string, due: Date, quote: string, tz: string): Promise<boolean> {
  const note = cleanLine(`${side.noteFrom} (${dueText(m.created_at, tz)}): "${quote}"`, 500)
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    INSERT INTO follow_ups (id, account_id, user_id, contact_id, lead_id, title, note, due_at, status, assigned_to,
                            source, source_message_id, source_quote, created_at, updated_at)
    VALUES (gen_random_uuid(), ${accountId}::uuid, ${owner}::uuid, ${m.contact_id}::uuid, ${m.lead_id}::uuid, ${title}, ${note},
            ${due.toISOString()}::timestamptz, 'pending', ${owner}::uuid,
            ${side.sourceSql}, ${m.id}::uuid, ${quote}, now(), now())
    ON CONFLICT (account_id, source_message_id, source) WHERE source_message_id IS NOT NULL DO NOTHING
    RETURNING id
  `)
  return rows.length > 0
}

async function log(
  accountId: string, m: Candidate, action: string,
  status: 'done' | 'suggested' | 'skipped', reason: string, payload: Record<string, unknown> = { messageId: m.id },
): Promise<boolean> {
  return Boolean(await claimAction({ accountId, leadId: m.lead_id, action, status, reason, payload, dayKey: m.id }))
}

/** The customer's words, one line, phone numbers shortened, at most 300 characters. */
function quoteOf(words: string): string {
  return cleanLine(maskPhones(words.replace(/\s+/g, ' ')), 300)
}

/** "Tuesday, 22 December 2026" in the business's zone - the day "tomorrow" is counted from. */
function dayText(d: Date, tz: string): string {
  return d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz })
}
