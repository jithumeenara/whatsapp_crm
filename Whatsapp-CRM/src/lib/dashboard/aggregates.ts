import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { zoneForSql } from '@/lib/reports/summary'

/**
 * The dashboard's heavy counts, done by the database.
 *
 * The chart, the sparklines and the response-time bars used to load every
 * message of the window into Node and count there, which grows with the
 * account's traffic. These return the few numbers the screen needs.
 *
 * Rules every query here follows:
 *  - account-scoped (the account id is always bound; an agent also narrows
 *    to their own chats / leads), exactly like convWhere / contactWhere /
 *    ownedWhere in queries.ts;
 *  - days are cut in the business's zone, never the server's or the
 *    database's (AGENTS.md rule 10);
 *  - counts are cast `::int`, because Prisma returns count(*) as bigint and
 *    binds JS numbers as bigint (Postgres functions reject that);
 *  - "Asia/Calcutta" is the old alias that some servers' Postgres does not
 *    know; it is asked for as "Asia/Kolkata".
 */

const knownZones = new Set<string>()

/** The zone as Postgres should read it (a name it knows, or an offset). */
export async function sqlZone(tz: string): Promise<Prisma.Sql> {
  const name = tz === 'Asia/Calcutta' ? 'Asia/Kolkata' : tz
  if (knownZones.has(name)) return Prisma.sql`${name}`
  const zone = await zoneForSql(prisma, name)
  // A name the database knows comes back as a bound value: remember it.
  if (zone.values.length === 1 && zone.values[0] === name) knownZones.add(name)
  return zone
}

/** Messages of the chats this person may see. */
function chatScope(accountId: string, agentId: string | null): Prisma.Sql {
  return Prisma.sql`c.account_id = ${accountId}::uuid${agentId ? Prisma.sql` AND c.assigned_agent_id = ${agentId}::uuid` : Prisma.empty}`
}

/** Contacts this person works: through a chat or a lead of theirs. */
function contactScope(accountId: string, agentId: string | null): Prisma.Sql {
  if (!agentId) return Prisma.sql`ct.account_id = ${accountId}::uuid`
  return Prisma.sql`ct.account_id = ${accountId}::uuid AND (
    EXISTS (SELECT 1 FROM conversations cv WHERE cv.contact_id = ct.id AND cv.assigned_agent_id = ${agentId}::uuid)
    OR EXISTS (SELECT 1 FROM leads lx WHERE lx.contact_id = ct.id AND lx.assigned_to = ${agentId}::uuid)
  )`
}

const DAY = Prisma.sql`'YYYY-MM-DD'`

/** Customer / team messages per business day since `start`. */
export async function messageDayCounts(
  accountId: string,
  agentId: string | null,
  start: Date,
  tz: string,
): Promise<Array<{ day: string; incoming: number; outgoing: number }>> {
  const zone = await sqlZone(tz)
  return prisma.$queryRaw<Array<{ day: string; incoming: number; outgoing: number }>>(Prisma.sql`
    SELECT to_char(m.created_at AT TIME ZONE ${zone}, ${DAY}) AS day,
           (count(*) FILTER (WHERE m.sender_type = 'customer'))::int AS incoming,
           (count(*) FILTER (WHERE m.sender_type <> 'customer'))::int AS outgoing
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE ${chatScope(accountId, agentId)} AND m.created_at >= ${start}::timestamptz
    GROUP BY 1`)
}

/** Per day: chats the customer wrote in (once each) and messages the team sent. */
export async function sparkMessageDays(
  accountId: string,
  agentId: string | null,
  start: Date,
  tz: string,
): Promise<Array<{ day: string; conversations: number; sent: number }>> {
  const zone = await sqlZone(tz)
  return prisma.$queryRaw<Array<{ day: string; conversations: number; sent: number }>>(Prisma.sql`
    SELECT to_char(m.created_at AT TIME ZONE ${zone}, ${DAY}) AS day,
           count(DISTINCT m.conversation_id) FILTER (WHERE m.sender_type = 'customer')::int AS conversations,
           (count(*) FILTER (WHERE m.sender_type = 'agent'))::int AS sent
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE ${chatScope(accountId, agentId)} AND m.created_at >= ${start}::timestamptz
    GROUP BY 1`)
}

