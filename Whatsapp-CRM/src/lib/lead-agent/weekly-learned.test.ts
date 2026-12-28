import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7e: the weekly "what I learned" report. Code writes it (no AI), counts only, staff names for owners/admins only.
const h = vi.hoisted(() => ({
  admins: [{ user_id: 'boss' }, { user_id: 'admin2' }] as Array<{ user_id: string }>,
  profileWhere: null as Record<string, unknown> | null,
  notify: vi.fn(async (_a: Record<string, unknown>) => ({ stored: true, telegram: 'skipped' })),
  telegram: vi.fn(async (_acc: string, _text: string) => 1),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    profile: { findMany: (a: { where: Record<string, unknown> }) => { h.profileWhere = a.where; return Promise.resolve(h.admins) } },
  },
}))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: h.notify }))
vi.mock('@/lib/ai/staff-telegram', () => ({ sendTelegramAdminNotice: h.telegram }))

import {
  busyStretch, closedWeek, composeLearned, didLines, learnedLines, pickClosers, sourceLessons, tallyActions,
  lastSevenDays, reportMonday, weeklyLearned, type CountRow, type LearnedReport,
} from './weekly-learned'
import { buildWinStats } from '@/lib/leads/win-lift'

const row = (r: Partial<CountRow>): CountRow => ({ action: 'draft_message', status: 'draft', edited: false, win_back: false, booking: false, paid: false, n: 1, ...r })

const emptyDid = () => tallyActions([], { flagged: 0, cleared: 0 })
const report = (over: Partial<LearnedReport> = {}): LearnedReport => ({
  from: '2026-12-20T18:30:00.000Z', to: '2026-12-27T18:30:00.000Z',
  days: { first: '2026-12-21', last: '2026-12-27' },
  partial: false,
  did: emptyDid(),
  learned: { closedLeads: 0, sources: [], closers: [], style: null, busy: null },
  ...over,
})

beforeEach(() => {
  h.admins = [{ user_id: 'boss' }, { user_id: 'admin2' }]
  h.notify.mockClear(); h.telegram.mockClear(); h.profileWhere = null
})

describe('what the agent did', () => {
  it('counts drafts by what the team did with them, and never counts skipped rows', () => {
    const d = tallyActions([
      row({ status: 'sent', by_human: true, n: 5 }), row({ status: 'sent', by_human: true, edited: true, n: 2 }), row({ status: 'rejected', n: 1 }),
      // Autopilot: its draft row turns 'sent' without a person, next to a send_message row. Counted once, as Autopilot.
      row({ status: 'sent', n: 4 }),
      row({ status: 'draft', n: 3 }), row({ status: 'skipped', n: 9 }),
      row({ status: 'sent', by_human: true, win_back: true, n: 1 }), row({ status: 'skipped', win_back: true, n: 4 }),
      row({ status: 'draft', booking: true, n: 2 }),
      row({ action: 'send_message', status: 'sent', n: 4 }), row({ action: 'send_message', status: 'skipped', n: 7 }),
      row({ action: 'payment_link', status: 'sent', paid: true, n: 1 }), row({ action: 'payment_link', status: 'sent', n: 2 }), row({ action: 'payment_link', status: 'draft', n: 1 }),
    ], { flagged: 3, cleared: 1 })
    expect(d.drafts).toEqual({ written: 14, sent: 8, edited: 2, rejected: 1, waiting: 5 })
    expect(d.winBack).toEqual({ written: 1, sent: 1 })
    expect(d.bookings).toEqual({ written: 2, sent: 0 })
    expect(d.autoSent).toBe(4)
    expect(d.payments).toEqual({ cards: 4, sent: 3, paid: 1 })
    expect(d.fake).toEqual({ flagged: 3, cleared: 1 })
  })

  it('bad counts are ignored, not added', () => {
    const d = tallyActions([row({ status: 'sent', n: -3 }), row({ status: 'sent', n: Number.NaN })], { flagged: -1, cleared: Number.NaN })
    expect(d.drafts.written).toBe(0)
    expect(d.fake).toEqual({ flagged: 0, cleared: 0 })
  })

  it('a quiet week says so; a busy one lists each kind once', () => {
    expect(didLines(emptyDid())).toEqual([])
    const lines = didLines(tallyActions([row({ status: 'sent', by_human: true, edited: true, n: 2 }), row({ status: 'rejected' }), row({ action: 'payment_link', status: 'sent', paid: true })], { flagged: 1, cleared: 2 }))
    expect(lines).toEqual([
      'Wrote 3 reply drafts: your team sent 2 (2 edited first), turned down 1.',
      'Payment links: 1 suggested, 1 sent, 1 paid.',
      'Flagged 1 fake-looking lead. Your team marked 2 flagged leads as real.',
    ])
  })
})

