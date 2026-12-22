/**
 * Lead AI step 3, part A: a promise that was not kept is noticed.
 *
 * A follow-up still pending 30 minutes after its time tells the person it
 * was given to (or, with nobody assigned, the person who made it) - once
 * per due time. Still pending a day later, and at least 4 hours after that
 * reminder, the workspace's supervisors are told (the owners and admins when
 * there is no supervisor), never the person it belongs to.
 *
 * Rules:
 *  - only inside the team's working hours, and only in modes that alert
 *    staff (Assist, Autopilot); Suggest sends nothing and claims nothing;
 *  - a follow-up that was already overdue for days when this was switched
 *    on is never reminded (REMIND_WINDOW_MS);
 *  - a backlog never floods anyone: each person gets at most MAX_EACH
 *    alerts a pass, then one alert for the rest;
 *  - a leftover follow-up of a closed, lost or won lead is not reminded;
 *  - each follow-up is claimed with a conditional UPDATE before anything is
 *    sent, so a second server or a restart never reminds twice; moving the
 *    follow-up to a new time makes it eligible again. Once claimed, nothing
 *    may stop the batch being sent (lookups fall back, notifyMember never
 *    throws);
 *  - never throws: a server without migration 243 just never reminds.
 * No next/server imports: reachable from the sweeps started by server.ts.
 */
import { Prisma, type AccountRole } from '@prisma/client'
import { prisma } from '@/lib/db'

/** Grace after the due time before its owner is told. */
export const REMIND_AFTER_MS = 30 * 60_000
/** Older than this when first seen: never reminded (a weekend of closed hours still fits). */
export const REMIND_WINDOW_MS = 3 * 24 * 3_600_000
/** Still pending this long after its time: a supervisor is told. */
export const ESCALATE_AFTER_MS = 24 * 3_600_000
export const ESCALATE_WINDOW_MS = 7 * 24 * 3_600_000
/** The owner gets at least this long after their reminder before a supervisor hears. */
export const ESCALATE_GAP_MS = 4 * 3_600_000
/** Follow-ups per account per pass, for each of the two alerts. */
export const PER_PASS = 50
/** Alerts one person gets in one pass before the rest are put into one. */
export const MAX_EACH = 3
const MAX_ESCALATION_PEOPLE = 10

export interface ReminderResult {
  reminded: number
  escalated: number
}

interface ClaimedRow {
  id: string
  title: string
  due_at: Date
  assigned_to: string | null
  user_id: string
  lead_id: string | null
  contact_id: string | null
  source: string | null
  source_quote: string | null
}

type Notify = (typeof import('@/lib/notifications/notify-member'))['notifyMember']

let missingWarned = false

