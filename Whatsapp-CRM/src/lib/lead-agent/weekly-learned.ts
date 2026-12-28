/**
 * Lead AI step 7e: the weekly "what I learned" report.
 *
 * Two halves, both written by code (no AI):
 *  - What the agent did in the period: reply drafts written and what the
 *    team did with them, messages Autopilot sent, win-back drafts, booking
 *    replies, payment links (sent, paid) and fake-looking leads.
 *  - What it has learned from this business's own closed leads: which
 *    sources and ads win more or less often (step 6a), who closes which
 *    source best (6b, with names), the reply style of won chats (6c) and the
 *    hours customers write most (6e, all customers together).
 *
 * Counts only: never a customer's name, number or message. Staff names
 * appear, so the report is for owners and admins only (the Monday message
 * and GET /api/lead-agent/learned both keep to that).
 *
 * Sent on Monday after the morning brief time, for the week that just
 * closed, once (claimed in lead_agent_actions). The settings tab shows the
 * last seven days.
 *
 * No next/server imports: reachable from the sweep started by server.ts.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'
import { learnedPoints, MIN_CLOSED, sourceLabel, type WinStats } from '@/lib/leads/win-lift'
import { CLOSER_DAYS, MIN_SOURCE_CLOSED, SMOOTH } from './best-closer'
import type { BestStyle } from './best-style'
import { localDate, zonedInstant } from '@/lib/agents/zoned-time'

export const LEARNED_ACTION = 'weekly_learned'
/** A person needs this many closed leads of a source before they can be its best closer. */
export const MIN_PERSON_CLOSED = 5
/** The best closer's (smoothed) rate must beat the team's by this share. */
export const CLOSER_LIFT = 1.2
export const MAX_CLOSERS = 3
export const MAX_SOURCE_LESSONS = 3
/** Customer day-hours needed before saying when customers write. */
export const MIN_BUSY_SAMPLES = 20
export const MIN_BUSY_SHARE = 0.3
const DAY = 86_400_000
/** Telegram notices are cut at 1500 characters (sendTelegramAdminNotice). */
const MAX_TEXT = 1500

export interface DidCounts {
  drafts: { written: number; sent: number; edited: number; rejected: number; waiting: number }
  autoSent: number
  winBack: { written: number; sent: number }
  bookings: { written: number; sent: number }
  payments: { cards: number; sent: number; paid: number }
  fake: { flagged: number; cleared: number }
}

export interface CountRow {
  action: string
  status: string
  edited: boolean
  win_back: boolean
  booking: boolean
  paid: boolean
  /** A person approved it (decide.ts). A draft_message sent without it went out by Autopilot. */
  by_human?: boolean
  n: number
}

export interface SourceLesson { text: string; points: number }
export interface CloserLesson { name: string; source: string; won: number; closed: number; teamWon: number; teamClosed: number }
export interface BusyHours { from: number; to: number; share: number; samples: number }

export interface Learned {
  /** Closed leads the lessons come from (last 180 days). */
  closedLeads: number
  sources: SourceLesson[]
  closers: CloserLesson[]
  style: BestStyle | null
  busy: BusyHours | null
}

export interface LearnedReport {
  from: string
  to: string
  /** The first and last local day covered, YYYY-MM-DD. */
  days: { first: string; last: string }
  /** A part could not be read: the report says so instead of showing zeros as facts. */
  partial: boolean
  did: DidCounts
  learned: Learned
}

const SENT = new Set(['sent', 'approved'])
const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)

