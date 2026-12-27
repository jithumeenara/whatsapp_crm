import { describe, expect, it } from 'vitest'
import { atRiskLines, formatMoney, pickAtRisk, stuckCandidates, STUCK_HOURS, type AtRiskRow } from './at-risk'

// Step 5: the "money at risk" part of the morning summary.
const now = new Date('2026-12-27T10:00:00Z')
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000)
const row = (over: Partial<AtRiskRow> = {}): AtRiskRow => ({
  id: 'l1', title: 'Course enquiry', contact_name: 'Meera Nair', contact_id: 'ct1', source: 'whatsapp', conversation_id: 'cv1',
  score: 'warm', score_points: 70, assigned_to: 'u1', updated_at: ago(1),
  last_customer_at: ago(1), last_reply_at: ago(0.5), overdue: 0, deals: [], ...over,
})

describe('which good leads are at risk, and why', () => {
  it('a good lead that is looked after is not at risk', () => {
    expect(pickAtRisk([row()], now, 24).leads).toEqual([])
  })
  it('no owner, a customer waiting 2 h+, an overdue follow-up, or nothing for the warn hours: each is a reason', () => {
    const r = pickAtRisk([
      row({ id: 'a', assigned_to: null }),
      row({ id: 'b', last_customer_at: ago(6), last_reply_at: ago(8) }),
      row({ id: 'c', overdue: 2 }),
      row({ id: 'd', updated_at: ago(30) }),
      row({ id: 'e', last_customer_at: ago(1.5), last_reply_at: null }), // waiting, but under 2 h
    ], now, 24)
    expect(r.leads.map((l) => [l.id, l.reasons])).toEqual([
      ['a', ['no_owner']], ['b', ['waiting']], ['c', ['overdue']], ['d', ['quiet']],
    ])
    expect(r.leads[1].waitingHours).toBe(6)
  })
  it('warn hours 0 means "going quiet" is not used', () => {
    expect(pickAtRisk([row({ updated_at: ago(500) })], now, 0).leads).toEqual([])
  })
  it('highest score first; a Hot lead without a number counts as 60', () => {
    const r = pickAtRisk([
      row({ id: 'low', score_points: 61, assigned_to: null }),
      row({ id: 'top', score_points: 90, assigned_to: null }),
      row({ id: 'hot', score_points: null, score: 'hot', assigned_to: null }),
    ], now, 24)
    expect(r.leads.map((l) => l.id)).toEqual(['top', 'low', 'hot'])
  })
  it('money: open deal values added per currency, each deal once even if two leads share it; leads with no value counted', () => {
    const r = pickAtRisk([
      row({ id: 'a', assigned_to: null, deals: [{ id: 'd1', currency: 'INR', value: 40000 }, { id: 'd2', currency: 'INR', value: 80000 }] }),
      row({ id: 'b', assigned_to: null, deals: [{ id: 'd2', currency: 'INR', value: 80000 }, { id: 'd3', currency: 'USD', value: 500 }] }),
      row({ id: 'c', assigned_to: null }),
    ], now, 24)
    expect(r.money).toEqual([{ currency: 'INR', amount: 120000 }, { currency: 'USD', amount: 500 }])
    expect(r.withoutValue).toBe(1)
  })
})

describe('the lines in the morning summary', () => {
  it('money first, then the top five with the reason; first names only, numbers never shown', () => {
    const leads = Array.from({ length: 7 }, (_, i) => row({ id: `l${i}`, score_points: 90 - i, assigned_to: null, contact_name: i === 0 ? '+91 98470 12345' : 'Meera Nair', deals: i === 1 ? [{ id: 'd1', currency: 'INR', value: 120000 }] : [] }))
    const lines = atRiskLines(pickAtRisk(leads, now, 24))
    expect(lines[0]).toBe('Money at risk: ₹1,20,000 in 7 good leads (6 have no deal value)')
    expect(lines).toHaveLength(1 + 5 + 1)
    expect(lines[1]).not.toMatch(/98470|12345/)
    expect(lines[2]).toBe('• Meera, score 89: no owner · ₹1,20,000')
    expect(lines[6]).toBe('…and 2 more on the Leads page')
  })
  it('no deal values at all: a count only', () => {
    const lines = atRiskLines(pickAtRisk([row({ assigned_to: null })], now, 24))
    expect(lines[0]).toBe('1 good lead at risk (no deal values set)')
  })
  it('nothing at risk: no lines at all', () => {
    expect(atRiskLines(pickAtRisk([row()], now, 24))).toEqual([])
  })
  it('the reason in words', () => {
    const r = pickAtRisk([row({ last_customer_at: ago(6), last_reply_at: null, overdue: 1 })], now, 24)
    expect(atRiskLines(r)[1]).toBe('• Meera, score 70: customer waiting 6 h, follow-up overdue')
  })
})