export async function remindOverdueFollowUps(args: {
  accountId: string
  now: Date
  tz: string
  /** Staff alerts only inside the team's working hours. */
  teamOpen: boolean
  /** The Lead AI mode may alert staff (Assist / Autopilot). */
  canAlert: boolean
}): Promise<ReminderResult> {
  const result: ReminderResult = { reminded: 0, escalated: 0 }
  const { accountId, now, tz } = args
  if (!args.canAlert || !args.teamOpen) return result

  let remind: ClaimedRow[] = []
  let escalate: ClaimedRow[] = []
  try {
    remind = await claim(accountId, 'remind', now)
    escalate = await claim(accountId, 'escalate', now)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/column .* does not exist/i.test(msg)) {
      if (!missingWarned) {
        missingWarned = true
        console.warn('[promise-reminders] not run: migration 243 is not applied')
      }
    } else {
      console.error('[promise-reminders] claim failed:', msg)
    }
  }
  if (!remind.length && !escalate.length) return result
  // RETURNING keeps no order: oldest first, so the longest-waiting get their own alert.
  const oldestFirst = (a: ClaimedRow, b: ClaimedRow) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime()
  remind.sort(oldestFirst)
  escalate.sort(oldestFirst)

  // The rows are stamped now: nothing below may stop them being sent.
  const names = await contactNames(accountId, [...remind, ...escalate]).catch((err) => {
    console.warn('[promise-reminders] customer names not loaded:', err instanceof Error ? err.message : err)
    return new Map<string, string>()
  })
  const { notifyMember } = await import('@/lib/notifications/notify-member')

  // Reminders, grouped by the person each one belongs to.
  for (const [userId, rows] of groupBy(remind, (f) => f.assigned_to ?? f.user_id)) {
    result.reminded += await sendGroup(notifyMember, {
      accountId, userId, rows, now, tz, names,
      one: (f) => ({
        ...remindText(f, tz),
        dedupeKey: `followup_due:${f.id}:${f.due_at.toISOString()}`,
      }),
      rest: (n, first) => ({
        title: `${n} more follow-up${n === 1 ? '' : 's'} overdue`,
        body: 'They are past their time and still open. Open your follow-ups to do them or move them.',
        link: '/follow-ups?due=overdue&mine=1',
        dedupeKey: `followup_due_more:${first.id}:${first.due_at.toISOString()}`,
      }),
    })
  }

  if (escalate.length) {
    const people = await escalationPeople(accountId).catch((err) => {
      console.warn('[promise-reminders] supervisors not loaded:', err instanceof Error ? err.message : err)
      return [] as string[]
    })
    const counted = new Set<string>()
    for (const userId of people) {
      // Never the person the follow-up belongs to.
      const rows = escalate.filter((f) => (f.assigned_to ?? f.user_id) !== userId)
      if (!rows.length) continue
      await sendGroup(notifyMember, {
        accountId, userId, rows, now, tz, names,
        one: (f) => ({
          title: `Follow-up still open a day late: ${f.title}`,
          body: `It was due ${dueText(f.due_at, tz)} and is still not done.`,
          dedupeKey: `followup_late:${f.id}:${f.due_at.toISOString()}`,
        }),
        rest: (n, first) => ({
          title: `${n} more follow-up${n === 1 ? '' : 's'} still open a day late`,
          body: 'They are more than a day past their time and still not done.',
          link: '/follow-ups?due=overdue',
          dedupeKey: `followup_late_more:${first.id}:${first.due_at.toISOString()}`,
        }),
        onStored: (f) => counted.add(f.id),
      })
    }
    result.escalated = counted.size
  }
  return result
}

/**
 * Up to MAX_EACH alerts for one person, then one alert for the rest.
 * Returns how many follow-ups an alert that was stored covered.
 */
async function sendGroup(
  notifyMember: Notify,
  g: {
    accountId: string
    userId: string
    rows: ClaimedRow[]
    now: Date
    tz: string
    names: Map<string, string>
    one: (f: ClaimedRow) => { title: string; body: string; dedupeKey: string }
    rest: (n: number, first: ClaimedRow) => { title: string; body: string; link: string; dedupeKey: string }
    onStored?: (f: ClaimedRow) => void
  },
): Promise<number> {
  let covered = 0
  const each = g.rows.slice(0, MAX_EACH)
  const more = g.rows.slice(MAX_EACH)
  for (const f of each) {
    const r = await notifyMember({
      accountId: g.accountId,
      userId: g.userId,
      kind: 'reminder',
      ...g.one(f),
      fields: fieldsOf(f, g.names),
      link: linkOf(f),
      leadId: f.lead_id,
      now: g.now,
    })
    if (r.stored) {
      covered++
      g.onStored?.(f)
    }
  }
  if (more.length) {
    const r = await notifyMember({ accountId: g.accountId, userId: g.userId, kind: 'reminder', ...g.rest(more.length, more[0]), now: g.now })
    if (r.stored) {
      covered += more.length
      more.forEach((f) => g.onStored?.(f))
    }
  }
  return covered
}

/**
 * A follow-up on a lead that is closed, lost or won is a leftover, not a
 * promise anyone still has to keep. One without a lead counts.
 */
const LEAD_STILL_OPEN = Prisma.sql`(lead_id IS NULL OR EXISTS (
  SELECT 1 FROM leads l WHERE l.id = follow_ups.lead_id AND l.account_id = follow_ups.account_id
    AND l.status <> 'closed' AND l.lost_at IS NULL AND l.converted_at IS NULL
))`

/**
 * Takes up to PER_PASS follow-ups and stamps them in one statement; only the
 * rows this call stamped come back. A follow-up moved to a later time has a
 * stamp older than its new due time, so it counts again.
 */
