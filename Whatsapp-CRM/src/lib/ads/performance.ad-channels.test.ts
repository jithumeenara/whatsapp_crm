import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: { metaAdsConfig: { findUnique: async () => null }, adCatalog: { upsert: async () => ({}) } } }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))

import { assemble, type SpendResult } from './performance'

/**
 * Bug (local browser check, stage1): the "By ad" Channel column showed "—" for an
 * ad whose leads the "By channel" table counted under WhatsApp, because the ad's
 * channels came only from recorded ad clicks. Both tables must name the same channels.
 */
const A = '120000000000001'
const spend: SpendResult = { status: 'ok', currency: 'INR', rows: [{ adId: A, adName: 'A', adsetId: '1', adsetName: 's', campaignId: '9', campaignName: 'C', spend: 100, clicks: 1 }] }

describe('an ad names the same channels as the By channel table', () => {
  it('uses the lead channels when no ad click was recorded', () => {
    const p = assemble({
      leads: [{ ad_id: A, leads: 2, won: 0, lost: 0, qualified: 0 }],
      revenue: [], catalog: [], spend, otherLeads: 0,
      touches: [],
      channels: [{ ad_id: A, channel: 'whatsapp', arrivals: 0, leads: 2, qualified: 0, won: 0 }],
    })
    expect(p.ads[0].channels).toEqual(['whatsapp'])
  })

  it('joins click and lead channels once each, with the same merged names', () => {
    const p = assemble({
      leads: [{ ad_id: A, leads: 3, won: 0, lost: 0, qualified: 0 }],
      revenue: [], catalog: [], spend, otherLeads: 0,
      touches: [{ ad_id: A, arrivals: 2, channels: ['whatsapp'], headline: null }],
      channels: [
        { ad_id: A, channel: 'whatsapp', arrivals: 2, leads: 2, qualified: 0, won: 0 },
        { ad_id: A, channel: 'facebook_lead_ad', arrivals: 0, leads: 1, qualified: 0, won: 0 },
      ],
    })
    expect(p.ads[0].channels).toEqual(['whatsapp', 'lead_form'])
  })
})