/** New contacts per business day since `start`. */
export async function contactDayCounts(
  accountId: string,
  agentId: string | null,
  start: Date,
  tz: string,
): Promise<Array<{ day: string; n: number }>> {
  const zone = await sqlZone(tz)
  return prisma.$queryRaw<Array<{ day: string; n: number }>>(Prisma.sql`
    SELECT to_char(ct.created_at AT TIME ZONE ${zone}, ${DAY}) AS day, count(*)::int AS n
    FROM contacts ct
    WHERE ${contactScope(accountId, agentId)} AND ct.created_at >= ${start}::timestamptz
    GROUP BY 1`)
}

/** New hot leads per business day since `start` ("Hot" and "hot" alike). */
export async function hotLeadDayCounts(
  accountId: string,
  agentId: string | null,
  start: Date,
  tz: string,
): Promise<Array<{ day: string; n: number }>> {
  const zone = await sqlZone(tz)
  return prisma.$queryRaw<Array<{ day: string; n: number }>>(Prisma.sql`
    SELECT to_char(l.created_at AT TIME ZONE ${zone}, ${DAY}) AS day, count(*)::int AS n
    FROM leads l
    WHERE l.account_id = ${accountId}::uuid${agentId ? Prisma.sql` AND l.assigned_to = ${agentId}::uuid` : Prisma.empty}
      AND lower(l.score) = 'hot' AND l.created_at >= ${start}::timestamptz
    GROUP BY 1`)
}

export interface ResponseRow {
  /** 0 = Monday … 6 = Sunday, of the day the customer wrote, in the business zone. */
  dow: number
  samples: number
  /** Sum of the waits, in minutes. */
  total: number
  tw_n: number
  tw_sum: number | null
  lw_n: number
  lw_sum: number | null
}

/**
 * How long a customer waited, per weekday. A wait starts at the first
 * message of a run of customer messages and ends at the next message from
 * anybody else (agent, bot or system); a reply with nobody waiting counts
 * for nothing. `k` numbers the non-customer messages of a chat, so a run
 * of customer messages and the reply that closes it share one `k`.
 */
export async function responseTimeRows(
  accountId: string,
  agentId: string | null,
  since: Date,
  thisWeekStart: Date,
  lastWeekStart: Date,
  tz: string,
): Promise<ResponseRow[]> {
  const zone = await sqlZone(tz)
  const rows = await prisma.$queryRaw<ResponseRow[]>(Prisma.sql`
    WITH msgs AS (
      SELECT m.conversation_id, m.id, m.created_at, (m.sender_type = 'customer') AS is_c
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE ${chatScope(accountId, agentId)} AND m.created_at >= ${since}::timestamptz
    ), seq AS (
      SELECT conversation_id, created_at, is_c,
             sum((NOT is_c)::int) OVER (PARTITION BY conversation_id ORDER BY created_at, id) - (NOT is_c)::int AS k
      FROM msgs
    ), runs AS (
      SELECT min(created_at) FILTER (WHERE is_c) AS customer_at,
             min(created_at) FILTER (WHERE NOT is_c) AS response_at
      FROM seq GROUP BY conversation_id, k
    ), waits AS (
      SELECT customer_at, EXTRACT(EPOCH FROM (response_at - customer_at)) / 60 AS minutes
      FROM runs WHERE customer_at IS NOT NULL AND response_at IS NOT NULL
    )
    SELECT (EXTRACT(ISODOW FROM customer_at AT TIME ZONE ${zone})::int - 1) AS dow,
           count(*)::int AS samples,
           sum(minutes)::float8 AS total,
           (count(*) FILTER (WHERE customer_at >= ${thisWeekStart}::timestamptz))::int AS tw_n,
           (sum(minutes) FILTER (WHERE customer_at >= ${thisWeekStart}::timestamptz))::float8 AS tw_sum,
           (count(*) FILTER (WHERE customer_at >= ${lastWeekStart}::timestamptz AND customer_at < ${thisWeekStart}::timestamptz))::int AS lw_n,
           (sum(minutes) FILTER (WHERE customer_at >= ${lastWeekStart}::timestamptz AND customer_at < ${thisWeekStart}::timestamptz))::float8 AS lw_sum
    FROM waits
    WHERE minutes >= 0
    GROUP BY 1`)
  return rows
}