describe('what the agent learned', () => {
  const closed = (source: string, won: number, lost: number) => [
    { source, ad_id: null, ad_name: null, won: true, n: won },
    { source, ad_id: null, ad_name: null, won: false, n: lost },
  ]

  it('nothing until the business has enough closed leads', () => {
    expect(sourceLessons(buildWinStats(closed('instagram', 10, 5)))).toEqual([])
    expect(sourceLessons(null)).toEqual([])
  })

  it('the source that wins clearly more comes first, the one that wins less last', () => {
    const stats = buildWinStats([...closed('instagram', 18, 2), ...closed('facebook', 2, 18), ...closed('website', 10, 10)])
    const lessons = sourceLessons(stats)
    expect(lessons[0].text).toMatch(/^Leads from Instagram win more often here: 18 of 20/)
    expect(lessons[lessons.length - 1].text).toMatch(/^Leads from Facebook win less often here: 2 of 20/)
    expect(lessons.length).toBeLessThanOrEqual(3)
  })

  it('a best closer needs enough leads of their own, a clear lead over the team and no tie', () => {
    const rows = [
      { user_id: 'u1', name: 'Priya', source: 'instagram', closed: 12, won: 9 },
      { user_id: 'u2', name: 'Ravi', source: 'instagram', closed: 12, won: 3 },
      { user_id: 'u3', name: 'Lucky', source: 'instagram', closed: 2, won: 2 },
      // Tie: nobody is named.
      { user_id: 'u1', name: 'Priya', source: 'website', closed: 10, won: 5 },
      { user_id: 'u2', name: 'Ravi', source: 'website', closed: 10, won: 5 },
      // Too few closed in all.
      { user_id: 'u1', name: 'Priya', source: 'telegram', closed: 4, won: 4 },
      { user_id: 'u2', name: 'Ravi', source: 'telegram', closed: 4, won: 0 },
    ]
    const closers = pickClosers(rows)
    expect(closers).toEqual([{ name: 'Priya', source: 'instagram', won: 9, closed: 12, teamWon: 14, teamClosed: 26 }])
  })

  it('a phone number typed into a name is masked; an empty name is left out', () => {
    const rows = [
      { user_id: 'u1', name: 'Asha 9876543210', source: 'instagram', closed: 12, won: 10 },
      { user_id: 'u2', name: 'Ravi', source: 'instagram', closed: 12, won: 2 },
      { user_id: 'u1', name: '   ', source: 'website', closed: 12, won: 10 },
      { user_id: 'u2', name: 'Ravi', source: 'website', closed: 12, won: 2 },
    ]
    const closers = pickClosers(rows)
    expect(closers).toHaveLength(1)
    expect(closers[0].name).not.toMatch(/9876543210/)
  })

  it('busy hours: the best three-hour stretch, only with enough messages and a real peak', () => {
    const flat = new Array(24).fill(2)
    expect(busyStretch(flat)).toBeNull()
    const few = new Array(24).fill(0); few[19] = 10
    expect(busyStretch(few)).toBeNull()
    const peak = new Array(24).fill(1); peak[19] = 10; peak[20] = 12; peak[21] = 8
    expect(busyStretch(peak)).toMatchObject({ from: 19, to: 22 })
    // Wraps past midnight.
    const late = new Array(24).fill(1); late[23] = 15; late[0] = 15; late[1] = 15
    expect(busyStretch(late)).toMatchObject({ from: 23, to: 2 })
    expect(busyStretch([1, 2, 3])).toBeNull()
  })

  it('best-closer lines only with names allowed', () => {
    const l = { closedLeads: 40, sources: [], closers: [{ name: 'Priya', source: 'instagram', won: 9, closed: 12, teamWon: 14, teamClosed: 26 }], style: null, busy: { from: 19, to: 22, share: 0.5, samples: 40 } }
    expect(learnedLines(l, true)).toEqual([
      'Priya wins leads from Instagram most often: 9 of 12 (75%) vs 54% for the team.',
      'Customers wrote most between 7 pm and 10 pm (50% of their messaging hours).',
    ])
    expect(learnedLines(l, false).join(' ')).not.toMatch(/Priya/)
  })
})

