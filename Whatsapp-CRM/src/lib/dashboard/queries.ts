import { prisma } from "@/lib/db";
import { isPlaceholderPhone } from "@/lib/contacts/validate";
import { businessTimezone } from "@/lib/ai/human-date";
import { dayKey } from "@/lib/audit/zoned";
import {
  DOW_SHORT_MON_FIRST,
  zonedDaysAgoStart,
  zonedLastNDayKeys,
  zonedMondayIndex,
} from './date-utils'
import {
  contactDayCounts,
  hotLeadDayCounts,
  messageDayCounts,
  responseTimeRows,
  sparkMessageDays,
  type ResponseRow,
} from './aggregates'
import type {
  ActivityItem,
  ConversationsSeriesPoint,
  CRMStats,
  MetricsBundle,
  ResponseTimeBucket,
  ResponseTimeSummary,
  Sparks,
} from './types'

// --- Whose work ---------------------------------------------------------
//
// `agentId` is set for an agent and null for anybody who manages the
// team. An agent's dashboard shows the same work their Inbox and Leads
// do — chats assigned to them, their own leads, follow-ups and tasks —
// never the whole account's. It used to count and list everything.

/** Conversations this person may see. */
function convWhere(accountId: string, agentId: string | null) {
  return { account_id: accountId, ...(agentId ? { assigned_agent_id: agentId } : {}) }
}

/** Contacts this person works: through a chat or a lead of theirs. */
function contactWhere(accountId: string, agentId: string | null) {
  if (!agentId) return { account_id: accountId }
  return {
    account_id: accountId,
    OR: [
      { conversations: { some: { assigned_agent_id: agentId } } },
      { leads: { some: { assigned_to: agentId } } },
    ],
  }
}

/** Leads, follow-ups and tasks: the ones assigned to this person. */
function ownedWhere(accountId: string, agentId: string | null) {
  return { account_id: accountId, ...(agentId ? { assigned_to: agentId } : {}) }
}

// --- 1. Metric cards ---------------------------------------------------

export async function loadMetrics(accountId: string, agentId: string | null = null): Promise<MetricsBundle> {
  // Days are the business's, not the server clock's (AGENTS.md rule 10).
  const tz = await businessTimezone(accountId)
  const todayStart = zonedDaysAgoStart(0, tz)
  const yesterdayStart = zonedDaysAgoStart(1, tz)

  const [
    openConvCur,
    newConvToday,
    newConvYesterday,
    newContactsToday,
    newContactsYesterday,
    messagesToday,
    messagesYesterday,
  ] = await Promise.all([
    prisma.conversation.count({ where: { ...convWhere(accountId, agentId), status: 'open' } }),
    prisma.conversation.count({ where: { ...convWhere(accountId, agentId), status: 'open', created_at: { gte: todayStart } } }),
    prisma.conversation.count({ where: { ...convWhere(accountId, agentId), status: 'open', created_at: { gte: yesterdayStart, lt: todayStart } } }),
    prisma.contact.count({ where: { ...contactWhere(accountId, agentId), created_at: { gte: todayStart } } }),
    prisma.contact.count({ where: { ...contactWhere(accountId, agentId), created_at: { gte: yesterdayStart, lt: todayStart } } }),
    prisma.message.count({
      where: {
        sender_type: 'agent',
        created_at: { gte: todayStart },
        conversation: convWhere(accountId, agentId),
      },
    }),
    prisma.message.count({
      where: {
        sender_type: 'agent',
        created_at: { gte: yesterdayStart, lt: todayStart },
        conversation: convWhere(accountId, agentId),
      },
    }),
  ])

  return {
    activeConversations: {
      current: openConvCur,
      previous: newConvToday - newConvYesterday,
    },
    newContactsToday: {
      current: newContactsToday,
      previous: newContactsYesterday,
    },
    messagesSentToday: {
      current: messagesToday,
      previous: messagesYesterday,
    },
  }
}

// --- 2. Conversations over time ---------------------------------------

export async function loadConversationsSeries(
  accountId: string,
  rangeDays: number,
  agentId: string | null = null,
): Promise<ConversationsSeriesPoint[]> {
  const tz = await businessTimezone(accountId)
  const start = zonedDaysAgoStart(rangeDays - 1, tz)

  // Counted by the database, per business day (see aggregates.ts).
  const counted = await messageDayCounts(accountId, agentId, start, tz)

  const keys = zonedLastNDayKeys(rangeDays, tz)
  const buckets = new Map<string, { incoming: number; outgoing: number }>()
  for (const k of keys) buckets.set(k, { incoming: 0, outgoing: 0 })

  for (const row of counted) {
    const bucket = buckets.get(row.day)
    if (!bucket) continue
    bucket.incoming += row.incoming
    bucket.outgoing += row.outgoing
  }

  return keys.map((day) => ({ day, ...(buckets.get(day) ?? { incoming: 0, outgoing: 0 }) }))
}

// --- 3. Response time by day of week ----------------------------------

