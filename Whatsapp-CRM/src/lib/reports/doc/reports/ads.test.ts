import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Ad report shows the same numbers as /api/ads/performance (both read
 * adPerformance): cost per qualified lead and per sale next to cost per
 * lead, a table by channel, and "—" (never 0) where there is no figure.
 */

const h = vi.hoisted(() => ({ perf: null as unknown }))
vi.mock('@/lib/ads/performance', () => ({ adPerformance: async () => h.perf }))
vi.mock('@/lib/ads/insights', () => ({ accountInsights: async () => ({ status: 'off' }) }))
vi.mock('@/lib/db', () => ({ prisma: { profile: { findMany: async () => [] } } }))
vi.mock('../ad-extras', () => ({ loadAdExtras: async () => null }))

import { adReport } from './ads'
import { resolveQuery } from '../period-query'
import type { Block, TableBlock, KpiBlock } from '../types'

const row = (o: Record<string, unknown>) => ({
  adId: '1', adName: 'Diwali', adsetName: null, campaignId: '9', campaignName: 'Nov', thumbnailUrl: null, headline: null, channels: ['whatsapp'],
  arrivals: 20, leads: 10, qualified: 5, won: 2, lost: 1, revenue: [{ currency: 'INR', amount: 20000 }], spend: 1000, currency: 'INR',
  clicks: 1, impressions: 1, reach: null, ctr: null, cpc: null, cpm: null, events: {}, status: null,
  costPerLead: 100, costPerQualified: 200, costPerSale: 500, roas: 20, ...o,
})
const perf = (o: Record<string, unknown> = {}) => ({
  ads: [row({})], campaigns: [{ ...row({}), ads: 1 }],
  byChannel: [{ channel: 'whatsapp', arrivals: 15, leads: 7, qualified: 3, won: 2 }, { channel: 'website', arrivals: 0, leads: 3, qualified: 2, won: 0 }],
  totals: { arrivals: 20, leads: 10, qualified: 5, won: 2, revenue: [{ currency: 'INR', amount: 20000 }], spend: 1000, clicks: 1, impressions: 1, ctr: null, cpc: null, cpm: null, events: {}, costPerLead: 100, costPerQualified: 200, costPerSale: 500, roas: 20 },
  otherLeads: 0, currency: 'INR', spendStatus: 'ok', spendMessage: null, findings: [], ...o,
})

const ctx = () => {
  const now = new Date('2026-11-20T10:00:00+05:30')
  const q = resolveQuery({ period: 'month', from: null, to: null, compare: 'none' }, now, 'Asia/Kolkata')!
  return { accountId: 'acc', userId: null, role: 'owner', tz: 'Asia/Kolkata', now, q }
}
const table = (blocks: Block[], id: string) => blocks.find((b) => b.kind === 'table' && b.id === id) as TableBlock | undefined
const kpis = (blocks: Block[]) => (blocks.find((b) => b.kind === 'kpis' && b.id === 'figures') as KpiBlock).items

beforeEach(() => { h.perf = perf() })

