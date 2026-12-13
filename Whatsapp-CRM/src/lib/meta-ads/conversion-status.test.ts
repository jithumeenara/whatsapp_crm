import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'owner' as string,
  rows: [] as unknown[],
  sqlCalls: [] as Array<{ values: unknown[] }>,
}))

vi.mock('@/lib/auth/account', async () => {
  const { hasMinRole } = await import('@/lib/auth/roles')
  return {
    requireRole: (min: 'admin') => {
      if (!hasMinRole(h.role as 'owner', min)) return Promise.reject(Object.assign(new Error('no'), { status: 403 }))
      return Promise.resolve({ accountId: 'acc-1', role: h.role })
    },
    toErrorResponse: (e: unknown) => new Response(JSON.stringify({ error: 'x' }), { status: (e as { status?: number }).status ?? 500 }),
  }
})
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: (q: { values: unknown[] }) => { h.sqlCalls.push(q); return Promise.resolve(h.rows) },
    metaAdsConfig: { findUnique: () => Promise.resolve({ dataset_id: null }) },
    conversionSettings: { findUnique: () => Promise.resolve(null) },
  },
}))

import { explainReason, summarize, loadConversionStatus } from './conversion-status'
import { GET } from '@/app/api/meta-ads/conversions/status/route'

beforeEach(() => { h.role = 'owner'; h.rows = []; h.sqlCalls = [] })

describe('summarize', () => {
  it('counts per channel and keeps the latest successful send', () => {
    const out = summarize([
      { channel: 'whatsapp', status: 'sent', reason: null, n: 4, last_sent: '2026-12-10T05:00:00Z' },
      { channel: 'whatsapp', status: 'pending', reason: null, n: 1, last_sent: null },
      { channel: 'whatsapp', status: 'failed', reason: 'The connection expired — reconnect it in Settings.', n: 2, last_sent: null },
      { channel: 'lead_ads', status: 'skipped', reason: 'Add the Lead Ads dataset ID in Settings → Ads to send Lead Ads stages.', n: 3, last_sent: null },
      { channel: 'lead_ads', status: 'sent', reason: null, n: 1, last_sent: '2026-12-11T05:00:00Z' },
    ])
    const wa = out.find((c) => c.channel === 'whatsapp')!
    expect([wa.sent, wa.waiting, wa.failed, wa.skipped]).toEqual([4, 1, 2, 0])
    expect(wa.lastSentAt).toBe('2026-12-10T05:00:00.000Z')
    expect(wa.reasons[0].action).toMatch(/Reconnect/)
    const la = out.find((c) => c.channel === 'lead_ads')!
    expect(la.skipped).toBe(3)
    expect(la.reasons[0].text).toMatch(/dataset/i)
    expect(la.reasons[0].action).toMatch(/Settings → Ads/)
  })
  it('returns every channel with zeros when there is no data', () => {
    const out = summarize([])
    expect(out.map((c) => c.channel)).toEqual(['whatsapp', 'instagram', 'messenger', 'lead_ads', 'website'])
    expect(out.every((c) => c.sent + c.waiting + c.skipped + c.failed === 0 && c.reasons.length === 0 && c.lastSentAt === null)).toBe(true)
  })
  it('merges rows with the same reason and ignores unknown channels', () => {
    const out = summarize([
      { channel: 'messenger', status: 'failed', reason: 'Meta was busy — will try again.', n: 1, last_sent: null },
      { channel: 'messenger', status: 'skipped', reason: 'Meta was busy — will try again.', n: 2, last_sent: null },
      { channel: 'telegram', status: 'sent', reason: null, n: 9, last_sent: null },
    ])
    expect(out.find((c) => c.channel === 'messenger')!.reasons).toEqual([expect.objectContaining({ count: 3 })])
    expect(out.reduce((s, c) => s + c.sent, 0)).toBe(0)
  })
})

describe('explainReason', () => {
  it('maps the known messages to plain words with an action', () => {
    expect(explainReason('No ad click id for this chat.').text).toBe("This chat didn't come from an ad, so Meta can't match it.")
    expect(explainReason('Connect WhatsApp with Quick Connect so the results dataset is created.').action).toMatch(/Quick Connect/)
    expect(explainReason('Something new').text).toBeTruthy()
    expect(explainReason(null).action).toBeTruthy()
  })
})

describe('loadConversionStatus', () => {
  it('queries only this account and the business timezone', async () => {
    h.rows = [{ channel: 'whatsapp', status: 'sent', reason: null, n: 2, last_sent: new Date('2026-12-01T00:00:00Z') }]
    const out = await loadConversionStatus('acc-1', 'Asia/Kolkata')
    expect(h.sqlCalls).toHaveLength(1)
    expect(h.sqlCalls[0].values).toContain('acc-1')
    expect(h.sqlCalls[0].values).toContain('Asia/Kolkata')
    expect(out.channels.find((c) => c.channel === 'whatsapp')!.sent).toBe(2)
    expect(out.setup).toEqual({ whatsappDataset: false, leadAdsDataset: false, enabled: true })
  })
})

describe('GET /api/meta-ads/conversions/status', () => {
  it('refuses an agent', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect(h.sqlCalls).toHaveLength(0)
  })
  it('answers an owner, even with no data', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.channels).toHaveLength(5)
    expect(JSON.stringify(body)).not.toMatch(/token|ctwa|psid/i)
  })
})