/** Rows grouped by action, status and payload flags → the "what I did" counts. Pure. */
export function tallyActions(rows: CountRow[], fake: { flagged: number; cleared: number }): DidCounts {
  const did: DidCounts = {
    drafts: { written: 0, sent: 0, edited: 0, rejected: 0, waiting: 0 },
    autoSent: 0,
    winBack: { written: 0, sent: 0 },
    bookings: { written: 0, sent: 0 },
    payments: { cards: 0, sent: 0, paid: 0 },
    fake: { flagged: num(fake.flagged), cleared: num(fake.cleared) },
  }
  for (const r of rows) {
    const n = num(r.n)
    if (n === 0) continue
    // "skipped" = not sent and closed (could not be prepared, replaced by a newer one, offer ended): left out.
    if (r.status === 'skipped') continue
    const sent = SENT.has(r.status)
    if (r.action === 'draft_message') {
      // Autopilot sent it itself: counted once, from its send_message row, never as the team's.
      if (sent && !r.by_human) continue
      did.drafts.written += n
      if (sent) did.drafts.sent += n
      if (sent && r.edited) did.drafts.edited += n
      if (r.status === 'rejected') did.drafts.rejected += n
      if (r.status === 'draft') did.drafts.waiting += n
      if (r.win_back) { did.winBack.written += n; if (sent) did.winBack.sent += n }
      if (r.booking) { did.bookings.written += n; if (sent) did.bookings.sent += n }
    } else if (r.action === 'send_message') {
      if (sent) did.autoSent += n
    } else if (r.action === 'payment_link') {
      did.payments.cards += n
      if (sent) did.payments.sent += n
      if (sent && r.paid) did.payments.paid += n
    }
  }
  return did
}

/** The sources and ads that win clearly more (up to two) or less (one) often. Pure. */
export function sourceLessons(stats: WinStats | null): SourceLesson[] {
  if (!stats || stats.closed < MIN_CLOSED) return []
  const all: SourceLesson[] = []
  for (const key of stats.bySource.keys()) {
    const p = learnedPoints(stats, { source: key, adId: null })
    if (p) all.push(p)
  }
  for (const key of stats.byAd.keys()) {
    const p = learnedPoints(stats, { source: null, adId: key })
    if (p) all.push(p)
  }
  const up = all.filter((l) => l.points > 0).sort((a, b) => b.points - a.points).slice(0, MAX_SOURCE_LESSONS - 1)
  const down = all.filter((l) => l.points < 0).sort((a, b) => a.points - b.points).slice(0, 1)
  return [...up, ...down]
}

export interface CloserRow { user_id: string; name: string | null; source: string | null; closed: number; won: number }

/** For each of the busiest sources, the one person who clearly wins it most often. Pure. */
export function pickClosers(rows: CloserRow[]): CloserLesson[] {
  const bySource = new Map<string, CloserRow[]>()
  for (const r of rows) {
    const src = (r.source ?? '').trim().toLowerCase()
    if (!src || num(r.closed) === 0) continue
    const list = bySource.get(src) ?? []
    list.push(r)
    bySource.set(src, list)
  }
  const out: CloserLesson[] = []
  for (const [src, list] of bySource) {
    const teamClosed = list.reduce((s, r) => s + num(r.closed), 0)
    const teamWon = list.reduce((s, r) => s + Math.min(num(r.won), num(r.closed)), 0)
    if (teamClosed < MIN_SOURCE_CLOSED || teamWon === 0 || list.length < 2) continue
    const p = teamWon / teamClosed
    const rate = (r: CloserRow) => (Math.min(num(r.won), num(r.closed)) + SMOOTH * p) / (num(r.closed) + SMOOTH)
    const ranked = list.filter((r) => num(r.closed) >= MIN_PERSON_CLOSED).sort((a, b) => rate(b) - rate(a))
    const best = ranked[0]
    if (!best || rate(best) < p * CLOSER_LIFT) continue
    // A tie is not a "best" closer.
    if (ranked[1] && rate(ranked[1]) >= rate(best) - 0.005) continue
    const name = cleanLine(maskPhones(String(best.name ?? '')), 40)
    if (!name) continue
    out.push({ name, source: src, won: Math.min(num(best.won), num(best.closed)), closed: num(best.closed), teamWon, teamClosed })
  }
  return out.sort((a, b) => b.teamClosed - a.teamClosed).slice(0, MAX_CLOSERS)
}

/** The busiest three-hour stretch of customers' messages, from 24 hourly counts. Pure. */
export function busyStretch(counts: number[]): BusyHours | null {
  if (!Array.isArray(counts) || counts.length !== 24) return null
  const c = counts.map(num)
  const samples = c.reduce((s, n) => s + n, 0)
  if (samples < MIN_BUSY_SAMPLES) return null
  let start = 0
  let best = -1
  for (let h = 0; h < 24; h++) {
    const w = c[h] + c[(h + 1) % 24] + c[(h + 2) % 24]
    if (w > best) { best = w; start = h }
  }
  const share = best / samples
  if (share < MIN_BUSY_SHARE) return null
  return { from: start, to: (start + 3) % 24, share, samples }
}