export async function loadResponseTime(accountId: string, agentId: string | null = null): Promise<ResponseTimeSummary> {
  const tz = await businessTimezone(accountId)
  const fourteenDaysAgo = zonedDaysAgoStart(13, tz)

  const now = new Date()
  const thisWeekStart = zonedDaysAgoStart(zonedMondayIndex(now, tz), tz, now)
  const lastWeekStart = zonedDaysAgoStart(zonedMondayIndex(now, tz) + 7, tz, now)

  // Waits are paired and averaged by the database (see aggregates.ts).
  const rows = await responseTimeRows(accountId, agentId, fourteenDaysAgo, thisWeekStart, lastWeekStart, tz)

  const byDow = new Map<number, ResponseRow>()
  for (const r of rows) byDow.set(r.dow, r)
  const avg = (sum: number | null | undefined, n: number | undefined) => (!n ? null : (sum ?? 0) / n)

  const buckets: ResponseTimeBucket[] = Array.from({ length: 7 }, (_, dow) => {
    const r = byDow.get(dow)
    return { dow, avgMinutes: avg(r?.total, r?.samples), samples: r?.samples ?? 0 }
  })
  const sum = (pick: (r: ResponseRow) => number | null) => rows.reduce((t, r) => t + (pick(r) ?? 0), 0)

  void DOW_SHORT_MON_FIRST

  return {
    buckets,
    thisWeekAvg: avg(sum((r) => r.tw_sum), sum((r) => r.tw_n)),
    lastWeekAvg: avg(sum((r) => r.lw_sum), sum((r) => r.lw_n)),
  }
}

/**
 * Email-only contacts (created from an inbound email with no phone number)
 * get a "email:<address>" placeholder in `phone` — Contact.phone has no
 * NULL option in the schema (see the email webhook). Anywhere phone is
 * used as a human-facing fallback label, prefer the real email instead of
 * leaking that placeholder into the UI.
 */
function contactLabel(contact: { name?: string | null; phone?: string | null; email?: string | null } | null | undefined, fallback: string): string {
  if (!contact) return fallback
  if (contact.name) return contact.name
  if (contact.phone && !isPlaceholderPhone(contact.phone)) return contact.phone
  if (contact.email) return contact.email
  return fallback
}

/** First line of a message, short enough for one row. */
function preview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 70 ? `${line.slice(0, 69)}…` : line
}

// --- 4. Activity feed --------------------------------------------------

