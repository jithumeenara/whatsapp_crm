import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: { metaAdsConfig: { findUnique: async () => null }, adCatalog: { upsert: async () => ({}) } } }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))

import { assemble, type SpendResult } from './performance'

const A = '120000000000001'
const B = '120000000000002'
const spend: SpendResult = {
  status: 'ok', currency: 'INR', rows: [
    { adId: A, adName: 'A', adsetId: '1', adsetName: 's', campaignId: '9', campaignName: 'C', spend: 1000, clicks: 10 },
    { adId: B, adName: 'B', adsetId: '1', adsetName: 's', campaignId: '9', campaignName: 'C', spend: 500, clicks: 5 },
  ],
}
const base = {
  leads: [{ ad_id: A, leads: 10, won: 2, lost: 1, qualified: 4 }, { ad_id: B, leads: 3, won: 0, lost: 0, qualified: 1 }],
  revenue: [], catalog: [], spend, otherLeads: 0,
  touches: [{ ad_id: A, arrivals: 12, channels: ['whatsapp', 'instagram'], headline: null }, { ad_id: B, arrivals: 3, channels: ['lead_form'], headline: null }],
  channels: [
    { ad_id: A, channel: 'whatsapp', arrivals: 8, leads: 7, qualified: 3, won: 2 },
    { ad_id: A, channel: 'instagram', arrivals: 4, leads: 3, qualified: 1, won: 0 },
    { ad_id: B, channel: 'lead_form', arrivals: 3, leads: 3, qualified: 1, won: 0 },
  ],
}

describe('by channel', () => {
  it('adds up each channel across ads and the lines equal the totals', () => {
    const p = assemble(base)
    const by = Object.fromEntries(p.byChannel.map((c) => [c.channel, c]))
    expect(by.whatsapp).toMatchObject({ arrivals: 8, leads: 7, qualified: 3, won: 2 })
    expect(by.lead_form).toMatchObject({ leads: 3, won: 0 })
    expect(p.byChannel.reduce((s, c) => s + c.leads, 0)).toBe(p.totals.leads)
    expect(p.byChannel.reduce((s, c) => s + c.qualified, 0)).toBe(p.totals.qualified)
    expect(p.byChannel.reduce((s, c) => s + c.won, 0)).toBe(p.totals.won)
  })

  it('has no spend field: Meta does not split spend by the channel a person used', () => {
    expect('spend' in assemble(base).byChannel[0]).toBe(false)
  })

  it('follows the one-ad-account filter, and is empty without channel rows', () => {
    const p = assemble({ ...base, onlyAds: new Set([B]) })
    expect(p.byChannel.map((c) => c.channel)).toEqual(['lead_form'])
    expect(assemble({ ...base, channels: undefined }).byChannel).toEqual([])
  })
})

describe('channel names', () => {
  it('web, website and web_form are one Website line; unknown sources are Other; counts are merged', () => {
    const p = assemble({
      ...base,
      channels: [
        { ad_id: A, channel: 'web', arrivals: 1, leads: 2, qualified: 1, won: 0 },
        { ad_id: A, channel: 'website', arrivals: 0, leads: 3, qualified: 0, won: 1 },
        { ad_id: B, channel: 'web_form', arrivals: 0, leads: 1, qualified: 0, won: 0 },
        { ad_id: B, channel: 'something_new', arrivals: 0, leads: 2, qualified: 0, won: 0 },
        { ad_id: B, channel: 'other', arrivals: 0, leads: 1, qualified: 0, won: 0 },
      ],
    })
    const by = Object.fromEntries(p.byChannel.map((c) => [c.channel, c]))
    expect(by.website).toMatchObject({ arrivals: 1, leads: 6, won: 1 })
    expect(by.other).toMatchObject({ leads: 3 })
    expect(p.byChannel).toHaveLength(2)
  })
})