describe('the Monday message', () => {
  it('names the local days, says when it is still learning, and stays short', () => {
    const text = composeLearned(report({ learned: { closedLeads: 7, sources: [], closers: [], style: null, busy: null } }), 'https://crm.example.com/settings?tab=ai-agents')
    expect(text).toMatch(/\(21 Dec to 27 Dec\)/)
    expect(text).toMatch(/Nothing needed doing/)
    expect(text).toMatch(/Still learning: 7 closed leads/)
    expect(text).toMatch(/More: https:\/\/crm\.example\.com/)
    expect(text.length).toBeLessThanOrEqual(1500)
    expect(text).not.toMatch(/could not be loaded/)
  })

  it('a part that could not be read is said, not shown as zero facts', () => {
    const text = composeLearned(report({ partial: true }), '')
    expect(text).toMatch(/Some numbers could not be loaded/)
    expect(text).not.toMatch(/Still learning: 0|Nothing needed doing|No clear pattern/)
  })

  it('a long report is cut at a whole line and keeps the warning and the link', () => {
    const long = 'x'.repeat(150)
    const r = report({ partial: true, learned: { closedLeads: 40, sources: Array.from({ length: 12 }, (_, i) => ({ text: long + i, points: 5 })), closers: [], style: null, busy: null } })
    const text = composeLearned(r, 'https://crm.example.com/settings?tab=ai-agents')
    expect(text.length).toBeLessThanOrEqual(1500)
    expect(text).toMatch(/Some numbers could not be loaded/)
    expect(text.endsWith('More: https://crm.example.com/settings?tab=ai-agents')).toBe(true)
    expect(text).not.toMatch(/x{1,149}\n\n⚠️/)
  })

  it('the tab covers today and the six local days before it', () => {
    const now = new Date('2026-12-28T10:00:00Z')
    const r = lastSevenDays(now, 'Asia/Kolkata')
    expect(r.from.toISOString()).toBe('2026-12-21T18:30:00.000Z')
    expect(r.to).toBe(now)
  })

  it('the week that closed on a Monday, in the business time zone', () => {
    const w = closedWeek('2026-12-28', 'Asia/Kolkata')!
    expect(w.from.toISOString()).toBe('2026-12-20T18:30:00.000Z')
    expect(w.to.toISOString()).toBe('2026-12-27T18:30:00.000Z')
    expect(closedWeek('bad', 'Asia/Kolkata')).toBeNull()
  })

  it('Monday: claimed once, then the bell for each owner/admin and Telegram', async () => {
    const claim = vi.fn(async () => 'row1')
    const build = vi.fn(async () => report())
    // 09:30 on Monday 28 Dec in India.
    const n = await weeklyLearned('acc', new Date('2026-12-28T04:00:00Z'), 'Asia/Kolkata', { claim, build })
    expect(n).toBe(1)
    expect(claim).toHaveBeenCalledWith('2026-12-28')
    expect(build).toHaveBeenCalledWith('acc', new Date('2026-12-20T18:30:00.000Z'), new Date('2026-12-27T18:30:00.000Z'), 'Asia/Kolkata', expect.any(Date))
    // Owners and admins only: the report can name staff.
    expect(h.profileWhere).toEqual({ account_id: 'acc', account_role: { in: ['owner', 'admin'] } })
    expect(h.notify).toHaveBeenCalledTimes(2)
    expect(h.notify.mock.calls[0][0]).toMatchObject({ accountId: 'acc', userId: 'boss', dedupeKey: 'lead-learned:2026-12-28', skipTelegram: true })
    expect(h.telegram).toHaveBeenCalledTimes(1)
    expect(h.telegram.mock.calls[0][1]).toMatch(/what I learned/)
  })

  it('a team closed on Monday gets it on Tuesday or Wednesday, still claimed for that Monday', async () => {
    const claim = vi.fn(async () => 'row1')
    const build = vi.fn(async () => report())
    expect(await weeklyLearned('acc', new Date('2026-12-30T04:00:00Z'), 'Asia/Kolkata', { claim, build })).toBe(1)
    expect(claim).toHaveBeenCalledWith('2026-12-28')
    expect(build).toHaveBeenCalledWith('acc', new Date('2026-12-20T18:30:00.000Z'), new Date('2026-12-27T18:30:00.000Z'), 'Asia/Kolkata', expect.any(Date))
    expect(h.notify.mock.calls[0][0]).toMatchObject({ dedupeKey: 'lead-learned:2026-12-28' })
    expect(reportMonday('2026-12-31')).toBeNull()
    expect(reportMonday('2027-01-03')).toBeNull()
    expect(reportMonday('2027-01-04')).toBe('2027-01-04')
  })

  it('Thursday to Sunday, or already sent this week: nothing goes', async () => {
    const build = vi.fn(async () => report())
    expect(await weeklyLearned('acc', new Date('2026-12-31T04:00:00Z'), 'Asia/Kolkata', { claim: async () => 'row1', build })).toBe(0)
    expect(await weeklyLearned('acc', new Date('2026-12-28T04:00:00Z'), 'Asia/Kolkata', { claim: async () => null, build })).toBe(0)
    expect(build).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.telegram).not.toHaveBeenCalled()
  })

  it('a failure after the claim never throws and marks the week not sent', async () => {
    const finish = vi.fn(async (_id: string, _reason: string) => {})
    const n = await weeklyLearned('acc', new Date('2026-12-28T04:00:00Z'), 'Asia/Kolkata', { claim: async () => 'row1', finish, build: async () => { throw new Error('db down') } })
    expect(n).toBe(0)
    expect(finish).toHaveBeenCalledWith('row1', expect.stringMatching(/^Not sent/))
  })
})