function hourLabel(h: number): string {
  const x = ((Math.floor(h) % 24) + 24) % 24
  if (x === 0) return 'midnight'
  if (x === 12) return 'noon'
  return `${x % 12} ${x < 12 ? 'am' : 'pm'}`
}

const pct = (x: number) => `${Math.round(x * 100)}%`
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`

function dayLabel(day: string): string {
  const [y, m, d] = String(day).split('-').map(Number)
  if (!y || !m || !d) return ''
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** "What I did" lines. Pure. */
export function didLines(d: DidCounts): string[] {
  const lines: string[] = []
  if (d.drafts.written > 0) {
    const parts = [`your team sent ${d.drafts.sent}${d.drafts.edited > 0 ? ` (${d.drafts.edited} edited first)` : ''}`]
    if (d.drafts.rejected > 0) parts.push(`turned down ${d.drafts.rejected}`)
    if (d.drafts.waiting > 0) parts.push(`${d.drafts.waiting} still waiting`)
    lines.push(`Wrote ${plural(d.drafts.written, 'reply draft')}: ${parts.join(', ')}.`)
  }
  if (d.autoSent > 0) lines.push(`Sent ${plural(d.autoSent, 'message')} on its own (Autopilot).`)
  if (d.winBack.written > 0) lines.push(`Win-back: ${plural(d.winBack.written, 'draft')} for lost leads, ${d.winBack.sent} sent.`)
  if (d.bookings.written > 0) lines.push(`Booking replies with free times: ${d.bookings.written}, ${d.bookings.sent} sent.`)
  if (d.payments.cards > 0) lines.push(`Payment links: ${d.payments.cards} suggested, ${d.payments.sent} sent, ${d.payments.paid} paid.`)
  if (d.fake.flagged > 0 || d.fake.cleared > 0) {
    lines.push([
      ...(d.fake.flagged > 0 ? [`Flagged ${plural(d.fake.flagged, 'fake-looking lead')}.`] : []),
      ...(d.fake.cleared > 0 ? [`Your team marked ${plural(d.fake.cleared, 'flagged lead')} as real.`] : []),
    ].join(' '))
  }
  return lines
}

function styleLine(s: BestStyle): string {
  const parts = [
    `about ${s.words} words`,
    s.sentences === 1 ? 'one sentence' : 'two short sentences',
    s.endsWithQuestion ? 'ending with a question' : 'not pressing for an answer',
    ...(s.usesName ? ['using the first name'] : []),
    s.emoji === 'none' ? 'no emojis' : s.emoji === 'some' ? 'an emoji now and then' : 'a friendly emoji',
  ]
  return `In chats that ended in a sale (${s.won}), your team's replies are ${parts.join(', ')}. My drafts follow that.`
}

/** "What I learned" lines. `withNames` false leaves out the best-closer lines. Pure. */
export function learnedLines(l: Learned, withNames: boolean): string[] {
  const lines: string[] = l.sources.map((s) => `${s.text}.`)
  if (withNames) {
    for (const c of l.closers) {
      const what = sourceLabel(c.source)
      lines.push(`${c.name} wins ${what.charAt(0).toLowerCase()}${what.slice(1)} most often: ${c.won} of ${c.closed} (${pct(c.won / c.closed)}) vs ${pct(c.teamWon / c.teamClosed)} for the team.`)
    }
  }
  if (l.style) lines.push(styleLine(l.style))
  if (l.busy) lines.push(`Customers wrote most between ${hourLabel(l.busy.from)} and ${hourLabel(l.busy.to)} (${pct(l.busy.share)} of their messaging hours).`)
  return lines
}

