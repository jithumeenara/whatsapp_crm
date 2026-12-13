import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { canViewAllLeads, type AccountRole } from '@/lib/auth/roles'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { zonedDaysAgoStart } from '@/lib/dashboard/date-utils'
import { summarise, callToChange, type StageChange, type Performance } from '@/lib/leads/performance'
import { NextResponse, type NextRequest } from 'next/server'

/**
 * GET /api/dashboard/performance?days=7
 *
 * What this person did — or, for somebody who can see the whole
 * account, what everybody did.
 *
 * The figures follow the Reports definitions (lib/reports/summary.ts) so
 * the Dashboard and Reports never give two answers: calls are logged
 * `call` activities, won/lost are credited to whoever closed the lead,
 * and only agents, supervisors, admins and owners are listed. The window
 * is a rolling N days ending today, not a calendar week.
 *
 * ── Why an agent's own numbers are not optional ─────────────────────
 *
 * An agent sees only their own row and cannot ask for anybody else's.
 * Not because the figures are secret — a supervisor will discuss them
 * openly — but because a screen that lets one agent look up another's
 * conversion rate turns a working tool into a scoreboard, and the first
 * thing a scoreboard changes is which leads people pick.
 *
 * ── Why the window is a parameter ───────────────────────────────────
 *
 * A day is too short to mean anything — one closed lead swings the
 * conversion rate by fifty points — and a quarter is too long to act
 * on. Seven days is the default because it contains a full week of
 * whatever this business's rhythm is.
 */

/** A sensible week, and a ceiling so one request cannot read a year. */
const DEFAULT_DAYS = 7
const MAX_DAYS = 90
/** The people Reports lists. */
const REPORT_ROLES: AccountRole[] = ['agent', 'supervisor', 'admin', 'owner']

interface Row extends Performance {
  user_id: string
  full_name: string
}

/** When the first call was logged, as Reports reads it. Only a note depends on it, so a failure is not fatal. */
async function firstLoggedCall(accountId: string): Promise<Date | null | undefined> {
  try {
    const row = await prisma.leadActivity.findFirst({ where: { account_id: accountId, type: 'call' }, orderBy: { created_at: 'asc' }, select: { created_at: true } })
    return row?.created_at ?? null
  } catch (err) {
    console.error('[dashboard-performance] first call lookup failed:', err instanceof Error ? err.message : err)
    return undefined // unknown: say nothing about calls rather than "none recorded"
  }
}

const day = (d: Date, tz: string) => d.toLocaleDateString('en-CA', { timeZone: tz })

type Counts = Array<{ assigned_to?: string | null; closed_by?: string | null; _count: { _all: number } }>

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRole('agent')
    assertPageAccess(ctx, '/dashboard')

    const asked = Number(req.nextUrl.searchParams.get('days'))
    const days = Number.isFinite(asked) && asked > 0
      ? Math.min(Math.floor(asked), MAX_DAYS)
      : DEFAULT_DAYS
    // N days = today plus the N-1 before it, from the business's midnight
    // (never the server clock's hour).
    const tz = await businessTimezone(ctx.accountId)
    const since = zonedDaysAgoStart(days - 1, tz)

    // A supervisor or above gets everybody; an agent gets themselves,
    // whatever they ask for.
    const canSeeTeam = canViewAllLeads(ctx.role)

    const people = canSeeTeam
      ? await prisma.profile.findMany({
          where: { account_id: ctx.accountId, account_role: { in: REPORT_ROLES } },
          select: { user_id: true, full_name: true, account_role: true },
          orderBy: { full_name: 'asc' },
        })
      : [{ user_id: ctx.userId, full_name: '', account_role: ctx.role }]

    const userIds = people.map((p) => p.user_id)

    // Won and lost as Reports counts them (summary.ts agents()): closed,
    // not hidden, credited to COALESCE(closed_by, assigned_to); lost only
    // when it never converted. COALESCE cannot be grouped on, so the
    // credit is read in two queries and added up below.
    const closedBase = { account_id: ctx.accountId, status: 'closed', is_hidden: false }
    const wonBase = { ...closedBase, converted_at: { gte: since } }
    const lostBase = { ...closedBase, converted_at: null, lost_at: { gte: since } }

    const [picked, stageChanges, wonByCloser, wonByOwner, lostByCloser, lostByOwner, firstCall] = await Promise.all([
      // Taken off the pool. claimed_at is the moment somebody put their
      // name on it, which is the question — not created_at, which is
      // when the customer wrote in.
      prisma.lead.groupBy({
        by: ['assigned_to'],
        where: {
          account_id: ctx.accountId,
          assigned_to: { in: userIds },
          claimed_at: { gte: since },
        },
        _count: { _all: true },
      }),

      // Every logged call (type 'call'), the same definition Reports uses.
      prisma.leadActivity.findMany({
        where: {
          account_id: ctx.accountId,
          user_id: { in: userIds },
          type: 'call',
          created_at: { gte: since },
        },
        select: { user_id: true, lead_id: true, metadata: true },
      }),

      prisma.lead.groupBy({ by: ['closed_by'], where: { ...wonBase, closed_by: { in: userIds } }, _count: { _all: true } }),
      prisma.lead.groupBy({ by: ['assigned_to'], where: { ...wonBase, closed_by: null, assigned_to: { in: userIds } }, _count: { _all: true } }),
      prisma.lead.groupBy({ by: ['closed_by'], where: { ...lostBase, closed_by: { in: userIds } }, _count: { _all: true } }),
      prisma.lead.groupBy({ by: ['assigned_to'], where: { ...lostBase, closed_by: null, assigned_to: { in: userIds } }, _count: { _all: true } }),

      firstLoggedCall(ctx.accountId),
    ])

    const countBy = (...lists: Counts[]) => {
      const m = new Map<string, number>()
      for (const rows of lists) {
        for (const r of rows) {
          const id = r.closed_by ?? r.assigned_to ?? ''
          m.set(id, (m.get(id) ?? 0) + r._count._all)
        }
      }
      return m
    }

    const pickedBy = countBy(picked)
    const wonBy = countBy(wonByCloser, wonByOwner)
    const lostBy = countBy(lostByCloser, lostByOwner)

    const changesBy = new Map<string, StageChange[]>()
    for (const a of stageChanges) {
      if (!a.user_id) continue
      const list = changesBy.get(a.user_id) ?? []
      list.push(callToChange(a.metadata, a.lead_id))
      changesBy.set(a.user_id, list)
    }

    const all: Row[] = people.map((p) => ({
      user_id: p.user_id,
      full_name: p.full_name,
      ...summarise({
        picked: pickedBy.get(p.user_id) ?? 0,
        stageChanges: changesBy.get(p.user_id) ?? [],
        won: wonBy.get(p.user_id) ?? 0,
        lost: lostBy.get(p.user_id) ?? 0,
      }),
    }))

    // Like Reports, nobody with nothing in the window is listed.
    const rows = all.filter((r) => r.picked + r.attempted + r.won + r.lost > 0)

    return NextResponse.json({
      days,
      since,
      timeZone: tz,
      // Calls are only counted from the first logged call; say so when the
      // window starts earlier (the same note Reports shows).
      // Compared by calendar day in the business zone, like Reports.
      callsCountedSince: firstCall instanceof Date && day(firstCall, tz) > day(since, tz) ? firstCall.toISOString() : null,
      noCallsYet: firstCall === null,
      // Always present: an agent's own row, and a supervisor's own row
      // among the team's. Whoever is looking, this is them.
      me: all.find((r) => r.user_id === ctx.userId) ?? null,
      team: canSeeTeam ? rows : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
