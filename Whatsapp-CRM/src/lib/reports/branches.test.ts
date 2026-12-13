import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { assembleBranches, hasBranches } from './branches'

const B1 = 'b1'
const B2 = 'b2'

describe('assembleBranches', () => {
  const rows = {
    branches: [{ id: B1, name: 'North' }, { id: B2, name: 'South' }],
    leads: [{ branch_id: B1, leads: BigInt(3) }, { branch_id: null, leads: 2 }, { branch_id: 'gone', leads: 1 }],
    closed: [{ branch_id: B1, won: BigInt(2), lost: BigInt(1) }, { branch_id: null, won: 1, lost: 0 }],
    revenue: [
      { branch_id: B1, currency: 'INR', amount: 1000, deals: BigInt(2), with_amount: BigInt(2) },
      { branch_id: null, currency: null, amount: 300, deals: 1, with_amount: 1 },
      { branch_id: null, currency: 'USD', amount: 5, deals: 1, with_amount: 1 },
    ],
    calls: [
      { branch_id: B1, linked: true, total: BigInt(4), connected: BigInt(2) },
      { branch_id: null, linked: true, total: 1, connected: 0 },
      { branch_id: null, linked: false, total: 2, connected: 1 },
    ],
  }

  it('lines plus Unassigned keep every figure, a branch nobody lists falls to Unassigned', () => {
    const b = assembleBranches(rows)
    const lines = [...b.branches, b.unassigned]
    expect(lines.map((l) => l.name)).toEqual(['North', 'South', 'Unassigned'])
    expect(lines.reduce((s, l) => s + l.leads, 0)).toBe(6)
    expect(b.unassigned.leads).toBe(3) // 2 with no branch + 1 whose branch is not listed (switched off)
    expect(lines.reduce((s, l) => s + l.won, 0)).toBe(3)
    expect(lines.reduce((s, l) => s + l.lost, 0)).toBe(1)
  })

  it('a branch with nothing in the period is still listed, with zeros', () => {
    expect(assembleBranches(rows).branches[1]).toMatchObject({ name: 'South', leads: 0, won: 0, calls: 0, revenue: [] })
  })

  it('money stays per currency, no currency means INR, never mixed', () => {
    const b = assembleBranches(rows)
    expect(b.unassigned.revenue).toEqual([
      { currency: 'INR', amount: 300, deals: 1, withAmount: 1 },
      { currency: 'USD', amount: 5, deals: 1, withAmount: 1 },
    ])
  })

  it('calls with no lead are counted apart and in no branch', () => {
    const b = assembleBranches(rows)
    expect(b.unlinkedCalls).toBe(2)
    expect(b.branches[0]).toMatchObject({ calls: 4, connected: 2 })
    expect(b.unassigned.calls).toBe(1)
  })
})

describe('hasBranches', () => {
  it('is false with none, true with one, false if the table is missing', async () => {
    expect(await hasBranches('a', { $queryRaw: async () => [{ n: BigInt(0) }] } as never)).toBe(false)
    expect(await hasBranches('a', { $queryRaw: async () => [{ n: BigInt(2) }] } as never)).toBe(true)
    expect(await hasBranches('a', { $queryRaw: async () => { throw new Error('relation "branches" does not exist') } } as never)).toBe(false)
  })
})