/** The Monday message (Telegram and the bell's detail). Pure. */
export function composeLearned(r: LearnedReport, link: string): string {
  const first = dayLabel(r.days.first)
  const last = dayLabel(r.days.last)
  const out = [`🧠 *Lead AI — what I learned*${first && last ? ` (${first} to ${last})` : ''}`]
  const did = didLines(r.did)
  out.push('', '*What I did*', ...(did.length > 0 ? did.map((x) => `• ${x}`) : [r.partial ? '• Could not be loaded.' : '• Nothing needed doing.']))
  const learned = learnedLines(r.learned, true)
  out.push('', '*What I learned*')
  if (learned.length > 0) out.push(...learned.map((x) => `• ${x}`))
  if (!r.partial && r.learned.closedLeads < MIN_CLOSED) {
    out.push(`• Still learning: ${plural(r.learned.closedLeads, 'closed lead')} in the last ${CLOSER_DAYS} days; source and ad patterns start at ${MIN_CLOSED}.`)
  } else if (learned.length === 0) {
    out.push(r.partial ? '• Could not be loaded.' : '• No clear pattern yet.')
  }
  // The warning and the link always fit: the body is cut (at a whole line) to leave room for them.
  const tail: string[] = []
  if (r.partial) tail.push('', '⚠️ Some numbers could not be loaded, so this report may be incomplete.')
  if (link) tail.push('', `More: ${link}`)
  const room = MAX_TEXT - tail.join('\n').length - 1
  let body = out.join('\n')
  if (body.length > room) body = body.slice(0, Math.max(0, body.lastIndexOf('\n', room)))
  return [body, ...tail].join('\n').slice(0, MAX_TEXT)
}

/** One short line for the bell (it keeps 400 characters). Pure. */
export function learnedBellBody(r: LearnedReport): string {
  const d = r.did
  const parts: string[] = []
  if (d.drafts.written > 0) parts.push(`${d.drafts.written} drafts (${d.drafts.sent} sent)`)
  if (d.payments.paid > 0) parts.push(`${d.payments.paid} payment${d.payments.paid === 1 ? '' : 's'} received`)
  if (d.fake.flagged > 0) parts.push(`${d.fake.flagged} fake-looking`)
  const lessons = r.learned.sources.length + r.learned.closers.length + (r.learned.style ? 1 : 0) + (r.learned.busy ? 1 : 0)
  parts.push(lessons > 0 ? `${lessons} thing${lessons === 1 ? '' : 's'} learned` : 'still learning')
  return parts.join(' · ')
}

// ---- Loaders (never throw: a part that fails is left empty) ----

async function loadDid(accountId: string, from: Date, to: Date): Promise<{ did: DidCounts; failed: boolean }> {
  let failed = false
  const [rows, fake] = await Promise.all([
    prisma.$queryRaw<CountRow[]>(Prisma.sql`
      SELECT a.action, a.status,
        coalesce(a.payload->>'edited', '') = 'true' AS edited,
        (a.payload ? 'win_back_offer_id') AS win_back,
        coalesce(a.payload->>'booking_reply', '') = 'true' AS booking,
        coalesce(a.payload->>'paid', '') = 'true' AS paid,
        coalesce(a.payload->>'by_human', '') = 'true' AS by_human,
        count(*)::int AS n
      FROM lead_agent_actions a
      WHERE a.account_id = ${accountId}::uuid
        AND a.action IN ('draft_message', 'send_message', 'payment_link')
        AND a.created_at >= ${from} AND a.created_at < ${to}
      GROUP BY 1, 2, 3, 4, 5, 6, 7
    `).catch((err) => { failed = true; console.warn('[lead-agent] weekly counts not loaded:', err instanceof Error ? err.message : err); return [] as CountRow[] }),
    Promise.all([
      prisma.leadFakeFlag.count({ where: { account_id: accountId, flagged_at: { gte: from, lt: to } } }),
      prisma.leadFakeFlag.count({ where: { account_id: accountId, cleared_at: { gte: from, lt: to } } }),
    ]).catch((err) => { failed = true; console.warn('[lead-agent] weekly fake counts not loaded:', err instanceof Error ? err.message : err); return [0, 0] }),
  ])
  return { did: tallyActions(rows, { flagged: fake[0], cleared: fake[1] }), failed }
}

