/**
 * Lead AI 1b extra: the decisions report.
 *
 * What the "Decisions when stuck" questions of the last REPORT_DAYS days
 * came to: how many of each kind were asked, answered by a person, left to
 * the safe default, closed on their own or still open; how fast people
 * answered; how often they took the AI's recommendation; who answered and
 * where (Telegram, WhatsApp, the app).
 *
 * Names staff, so owners and admins only (GET /api/lead-agent/decisions/report).
 * No customer names, numbers, questions or replies: counts and staff names only.
 *
 * `summariseDecisions` is pure (tested); `loadDecisionRows` reads one bounded
 * query, scoped to the account.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'

export const REPORT_DAYS = 30
export const REPORT_ROWS = 3000
const DAY = 86_400_000

export interface DecisionReportRow {
  kind: string
  status: string
  created_at: Date
  /** When the question was (last) sent to people; null = only in the app. Answer time counts from here. */
  notified_at?: Date | null
  decided_at: Date | null
  decided_by: string | null
  decided_via: string | null
  /** answer.option */
  option: string | null
  /** answer.user_id (an agent pick) */
  picked_user: string | null
  /** recommendation.user_id (assign / stuck lead) */
  rec_user: string | null
  /** recommendation.verdict (make lead: yes / no / unsure) */
  rec_verdict: string | null
  /** answer.option of a closed-without-asking make-lead row: auto_created / skipped */
  closed_note: string | null
}

export interface KindLine {
  kind: string
  label: string
  asked: number
  answered: number
  /** No answer in time: the safe default was used, or it went unanswered too long. */
  defaulted: number
  /** Closed on its own before anyone answered (the team replied in the chat, the lead changed hands, switched off). */
  closed: number
  open: number
}

export interface PersonLine { name: string; answered: number; medianMinutes: number | null }

export interface DecisionReport {
  days: number
  /** Rows read hit REPORT_ROWS: the numbers are for the newest ones only. */
  capped: boolean
  asked: number
  answered: number
  defaulted: number
  closed: number
  /** make-lead chats the AI decided itself (sure enough to make it, or not worth asking). */
  aiDecided: { madeLead: number; notAsked: number }
  /** Questions the AI answered itself, with its own suggestion, after it was allowed to (learn.ts). Not in the other counts. */
  learned: number
  medianMinutes: number | null
  followed: { took: number; of: number }
  byKind: KindLine[]
  byPerson: PersonLine[]
  via: { telegram: number; whatsapp: number; app: number }
}

const LABELS: Record<string, string> = {
  make_lead: 'Is this chat a lead?',
  assign: 'Who gets this lead?',
  stuck_lead: 'Lead waiting with its owner',
  unknown_answer: 'Question the AI could not answer',
  merge_contact: 'Same person on two chats?',
  big_lead: 'Big lead writing now: call?',
}
const ORDER = ['make_lead', 'assign', 'stuck_lead', 'big_lead', 'unknown_answer', 'merge_contact']
const OPEN = new Set(['pending', 'snoozed'])

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2)
}

function minutesTaken(r: DecisionReportRow): number | null {
  if (!r.decided_at) return null
  // From when people were asked (a question can wait for team hours or a batch first).
  const from = r.notified_at && new Date(r.notified_at).getTime() <= new Date(r.decided_at).getTime() ? r.notified_at : r.created_at
  const ms = new Date(r.decided_at).getTime() - new Date(from).getTime()
  return Number.isFinite(ms) && ms >= 0 ? ms / 60_000 : null
}

/** Did the person take the AI's recommendation? null = there was none to take. Pure. */
export function tookRecommendation(r: DecisionReportRow): boolean | null {
  if (r.status !== 'answered') return null
  if ((r.kind === 'assign' || r.kind === 'stuck_lead') && r.rec_user) {
    if (!r.option) return null
    return r.picked_user === r.rec_user
  }
  if (r.kind === 'make_lead' && (r.rec_verdict === 'yes' || r.rec_verdict === 'no')) {
    if (r.option !== 'make_lead' && r.option !== 'not_lead') return null
    return (r.rec_verdict === 'yes') === (r.option === 'make_lead')
  }
  return null
}