describe('Ad report', () => {
  it('shows cost per qualified lead and per sale, equal to the Ads figures', async () => {
    const doc = await adReport(ctx())
    const items = kpis(doc.blocks)
    expect(items.find((i) => i.label === 'Cost per qualified lead')?.value).toBe('₹200.00')
    expect(items.find((i) => i.label === 'Cost per sale')?.value).toBe('₹500.00')
    for (const id of ['campaigns', 'ads']) {
      const t = table(doc.blocks, id)!
      const labels = t.columns.map((c) => c.label)
      expect(labels).toContain('Per qualified lead')
      expect(labels).toContain('Per sale')
      expect(t.rows[0][labels.indexOf('Per sale')].text).toBe('₹500.00')
    }
  })

  it('shows "—", never 0, when there is no spend figure', async () => {
    h.perf = perf({
      ads: [row({ spend: null, costPerLead: null, costPerQualified: null, costPerSale: null, roas: null })],
      campaigns: [{ ...row({ spend: null, costPerLead: null, costPerQualified: null, costPerSale: null, roas: null }), ads: 1 }],
      totals: { ...perf().totals, spend: null, costPerLead: null, costPerQualified: null, costPerSale: null, roas: null },
    })
    const doc = await adReport(ctx())
    expect(kpis(doc.blocks).find((i) => i.label === 'Cost per sale')?.value).toBe('—')
    const t = table(doc.blocks, 'ads')!
    const labels = t.columns.map((c) => c.label)
    expect(t.rows[0][labels.indexOf('Per qualified lead')].text).toBe('—')
    expect(t.rows[0][labels.indexOf('Per sale')].text).toBe('—')
  })

  it('has a table by channel that adds up to the totals, with no spend invented', async () => {
    const doc = await adReport(ctx())
    const t = table(doc.blocks, 'channels')!
    expect(t).toBeTruthy()
    const labels = t.columns.map((c) => c.label)
    const leads = t.rows.reduce((s, r) => s + (r[labels.indexOf('Leads')].value as number), 0)
    expect(leads).toBe(10)
    expect(t.rows.map((r) => r[0].text)).toEqual(['WhatsApp', 'Website'])
    expect(t.rows.every((r) => r[labels.indexOf('Spent')].text === '—')).toBe(true)
  })

  it('links to the full Ads page', async () => {
    const doc = await adReport(ctx())
    const f = doc.blocks.flatMap((b) => (b.kind === 'findings' ? b.items : []))
    expect(f.some((x) => x.action?.href === '/ads' && x.action.label === 'Open Ads for the full view')).toBe(true)
  })
})

describe('Ad report: channels and notes', () => {
  it('has clear labels, a total row equal to the totals, and says what is counted', async () => {
    h.perf = perf({ byChannel: [
      { channel: 'whatsapp', arrivals: 15, leads: 7, qualified: 3, won: 2 },
      { channel: 'website', arrivals: 0, leads: 2, qualified: 1, won: 0 },
      { channel: 'manual', arrivals: 0, leads: 1, qualified: 1, won: 0 },
    ] })
    const doc = await adReport(ctx())
    const t = table(doc.blocks, 'channels')!
    expect(t.rows.map((r) => r[0].text)).toEqual(['WhatsApp', 'Website', 'Added by hand'])
    const labels = t.columns.map((c) => c.label)
    expect(t.total![0].text).toBe('Total')
    expect(t.total![labels.indexOf('Leads')].text).toBe('10')
    expect(t.total![labels.indexOf('Won')].text).toBe('2')
    expect(t.note).toMatch(/came from an ad/i)
    expect(t.note).toMatch(/came in.*only.*this period/i)
  })

  it('explains qualified and per sale', async () => {
    const doc = await adReport(ctx())
    const notes = (doc.notes ?? []).join(' ')
    expect(notes).toMatch(/Qualified = marked qualified or won/)
    expect(notes).toMatch(/Per sale = this period's leads that were won/)
  })
})

describe('Ad report: By channel against the KPIs', () => {
  it('the By channel total equals the Leads and Won cards, labels are plain', async () => {
    h.perf = perf({
      totals: { ...perf().totals, leads: 10, won: 2, qualified: 5 },
      byChannel: [
        { channel: 'whatsapp', arrivals: 15, leads: 7, qualified: 3, won: 2 },
        { channel: 'lead_form', arrivals: 3, leads: 2, qualified: 1, won: 0 },
        { channel: 'phone_app', arrivals: 0, leads: 1, qualified: 1, won: 0 },
      ],
    })
    const doc = await adReport(ctx())
    const t = table(doc.blocks, 'channels')!
    const labels = t.columns.map((c) => c.label)
    const items = kpis(doc.blocks)
    expect(t.total![labels.indexOf('Leads')].text).toBe(items.find((i) => i.label === 'Leads')!.value)
    expect(t.total![labels.indexOf('Won')].text).toBe(items.find((i) => i.label === 'Won')!.value)
    expect(t.rows.map((r) => r[0].text)).toEqual(['WhatsApp', 'Lead Ads form', 'Phone app'])
  })
})
