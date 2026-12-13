import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ cur: null as unknown, prev: null as unknown }))
vi.mock('../../branches', () => ({
  branchBreakdown: async (a: { from: Date }) => (a.from.getTime() === 1 ? h.prev : h.cur),
}))

import { branchReport } from './branches'
import { resolveQuery } from '../period-query'
import type { TableBlock, KpiBlock } from '../types'

const line = (id: string | null, name: string, o: Record<string, unknown> = {}) => ({ id, name, leads: 0, won: 0, lost: 0, calls: 0, connected: 0, revenue: [], ...o })
const ctx = () => {
  const now = new Date('2026-11-20T10:00:00+05:30')
  const q = resolveQuery({ period: 'month', from: null, to: null, compare: 'none' }, now, 'Asia/Kolkata')!
  return { accountId: 'acc', userId: null, role: 'owner', tz: 'Asia/Kolkata', now, q }
}
const run = async (money = true) => {
  const doc = await branchReport(ctx(), money)
  return {
    doc,
    table: doc.blocks.find((b) => b.kind === 'table') as TableBlock,
    kpis: (doc.blocks.find((b) => b.kind === 'kpis') as KpiBlock).items,
  }
}

beforeEach(() => {
  h.cur = {
    branches: [
      line('b1', 'North', { leads: 3, won: 1, calls: 4, revenue: [{ currency: 'INR', amount: 1000, deals: 1, withAmount: 1 }] }),
      line('b2', 'South', { leads: 1, calls: 1, revenue: [{ currency: 'USD', amount: 50, deals: 1, withAmount: 1 }] }),
    ],
    unassigned: line(null, 'Unassigned', { leads: 2, calls: 2, revenue: [{ currency: 'INR', amount: 200, deals: 1, withAmount: 1 }] }),
    unlinkedCalls: 3,
  }
})

describe('Branch report totals', () => {
  it('the Total row equals the KPIs, and calls with no lead have their own visible row', async () => {
    const { table, kpis } = await run()
    const calls = table.columns.findIndex((c) => c.label === 'Calls')
    expect(table.rows.map((r) => r[0].text)).toEqual(['North', 'South', 'Unassigned', 'Calls not linked to a lead'])
    expect(table.total![0].text).toBe('Total')
    expect(table.total![calls].text).toBe('10') // 4 + 1 + 2 + 3 not linked
    expect(kpis.find((k) => k.label === 'Calls')?.value).toBe('10')
    expect(table.rows.reduce((s, r) => s + (Number(r[calls].value) || 0), 0)).toBe(10)
    const leads = table.columns.findIndex((c) => c.label === 'Leads')
    expect(table.total![leads].text).toBe('6')
    expect(table.rows[3][leads].text).toBe('—')
  })

  it('every currency is shown in the Total row and the KPI, never only the main one', async () => {
    const { table, kpis } = await run()
    const rev = table.columns.findIndex((c) => c.label === 'Revenue')
    expect(table.total![rev].text).toMatch(/1,200/)
    expect(table.total![rev].text).toMatch(/50/)
    expect(kpis.find((k) => k.label === 'Revenue')?.value).toMatch(/1,200.*50|50.*1,200/)
  })

  it('no money columns for someone who may not see money', async () => {
    const { table, kpis } = await run(false)
    expect(table.columns.some((c) => c.label === 'Revenue')).toBe(false)
    expect(kpis.some((k) => k.label === 'Revenue')).toBe(false)
  })

  it('says plainly who needs a branch chosen and what is not counted back in time', async () => {
    const { doc, table } = await run()
    const text = [...(doc.notes ?? []), table.note ?? ''].join(' ')
    expect(text).toMatch(/Instagram, Messenger, website|Instagram, Messenger, your website/i)
    expect(text).toMatch(/choose a branch on the lead|chosen on the lead/i)
    expect(text).toContain('Each lead stays in the branch it was given when it arrived, or the branch a supervisor chose. If that branch is switched off, the lead counts under its number\'s current branch, or Unassigned.')
    expect(text).toContain('Leads from Instagram, Messenger, website and forms need a branch chosen on the lead.')
    expect(text).not.toMatch(/Leads before|follow today/)
  })
})