/** Pure. `names` maps user ids still in this workspace to their names. `aiOnly` = counted apart by the loader. */
export function summariseDecisions(rows: DecisionReportRow[], names: Map<string, string>, capped = false, aiOnly?: { madeLead: number; notAsked: number }): DecisionReport {
  const kinds = new Map<string, KindLine>()
  const people = new Map<string, { answered: number; minutes: number[] }>()
  const via = { telegram: 0, whatsapp: 0, app: 0 }
  const minutes: number[] = []
  const aiDecided = { madeLead: 0, notAsked: 0 }
  let took = 0
  let of = 0
  let learned = 0

  for (const r of rows) {
    // Closed by the AI without asking anyone: not a question, counted on its own.
    if (r.kind === 'make_lead' && r.status === 'cancelled' && (r.closed_note === 'auto_created' || r.closed_note === 'skipped')) {
      if (r.closed_note === 'auto_created') aiDecided.madeLead++
      else aiDecided.notAsked++
      continue
    }
    // "Shall I decide these myself?" and "I decided this" are about the AI, not questions about leads.
    if (r.kind === 'auto_rule' || r.kind === 'auto_done') continue
    // Answered by the AI itself: counted apart, never as a person's answer or a taken recommendation.
    if (r.decided_via === 'auto') { learned++; continue }
    const line = kinds.get(r.kind) ?? { kind: r.kind, label: LABELS[r.kind] ?? 'Other question', asked: 0, answered: 0, defaulted: 0, closed: 0, open: 0 }
    line.asked++
    if (r.status === 'answered') line.answered++
    else if (r.status === 'defaulted' || r.status === 'expired') line.defaulted++
    else if (OPEN.has(r.status)) line.open++
    else line.closed++
    kinds.set(r.kind, line)

    if (r.status !== 'answered') continue
    const m = minutesTaken(r)
    if (m !== null) minutes.push(m)
    if (r.decided_via === 'telegram' || r.decided_via === 'whatsapp' || r.decided_via === 'app') via[r.decided_via]++
    if (r.decided_by) {
      const p = people.get(r.decided_by) ?? { answered: 0, minutes: [] }
      p.answered++
      if (m !== null) p.minutes.push(m)
      people.set(r.decided_by, p)
    }
    const t = tookRecommendation(r)
    if (t !== null) { of++; if (t) took++ }
  }

  const byKind = [...kinds.values()].sort((a, b) => {
    const ia = ORDER.indexOf(a.kind)
    const ib = ORDER.indexOf(b.kind)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const byPerson = [...people.entries()]
    .map(([id, p]) => ({ name: cleanLine(maskPhones(names.get(id) ?? ''), 40) || 'Former member', answered: p.answered, medianMinutes: median(p.minutes) }))
    .sort((a, b) => b.answered - a.answered)
    .slice(0, 20)
  const sum = (k: keyof Omit<KindLine, 'kind' | 'label'>) => byKind.reduce((s, l) => s + l[k], 0)
  return {
    days: REPORT_DAYS,
    capped,
    asked: sum('asked'),
    answered: sum('answered'),
    defaulted: sum('defaulted'),
    closed: sum('closed'),
    aiDecided: aiOnly ? { madeLead: Math.max(0, aiOnly.madeLead + aiDecided.madeLead), notAsked: Math.max(0, aiOnly.notAsked + aiDecided.notAsked) } : aiDecided,
    learned,
    medianMinutes: median(minutes),
    followed: { took, of },
    byKind,
    byPerson,
    via,
  }
}

/** The last REPORT_DAYS days of decisions, newest first, and the names of the people who answered. */
/** "Send a sample question" rows (sample.ts) are tests, never counted. */
export const SAMPLE_KEY = 'sample:%'
/** A make-lead chat the AI decided itself, without asking anyone (make-lead.ts). */
const AI_ONLY = Prisma.sql`(d.kind = 'make_lead' AND d.status = 'cancelled' AND coalesce(d.answer->>'option', '') IN ('auto_created', 'skipped'))`

export async function loadDecisionReport(accountId: string, now: Date): Promise<DecisionReport> {
  const since = new Date(now.getTime() - REPORT_DAYS * DAY)
  const scope = Prisma.sql`d.account_id = ${accountId}::uuid AND d.created_at >= ${since} AND d.dedupe_key NOT LIKE ${SAMPLE_KEY}`
  const [rows, ai] = await Promise.all([
    // Real questions only: the AI's own make-lead calls can far outnumber them, so they are counted apart.
    prisma.$queryRaw<DecisionReportRow[]>(Prisma.sql`
      SELECT d.kind, d.status, d.created_at, d.notified_at, d.decided_at, d.decided_by::text AS decided_by, d.decided_via,
        d.answer->>'option' AS option, d.answer->>'user_id' AS picked_user,
        d.recommendation->>'user_id' AS rec_user, d.recommendation->>'verdict' AS rec_verdict,
        NULL::text AS closed_note
      FROM lead_agent_decisions d
      WHERE ${scope} AND NOT ${AI_ONLY}
      ORDER BY d.created_at DESC
      LIMIT ${REPORT_ROWS}
    `),
    prisma.$queryRaw<Array<{ made: number; skipped: number }>>(Prisma.sql`
      SELECT count(*) FILTER (WHERE d.answer->>'option' = 'auto_created')::int AS made,
        count(*) FILTER (WHERE d.answer->>'option' = 'skipped')::int AS skipped
      FROM lead_agent_decisions d
      WHERE ${scope} AND ${AI_ONLY}
    `),
  ])
  const ids = [...new Set(rows.map((r) => r.decided_by).filter((v): v is string => Boolean(v)))]
  // Only people still in this workspace: a removed member sits in a holding account and shows as "Former member".
  const profiles = ids.length > 0
    ? await prisma.profile.findMany({ where: { account_id: accountId, user_id: { in: ids } }, select: { user_id: true, full_name: true } })
    : []
  const names = new Map(profiles.map((p) => [p.user_id, p.full_name]))
  return summariseDecisions(rows, names, rows.length >= REPORT_ROWS, { madeLead: Number(ai[0]?.made ?? 0), notAsked: Number(ai[0]?.skipped ?? 0) })
}