async function loadCloserRows(accountId: string, now: Date): Promise<CloserRow[]> {
  const since = new Date(now.getTime() - CLOSER_DAYS * DAY).toISOString()
  // Only people still in this workspace (a removed member sits in a holding account), never AI-suggested or hidden leads.
  return prisma.$queryRaw<CloserRow[]>(Prisma.sql`
    SELECT l.assigned_to::text AS user_id, max(p.full_name) AS name, lower(btrim(l.source)) AS source,
      count(*)::int AS closed, count(*) FILTER (WHERE l.converted_at IS NOT NULL)::int AS won
    FROM leads l
    JOIN profiles p ON p.user_id = l.assigned_to AND p.account_id = l.account_id
    WHERE l.account_id = ${accountId}::uuid AND l.status = 'closed' AND l.is_hidden = false AND l.ai_suggested = false
      AND l.assigned_to IS NOT NULL AND coalesce(btrim(l.source), '') <> ''
      AND (l.converted_at >= ${since}::timestamptz OR (l.converted_at IS NULL AND l.lost_at >= ${since}::timestamptz))
    GROUP BY l.assigned_to, lower(btrim(l.source))
    ORDER BY closed DESC
    LIMIT 500
  `)
}

async function loadBusyCounts(accountId: string, from: Date, to: Date, tz: string, now: Date): Promise<number[]> {
  const { zoneForSql } = await import('@/lib/reports/summary')
  const zone = await zoneForSql(prisma, tz, now)
  // One per customer, day and hour: ten messages in a minute are one sign, not ten.
  const rows = await prisma.$queryRaw<Array<{ h: number; n: number }>>(Prisma.sql`
    SELECT x.h, count(*)::int AS n FROM (
      SELECT DISTINCT c.contact_id, (m.created_at AT TIME ZONE ${zone})::date AS d,
        extract(hour FROM (m.created_at AT TIME ZONE ${zone}))::int AS h
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ${accountId}::uuid AND m.sender_type = 'customer' AND m.deleted_at IS NULL
        AND m.created_at >= ${from} AND m.created_at < ${to}
    ) x
    GROUP BY x.h
  `)
  const counts = new Array<number>(24).fill(0)
  for (const r of rows) {
    const h = Number(r.h)
    if (Number.isInteger(h) && h >= 0 && h <= 23) counts[h] = num(Number(r.n))
  }
  return counts
}

function quiet<T>(what: string, fallback: T, onFail: () => void) {
  return (err: unknown): T => {
    onFail()
    console.warn(`[lead-agent] weekly ${what} not loaded:`, err instanceof Error ? err.message : err)
    return fallback
  }
}

/** The report for [from, to). Never throws. */
export async function buildLearnedReport(accountId: string, from: Date, to: Date, tz: string, now: Date): Promise<LearnedReport> {
  const [{ loadWinStats }, { loadBestStyle }] = await Promise.all([import('@/lib/leads/lead-points-store'), import('./best-style')])
  let failed = false
  const fail = () => { failed = true }
  const [didRes, stats, closerRows, style, busy] = await Promise.all([
    loadDid(accountId, from, to),
    // loadWinStats never throws: null means it could not read the leads (no leads gives zero counts).
    loadWinStats(accountId, now).catch(quiet('win stats', null, fail)),
    loadCloserRows(accountId, now).catch(quiet('closers', [] as CloserRow[], fail)),
    loadBestStyle({ accountId, channel: 'whatsapp', source: null, now }).catch(quiet('style', null, fail)),
    loadBusyCounts(accountId, from, to, tz, now).catch(quiet('busy hours', new Array<number>(24).fill(0), fail)),
  ])
  const did = didRes.did
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    days: { first: localDate(tz, from) ?? '', last: localDate(tz, new Date(to.getTime() - 1)) ?? '' },
    partial: failed || didRes.failed || stats === null,
    did,
    learned: {
      closedLeads: stats?.closed ?? 0,
      sources: sourceLessons(stats),
      closers: pickClosers(closerRows),
      style,
      busy: busyStretch(busy),
    },
  }
}

/**
 * The Monday of this week when today is Monday to Wednesday, else null: a team
 * closed on Monday (or a holiday) still gets last week's report on its next open day.
 */
