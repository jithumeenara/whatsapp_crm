import { describe, expect, it } from 'vitest'
import { assignOptions, rankAgents, type AgentFacts } from './recommend'

const a = (over: Partial<AgentFacts> & { userId: string }): AgentFacts => ({ firstName: over.userId, online: true, onShift: true, openLeads: 0, sourceLeads: 0, sourceWon: 0, ...over })

describe('who to suggest', () => {
  it('online and on shift first, then the fewest open leads', () => {
    const r = rankAgents([a({ userId: 'busy', openLeads: 9 }), a({ userId: 'away', online: false, openLeads: 0 }), a({ userId: 'free', openLeads: 2 }), a({ userId: 'off', onShift: false })], 'website')
    expect(r.map((x) => x.userId)).toEqual(['free', 'busy', 'away', 'off'])
    expect(r[0].available).toBe(true)
  })

  it('a tie on load is broken by the better win rate on this lead source (only with enough leads)', () => {
    const r = rankAgents([
      a({ userId: 'x', openLeads: 3, sourceLeads: 10, sourceWon: 2 }),
      a({ userId: 'y', openLeads: 3, sourceLeads: 10, sourceWon: 6 }),
      a({ userId: 'z', openLeads: 3, sourceLeads: 2, sourceWon: 2 }),
    ], 'website')
    expect(r.map((x) => x.userId)).toEqual(['y', 'x', 'z'])
    expect(r[0].why).toContain('wins 60% of website leads')
  })

  it('the top available person is recommended with the reason; nobody available means no recommendation', () => {
    const r = rankAgents([a({ userId: 'p', openLeads: 1 }), a({ userId: 'q', openLeads: 4 })], null)
    const opts = assignOptions(r, 3)
    expect(opts[0]).toMatchObject({ key: 'agent:p', recommended: true })
    expect(opts[0].why).toContain('fewest open leads (1)')
    expect(opts[1].recommended).toBeUndefined()
    expect(opts[opts.length - 1]).toEqual({ key: 'pool', label: 'Leave in pool' })
    const none = assignOptions(rankAgents([a({ userId: 'p', online: false })], null), 3)
    expect(none.some((o) => o.recommended)).toBe(false)
  })

  it('at most the asked number of people are offered, labels fit a button', () => {
    const many = Array.from({ length: 8 }, (_, i) => a({ userId: `u${i}`, firstName: 'Alexandrina-Maria', openLeads: i }))
    const opts = assignOptions(rankAgents(many, null), 3)
    expect(opts.filter((o) => o.key.startsWith('agent:'))).toHaveLength(3)
    for (const o of opts) expect(o.label.length).toBeLessThanOrEqual(20)
  })
})
