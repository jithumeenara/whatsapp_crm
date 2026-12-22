/**
 * Lead AI step 3, part A: a promise that was not kept is noticed.
 *
 * A follow-up still pending 30 minutes after its time tells the person it
 * was given to (or, with nobody assigned, the person who made it) - once
 * per due time. Still pending a day later, the workspace's supervisors are
 * told (the owners and admins when there is no supervisor), never the
 * person who was already reminded.
 *
 * Rules:
 *  - only inside the team's working hours, and only in modes that alert
 *    staff (Assist, Autopilot); Suggest sends nothing and claims nothing;
 *  - a follow-up that was already overdue for days when this was switched
 *    on is never reminded (REMIND_WINDOW_MS), so turning it on cannot flood
 *    anyone with old follow-ups;
 *  - each follow-up is claimed with a conditional UPDATE before anything is
 *    sent, so a second server or a restart never reminds twice; moving the
 *    follow-up to a new time makes it eligible again;
 *  - never throws: a server without migration 243 just never reminds.
 * No next/server imports: reachable from the sweeps started by server.ts.
 */
import { Prisma } from '@prisma/client'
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

let warned = false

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
  try {
    const remind = await claim(accountId, 'remind', now)
    const escalate = await claim(accountId, 'escalate', now)
    if (!remind.length && !escalate.length) return result

    const names = await contactNames(accountId, [...remind, ...escalate])
    const { notifyMember } = await import('@/lib/notifications/notify-member')

    for (const f of remind) {
      const r = await notifyMember({
        accountId,
        userId: f.assigned_to ?? f.user_id,
        kind: 'reminder',
        title: `Follow-up overdue: ${f.title}`,
        body: `It was due ${dueText(f.due_at, tz)} and is still open. Do it now, or move it to a new time.`,
        fields: fieldsOf(f, names),
        link: linkOf(f),
        leadId: f.lead_id,
        dedupeKey: `followup_due:${f.id}:${f.due_at.toISOString()}`,
        now,
      })
      if (r.stored) result.reminded++
    }

    if (escalate.length) {
      const people = await escalationPeople(accountId)
      for (const f of escalate) {
        const owner = f.assigned_to ?? f.user_id
        let told = false
        for (const userId of people) {
          if (userId === owner) continue
          const r = await notifyMember({
            accountId,
            userId,
            kind: 'reminder',
            title: `Follow-up still open a day late: ${f.title}`,
            body: `It was due ${dueText(f.due_at, tz)}. Its owner was reminded and it is still not done.`,
            fields: fieldsOf(f, names),
            link: linkOf(f),
            leadId: f.lead_id,
            dedupeKey: `followup_late:${f.id}:${f.due_at.toISOString()}`,
            now,
          })
          told = told || r.stored
        }
        if (told) result.escalated++
      }
    }
  } catch (err) {
    if (!warned) {
      warned = true
      console.warn('[promise-reminders] not run (migration 243 applied?):', err instanceof Error ? err.message : err)
    }
  }
  return result
}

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
      ORDER BY due_at ASC
      LIMIT ${PER_PASS}
      FOR UPDATE SKIP LOCKED
    )
    AND f.account_id = ${accountId}::uuid AND f.status = 'pending'
    AND (f.escalated_at IS NULL OR f.escalated_at < f.due_at)
    RETURNING f.id, f.title, f.due_at, f.assigned_to, f.user_id, f.lead_id, f.contact_id, f.source, f.source_quote
  `)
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
  const pick = async (roles: string[]) =>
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

/** "Tue 22 Dec, 2:30 pm" in the business's zone. */
export function dueText(d: Date, tz: string): string {
  return d.toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz })
}