export async function loadActivity(
  accountId: string,
  limit = 20,
  /** Include what customers wrote. Off for agents: the feed spans the
   *  whole account, and an agent has no business reading a colleague's
   *  customers' messages from the dashboard. */
  withDetail = false,
  agentId: string | null = null,
): Promise<ActivityItem[]> {
  const [msgs, contacts, broadcasts, autoLogs] = await Promise.all([
    prisma.message.findMany({
      where: { sender_type: 'customer', conversation: convWhere(accountId, agentId) },
      select: {
        id: true,
        content_text: true,
        created_at: true,
        conversation_id: true,
        conversation: { select: { contact: { select: { name: true, phone: true, email: true } } } },
      },
      orderBy: { created_at: 'desc' },
      take: 10,
    }),
    prisma.contact.findMany({
      where: contactWhere(accountId, agentId),
      select: { id: true, name: true, phone: true, email: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: 10,
    }),
    // Broadcasts and automation runs are the account's, not an agent's.
    agentId ? [] : prisma.broadcast.findMany({
      where: { account_id: accountId },
      select: { id: true, name: true, status: true, total_recipients: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: 5,
    }),
    agentId ? [] : prisma.automationLog.findMany({
      where: { account_id: accountId },
      select: {
        id: true,
        trigger_event: true,
        status: true,
        created_at: true,
        automation: { select: { name: true } },
        contact: { select: { name: true, phone: true, email: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 10,
    }),
  ])

  const items: ActivityItem[] = []

  for (const m of msgs) {
    const who = contactLabel(m.conversation.contact, 'Unknown')
    items.push({
      id: `msg-${m.id}`,
      kind: 'message',
      text: `New message from ${who}`,
      at: m.created_at.toISOString(),
      href: `/inbox?c=${m.conversation_id}`,
      ...(withDetail && m.content_text ? { detail: preview(m.content_text) } : {}),
    })
  }

  for (const c of contacts) {
    items.push({
      id: `contact-${c.id}`,
      kind: 'contact',
      text: `New contact: ${contactLabel(c, 'Unknown')}`,
      at: c.created_at.toISOString(),
      href: '/contacts',
      detail: 'Contact added',
    })
  }

  for (const b of broadcasts) {
    const label =
      b.status === 'sent'
        ? `sent to ${b.total_recipients} contacts`
        : `${b.status} (${b.total_recipients} recipients)`
    items.push({
      id: `broadcast-${b.id}`,
      kind: 'broadcast',
      text: `Broadcast "${b.name}" ${label}`,
      at: b.created_at.toISOString(),
      href: '/broadcasts',
    })
  }

  for (const l of autoLogs) {
    const who = contactLabel(l.contact, 'a contact')
    const autoName = l.automation?.name || 'Automation'
    items.push({
      id: `auto-${l.id}`,
      kind: 'automation',
      text: `Automation "${autoName}" ${l.status === 'failed' ? 'failed for' : 'triggered for'} ${who}`,
      at: l.created_at.toISOString(),
    })
  }

  return items
    .sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0))
    .slice(0, limit)
}

// --- 5. CRM stats -------------------------------------------------------

export async function loadCRMStats(accountId: string, agentId: string | null = null): Promise<CRMStats> {
  const now = new Date()
  // Task.due_date is a calendar DATE (stored as that day at 00:00 UTC), so
  // it is compared with today's date in the business zone, not the instant.
  const tz = await businessTimezone(accountId)
  const today = new Date(`${dayKey(now, tz)}T00:00:00.000Z`)

  const [leadGroups, hotLeads, pendingFollowUps, overdueFollowUps, pendingTasks, overdueTasks, teamMembers] =
    await Promise.all([
      prisma.lead.groupBy({
        by: ['status'],
        where: ownedWhere(accountId, agentId),
        _count: { _all: true },
      }),
      // Score is stored as the label chosen in settings ("Hot", "hot"),
      // and an open lead is anything not closed — the old filter looked
      // for 'converted' and 'lost', statuses this app has never had.
      prisma.lead.count({
        where: { ...ownedWhere(accountId, agentId), score: { equals: 'hot', mode: 'insensitive' }, status: { not: 'closed' } },
      }),
      prisma.followUp.count({
        where: { ...ownedWhere(accountId, agentId), status: 'pending', due_at: { gte: now } },
      }),
      prisma.followUp.count({
        where: { ...ownedWhere(accountId, agentId), status: 'pending', due_at: { lt: now } },
      }),
      prisma.task.count({
        where: {
          ...ownedWhere(accountId, agentId),
          status: { in: ['todo', 'in_progress'] },
          due_date: { not: null, gte: today },
        },
      }),
      prisma.task.count({
        where: {
          ...ownedWhere(accountId, agentId),
          status: { in: ['todo', 'in_progress'] },
          due_date: { not: null, lt: today },
        },
      }),
      prisma.profile.count({
        where: { account_id: accountId, account_role: { in: ['owner', 'admin', 'supervisor', 'agent'] } },
      }),
    ])

  const leadsByStatus = leadGroups.map((g) => ({ status: g.status, count: g._count._all }))
  const totalLeads = leadsByStatus.reduce((sum, s) => sum + s.count, 0)

  return {
    leadsByStatus,
    totalLeads,
    hotLeads,
    pendingFollowUps,
    overdueFollowUps,
    pendingTasks,
    overdueTasks,
    teamMembers,
  }
}

// --- 6. Small trend lines for the headline cards ------------------------

export async function loadSparks(accountId: string, days = 7, agentId: string | null = null): Promise<Sparks> {
  const tz = await businessTimezone(accountId)
  const start = zonedDaysAgoStart(days - 1, tz)
  const keys = zonedLastNDayKeys(days, tz)
  const index = new Map(keys.map((k, i) => [k, i]))
  const zeros = () => keys.map(() => 0)

  const [messageDays, contactDays, hotDays] = await Promise.all([
    sparkMessageDays(accountId, agentId, start, tz),
    contactDayCounts(accountId, agentId, start, tz),
    hotLeadDayCounts(accountId, agentId, start, tz),
  ])

  const conversations = zeros()
  const messagesSent = zeros()
  const newContacts = zeros()
  const hotLeads = zeros()
  // A conversation counts once a day, on any day the customer wrote
  // (counted distinct by the database).
  for (const m of messageDays) {
    const i = index.get(m.day)
    if (i === undefined) continue
    conversations[i] += m.conversations
    messagesSent[i] += m.sent
  }
  for (const c of contactDays) {
    const i = index.get(c.day)
    if (i !== undefined) newContacts[i] += c.n
  }
  for (const l of hotDays) {
    const i = index.get(l.day)
    if (i !== undefined) hotLeads[i] += l.n
  }
  return { days: keys, conversations, newContacts, messagesSent, hotLeads }
}

// --- 7. New leads waiting for an agent -----------------------------------

/** Statuses an unassigned lead can have and still be in New Pool — the
 *  same list the Leads page's pool tab uses. */
const POOL_STATUSES = ['new', 'follow_up']

/**
 * What an agent should pick up next: leads in New Pool nobody has
 * claimed, and leads assigned to them they have not touched yet. The
 * dashboard's Leads button carries this number.
 */
export async function loadNewLeads(accountId: string, agentId: string): Promise<number> {
  return prisma.lead.count({
    where: {
      account_id: accountId,
      ai_suggested: false,
      OR: [
        { assigned_to: null, status: { in: POOL_STATUSES } },
        { assigned_to: agentId, status: 'new' },
      ],
    },
  })
}