describe('money in the business currency', () => {
  it('rupees the Indian way, other currencies plain, a bad code still readable', () => {
    expect(formatMoney(120000, 'INR')).toBe('₹1,20,000')
    expect(formatMoney(2500.4, 'USD')).toBe('$2,500')
    expect(formatMoney(10, 'NOPE')).toBe('10 NOPE')
  })
})

describe('which leads get the "move it to someone else?" question', () => {
  it('only a lead with an owner whose customer has waited 4 h or more, best first', () => {
    const r = pickAtRisk([
      row({ id: 'long', score_points: 70, last_customer_at: ago(5), last_reply_at: null }),
      row({ id: 'best', score_points: 95, last_customer_at: ago(9), last_reply_at: null }),
      row({ id: 'short', last_customer_at: ago(3), last_reply_at: null }),          // waiting, under 4 h
      row({ id: 'free', assigned_to: null, last_customer_at: ago(9), last_reply_at: null }), // nobody to move it from
      row({ id: 'late', overdue: 3 }),                                               // overdue only
    ], now, 24)
    expect(stuckCandidates(r).map((l) => l.id)).toEqual(['best', 'long'])
    expect(STUCK_HOURS).toBe(4)
  })
})

describe('review fixes 2026-12-27', () => {
  it('a Hot lead counts even with a low number, and is shown as "Hot", not a made-up score', () => {
    const r = pickAtRisk([row({ score: 'hot', score_points: 45, assigned_to: null }), row({ id: 'n', score: 'hot', score_points: null, assigned_to: null })], now, 24)
    expect(r.leads.map((l) => l.id)).toEqual(['l1', 'n'])
    expect(atRiskLines(r)[1]).toBe('• Meera, Hot: no owner')
  })
  it('a customer who wrote more than 7 days ago is not "waiting" (an old chat, not a stuck one)', () => {
    const r = pickAtRisk([row({ last_customer_at: ago(24 * 10), last_reply_at: null, updated_at: ago(24 * 10) })], now, 24)
    expect(r.leads[0].reasons).toEqual(['quiet'])
    expect(stuckCandidates(r)).toEqual([])
  })
  it('a deal with no currency uses the workspace currency; several currencies are not shown as a sum', () => {
    const r = pickAtRisk([row({ assigned_to: null, deals: [{ id: 'd1', currency: null, value: 500 }, { id: 'd2', currency: 'INR', value: 1000 }] })], now, 24, 'USD')
    expect(r.money).toEqual([{ currency: 'USD', amount: 500 }, { currency: 'INR', amount: 1000 }])
    expect(atRiskLines(r)[0]).toBe('Money at risk: $500 and ₹1,000 in 1 good lead')
  })
})

describe('security review fixes 2026-12-27: names', () => {
  it('a profile name that looks like a link or has odd characters is never shown', () => {
    for (const bad of ['evil.example/login', 'http://x.y', '<b>Hi</b>', 'Bit.ly/abc']) {
      const r = pickAtRisk([row({ contact_name: bad, title: '+91 98470 12345', assigned_to: null })], now, 24)
      expect(r.leads[0].name, bad).toBe('A customer')
    }
    expect(pickAtRisk([row({ contact_name: "D'Souza Mary", assigned_to: null })], now, 24).leads[0].name).toBe("D'Souza")
    expect(pickAtRisk([row({ contact_name: 'മീര നായർ', assigned_to: null })], now, 24).leads[0].name).toBe('മീര')
  })
})
