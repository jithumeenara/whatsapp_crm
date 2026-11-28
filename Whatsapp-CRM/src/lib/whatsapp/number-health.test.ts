import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/whatsapp/meta-api', () => ({ META_API_BASE: 'https://graph.facebook.com/v27.0' }))

import { toHealth } from './number-health'
import { sumCost } from './number-checks'

describe('number health', () => {
  it('reads throughput and the portfolio limit in either shape', () => {
    expect(toHealth({ throughput: { level: 'HIGH' }, whatsapp_business_manager_messaging_limit: { current_limit: 'TIER_10K' } })).toMatchObject({ throughput: 'HIGH', messaging_limit: 'TIER_10K' })
    expect(toHealth({ throughput: 'STANDARD', whatsapp_business_manager_messaging_limit: 'TIER_1K', is_on_biz_app: true })).toMatchObject({ throughput: 'STANDARD', messaging_limit: 'TIER_1K', is_on_biz_app: true })
  })
  it('sums pricing_analytics cost however Meta nests it', () => {
    expect(sumCost({ data: [{ data_points: [{ cost: 1.25 }, { cost: 2 }, { cost: 'x' }] }, { data_points: [{ cost: 0.5 }] }] })).toBe(3.75)
    expect(sumCost({ data: [] })).toBeNull()
    expect(sumCost(null)).toBeNull()
  })
})