export function reportMonday(localDay: string): string | null {
  const [y, m, d] = String(localDay).split('-').map(Number)
  if (!y || !m || !d) return null
  const day = new Date(Date.UTC(y, m - 1, d))
  const wd = day.getUTCDay()
  if (wd < 1 || wd > 3) return null
  return new Date(Date.UTC(y, m - 1, d - (wd - 1))).toISOString().slice(0, 10)
}

/** The local Monday's date → the week that just closed, as instants in the business zone. */
export function closedWeek(localMonday: string, tz: string): { from: Date; to: Date } | null {
  const [y, m, d] = localMonday.split('-').map(Number)
  if (!y || !m || !d) return null
  const prev = new Date(Date.UTC(y, m - 1, d - 7)).toISOString().slice(0, 10)
  return zonedRange(prev, localMonday, tz)
}

function zonedRange(fromDay: string, toDay: string, tz: string): { from: Date; to: Date } | null {
  const from = zonedInstant(tz, fromDay, '00:00')
  const to = zonedInstant(tz, toDay, '00:00')
  return from && to && from < to ? { from, to } : null
}

/** The tab's range: today and the six local days before it, up to now. */
export function lastSevenDays(now: Date, tz: string): { from: Date; to: Date } {
  const today = localDate(tz, now)
  const [y, m, d] = String(today ?? '').split('-').map(Number)
  const first = y && m && d ? new Date(Date.UTC(y, m - 1, d - 6)).toISOString().slice(0, 10) : null
  const from = first ? zonedInstant(tz, first, '00:00') : null
  return { from: from && from < now ? from : new Date(now.getTime() - 7 * DAY), to: now }
}

function settingsLink(): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
  return /^https?:\/\//.test(base) ? `${base}/settings?tab=ai-agents` : ''
}

/**
 * Monday (or the next open day up to Wednesday): last week's report to owners
 * and admins — the bell (each) and Telegram (Admin Chat alerts, owners/admins
 * only). Once a week, claimed first; a failure after the claim marks the row
 * skipped, so the log says it was not sent. Returns 1 when sent. Never throws.
 */
export async function weeklyLearned(accountId: string, now: Date, tz: string, deps?: {
  claim?: (dayKey: string) => Promise<string | null>
  finish?: (id: string, reason: string) => Promise<void>
  build?: typeof buildLearnedReport
}): Promise<number> {
  let claimed: string | null = null
  try {
    const today = localDate(tz, now)
    const monday = today ? reportMonday(today) : null
    if (!monday) return 0
    const week = closedWeek(monday, tz)
    if (!week) return 0
    const claim = deps?.claim ?? (async (day: string) => {
      const { claimAction } = await import('./store')
      return claimAction({ accountId, leadId: null, action: LEARNED_ACTION, status: 'done', reason: 'What I learned last week', dayKey: day })
    })
    claimed = await claim(monday)
    if (!claimed) return 0
    const report = await (deps?.build ?? buildLearnedReport)(accountId, week.from, week.to, tz, now)
    const text = composeLearned(report, settingsLink())
    const people = await prisma.profile.findMany({
      where: { account_id: accountId, account_role: { in: ['owner', 'admin'] } },
      select: { user_id: true },
    })
    const { notifyMember } = await import('@/lib/notifications/notify-member')
    await Promise.all(people.map((p) => notifyMember({
      accountId, userId: p.user_id, kind: 'reminder', title: 'Lead AI: what I learned last week',
      body: learnedBellBody(report), link: '/settings?tab=ai-agents', dedupeKey: `lead-learned:${monday}`,
      skipTelegram: true, skipPush: true, now,
    })))
    const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
    await sendTelegramAdminNotice(accountId, text, now)
    return 1
  } catch (err) {
    console.error('[lead-agent] weekly report failed:', err instanceof Error ? err.message : err)
    if (claimed) {
      const id = claimed
      const finish = deps?.finish ?? (async (rowId: string, reason: string) => {
        const { finishAction } = await import('./store')
        await finishAction(accountId, rowId, 'skipped', reason)
      })
      await finish(id, 'Not sent: the report could not be prepared.').catch(() => {})
    }
    return 0
  }
}
