import { describe, expect, it } from 'vitest'
import { assignOptions, rankAgents, type AgentFacts } from './recommend'

const a = (over: Partial<AgentFacts> & { userId: string }): AgentFacts => ({ firstName: over.userId, online: true, onShift: true, openLeads: 0, sourceLeads: 0, sourceWon: 0, ...over })

describe('low: options say who is online', () => {
  it('only people who are online and on shift are marked online', () => {
    const opts = assignOptions(rankAgents([a({ userId: 'in' }), a({ userId: 'out', online: false })], null), 6)
    expect(opts.find((o) => o.key === 'agent:in')?.online).toBe(true)
    expect(opts.find((o) => o.key === 'agent:out')?.online).toBeUndefined()
  })
})