async function claim(accountId: string, which: 'remind' | 'escalate', now: Date): Promise<ClaimedRow[]> {
  const stamp = now.toISOString()
  if (which === 'remind') {
    const due = new Date(now.getTime() - REMIND_AFTER_MS).toISOString()
    const oldest = new Date(now.getTime() - REMIND_WINDOW_MS).toISOString()
    return prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
      UPDATE follow_ups f SET reminded_at = ${stamp}::timestamptz
      WHERE f.id IN (
        SELECT id FROM follow_ups
        WHERE account_id = ${accountId}::uuid AND status = 'pending'
          AND due_at <= ${due}::timestamptz AND due_at > ${oldest}::timestamptz
          AND (reminded_at IS NULL OR reminded_at < due_at)
          AND ${LEAD_STILL_OPEN}
        ORDER BY due_at ASC
        LIMIT ${PER_PASS}
        FOR UPDATE SKIP LOCKED
      )
      AND f.account_id = ${accountId}::uuid AND f.status = 'pending'
      AND (f.reminded_at IS NULL OR f.reminded_at < f.due_at)
      RETURNING f.id, f.title, f.due_at, f.assigned_to, f.user_id, f.lead_id, f.contact_id, f.source, f.source_quote
    `)
  }
  const due = new Date(now.getTime() - ESCALATE_AFTER_MS).toISOString()
  const oldest = new Date(now.getTime() - ESCALATE_WINDOW_MS).toISOString()
  const remindedBy = new Date(now.getTime() - ESCALATE_GAP_MS).toISOString()
  return prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
    UPDATE follow_ups f SET escalated_at = ${stamp}::timestamptz
    WHERE f.id IN (
      SELECT id FROM follow_ups
      WHERE account_id = ${accountId}::uuid AND status = 'pending'
        AND due_at <= ${due}::timestamptz AND due_at > ${oldest}::timestamptz
        AND reminded_at IS NOT NULL AND reminded_at >= due_at AND reminded_at <= ${remindedBy}::timestamptz
        AND (escalated_at IS NULL OR escalated_at < due_at)
        AND ${LEAD_STILL_OPEN}
      ORDER BY due_at ASC
      LIMIT ${PER_PASS}
      FOR UPDATE SKIP LOCKED
    )
    AND f.account_id = ${accountId}::uuid AND f.status = 'pending'
    AND (f.escalated_at IS NULL OR f.escalated_at < f.due_at)
    RETURNING f.id, f.title, f.due_at, f.assigned_to, f.user_id, f.lead_id, f.contact_id, f.source, f.source_quote
  `)
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

async function contactNames(accountId: string, rows: ClaimedRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.contact_id).filter((v): v is string => !!v))]
  if (!ids.length) return new Map()
  const contacts = await prisma.contact.findMany({
    where: { account_id: accountId, id: { in: ids } },
    select: { id: true, name: true },
  })
  return new Map(contacts.filter((c) => c.name).map((c) => [c.id, c.name as string]))
}

/** Supervisors; with none, owners and admins. */
async function escalationPeople(accountId: string): Promise<string[]> {
  const pick = async (roles: AccountRole[]) =>
    (await prisma.profile.findMany({
      where: { account_id: accountId, account_role: { in: roles } },
      select: { user_id: true },
      take: MAX_ESCALATION_PEOPLE,
    })).map((p) => p.user_id)
  const sups = await pick(['supervisor'])
  return sups.length ? sups : pick(['owner', 'admin'])
}

function fieldsOf(f: ClaimedRow, names: Map<string, string>): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = []
  const name = f.contact_id ? names.get(f.contact_id) : undefined
  if (name) out.push({ label: 'Customer', value: name })
  if (f.source_quote) out.push({ label: f.source === 'staff_words' ? 'Team said' : 'Customer said', value: `"${f.source_quote}"` })
  return out
}

function linkOf(f: ClaimedRow): string {
  return f.lead_id ? `/leads/${f.lead_id}` : '/follow-ups?due=overdue&mine=1'
}

/**
 * A follow-up made from the customer's own words asks whether it happened (the
 * time may be a default 10:00 they never said); every other one asks for it
 * to be done.
 */
function remindText(f: ClaimedRow, tz: string): { title: string; body: string } {
  const when = dueText(f.due_at, tz)
  if (f.source === 'customer_words') {
    return { title: `Check: ${f.title}`, body: `The customer said this for ${when}. Check whether it happened, then mark it done or move it.` }
  }
  return { title: `Follow-up overdue: ${f.title}`, body: `It was due ${when} and is still open. Do it now, or move it to a new time.` }
}

/** "Tue, 22 Dec, 2:30 pm" in the business's zone. */
export function dueText(d: Date, tz: string): string {
  return d.toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz })
}
