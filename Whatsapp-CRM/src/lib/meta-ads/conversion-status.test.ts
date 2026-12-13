import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'owner' as string,
  rows: [] as unknown[],
  sqlCalls: [] as Array<{ strings?: string[]; values: unknown[]; sql?: string }>,
  tzCalls: 0,
  zoneKnown: true,
  adsDataset: null as string | null,
  adsToken: null as string | null,
  crmDataset: null as string | null,
  enabled: true,
  fbConnected: false,
  igPage: null as string | null,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
}))

vi.mock('@/lib/auth/account', async () => {
  const { hasMinRole } = await import('@/lib/auth/roles')
  return {
    requireRole: (min: 'owner') => {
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
    // tagged template: first arg is the strings array; Prisma.sql: an object
    $queryRaw: (q: unknown) => {
      if (Array.isArray(q)) {
        const text = (q as string[]).join('?')
        if (text.includes('pg_timezone_names')) { h.tzCalls += 1; return Promise.resolve(h.zoneKnown ? [{ ok: 1 }] : []) }
        if (text.includes('facebook_config')) return Promise.resolve(h.fbConnected ? [{ ok: 1 }] : [])
        if (text.includes('instagram_config')) return Promise.resolve(h.igPage ? [{ page_id: h.igPage }] : [])
        return Promise.resolve([])
      }
      const s = q as { values: unknown[]; sql: string }
      h.sqlCalls.push({ values: s.values, sql: s.sql })
      return Promise.resolve(h.rows)
    },
    metaAdsConfig: { findUnique: () => Promise.resolve({ dataset_id: h.adsDataset, access_token: h.adsToken }) },
    conversionSettings: { findUnique: () => Promise.resolve({ crm_dataset_id: h.crmDataset, enabled: h.enabled }) },
    conversionEvent: { updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 2 }) } },
  },
}))

import { explainReason, summarize, loadConversionStatus, requeueSkipped } from './conversion-status'
import { GET } from '@/app/api/meta-ads/conversions/status/route'

beforeEach(() => {
  h.role = 'owner'; h.rows = []; h.sqlCalls = []; h.tzCalls = 0; h.zoneKnown = true
  h.adsDataset = null; h.adsToken = null; h.crmDataset = null; h.enabled = true; h.fbConnected = false; h.igPage = null; h.updates = []
})

const row = (channel: string, status: string, reason: string | null, n = 1, last_sent: string | null = null) => ({ channel, status, reason, n, last_sent })

describe('summarize', () => {
  it('counts per channel and keeps the latest successful send', () => {
    const out = summarize([
      row('whatsapp', 'sent', null, 4, '2026-12-10T05:00:00Z'),
      row('whatsapp', 'pending', null, 1),
      row('whatsapp', 'failed', 'The connection expired — reconnect it in Settings.', 2),
      row('lead_ads', 'skipped', 'Add the Lead Ads dataset ID in Settings → Ads to send Lead Ads stages.', 3),
      row('lead_ads', 'sent', null, 1, '2026-12-11T05:00:00Z'),
    ])
    const wa = out.find((c) => c.channel === 'whatsapp')!
    expect([wa.sent, wa.waiting, wa.failed, wa.skipped]).toEqual([4, 1, 2, 0])
    expect(wa.lastSentAt).toBe('2026-12-10T05:00:00.000Z')
    expect(wa.reasons[0].action).toMatch(/Reconnect/)
    const la = out.find((c) => c.channel === 'lead_ads')!
    expect(la.skipped).toBe(3)
    expect(la.reasons[0].action).toMatch(/Settings → Ads/)
  })
  it('returns every channel with zeros when there is no data', () => {
    const out = summarize([])
    expect(out.map((c) => c.channel)).toEqual(['whatsapp', 'instagram', 'messenger', 'lead_ads', 'website'])
    expect(out.every((c) => c.sent + c.waiting + c.skipped + c.failed === 0 && c.reasons.length === 0 && c.reasonsMore === 0 && c.lastSentAt === null)).toBe(true)
  })
  it('ignores unknown channels', () => {
    expect(summarize([row('telegram', 'sent', null, 9)]).reduce((s, c) => s + c.sent, 0)).toBe(0)
  })
  it('a failed row says it gave up and to use Retry, never "tried again by itself"', () => {
    const wa = summarize([row('whatsapp', 'failed', 'Meta was busy — will try again.', 2)]).find((c) => c.channel === 'whatsapp')!
    expect(wa.reasons[0].action).toMatch(/Gave up after 6 tries/)
    expect(wa.reasons[0].action).toMatch(/Retry failed/)
    expect(wa.reasons[0].action).not.toMatch(/by itself/i)
  })
  it('a waiting row with a last error shows it, with the try-again wording', () => {
    const wa = summarize([row('whatsapp', 'pending', 'Meta was busy — will try again.', 1)]).find((c) => c.channel === 'whatsapp')!
    expect(wa.waiting).toBe(1)
    expect(wa.reasons).toHaveLength(1)
    expect(wa.reasons[0].text).toMatch(/trying again/i)
  })
  it('a waiting row with no error adds no reason', () => {
    expect(summarize([row('whatsapp', 'pending', null, 3)]).find((c) => c.channel === 'whatsapp')!.reasons).toEqual([])
  })
  it('does not merge a failed and a waiting row with the same message', () => {
    const wa = summarize([row('messenger', 'failed', 'Meta was busy — will try again.', 1), row('messenger', 'pending', 'Meta was busy — will try again.', 2)]).find((c) => c.channel === 'messenger')!
    expect(wa.reasons).toHaveLength(2)
  })
  it('cuts at 3 reasons and says how many more', () => {
    const out = summarize([
      row('whatsapp', 'failed', 'The connection expired — reconnect it in Settings.', 5),
      row('whatsapp', 'failed', 'Meta refused the event — check the connection in Settings.', 4),
      row('whatsapp', 'skipped', 'No ad click id for this chat.', 3),
      row('whatsapp', 'skipped', 'Connect Ads first.', 2),
      row('whatsapp', 'skipped', 'Connect WhatsApp with Quick Connect so the results dataset is created.', 1),
    ]).find((c) => c.channel === 'whatsapp')!
    expect(out.reasons).toHaveLength(3)
    expect(out.reasonsMore).toBe(2)
  })
})

describe('explainReason', () => {
  it('maps the known messages to plain words with an action', () => {
    expect(explainReason('No ad click id for this chat.', 'skipped', 'whatsapp').text).toBe("This chat didn't come from an ad, so Meta can't match it.")
    expect(explainReason('Connect WhatsApp with Quick Connect so the results dataset is created.', 'skipped', 'whatsapp').action).toMatch(/Quick Connect/)
    expect(explainReason('Something new', 'failed', 'whatsapp').text).toBeTruthy()
    expect(explainReason(null, 'failed', 'whatsapp').action).toBeTruthy()
  })
  it('Instagram dataset reason says it goes through the WhatsApp dataset', () => {
    const r = explainReason('Connect WhatsApp with Quick Connect so the results dataset is created.', 'skipped', 'instagram')
    expect(r.text).toBe('Instagram sends through the WhatsApp dataset.')
    expect(r.action).toMatch(/Settings → Ads/)
  })
  it('skipped results say they go again after Retry once fixed', () => {
    expect(explainReason('Connect Ads first.', 'skipped', 'whatsapp').action).toMatch(/Retry/)
  })
})

describe('loadConversionStatus', () => {
  it('queries only this account, in the business zone, with no ::text cast on it', async () => {
    h.rows = [row('whatsapp', 'sent', null, 2, '2026-12-01T00:00:00Z')]
    const out = await loadConversionStatus('acc-1', 'Asia/Kolkata')
    expect(h.sqlCalls).toHaveLength(1)
    expect(h.sqlCalls[0].values).toContain('acc-1')
    expect(h.sqlCalls[0].values).toContain('Asia/Kolkata')
    expect(h.sqlCalls[0].sql).not.toMatch(/::text/)
    expect(out.channels.find((c) => c.channel === 'whatsapp')!.sent).toBe(2)
    expect(out.setup).toEqual({ whatsappDataset: false, leadAdsDataset: false, messengerConnected: false, enabled: true })
  })
  it('on a Postgres that does not know the zone name, falls back to an offset instead of failing', async () => {
    h.zoneKnown = false
    await loadConversionStatus('acc-1', 'Asia/Tokyo')
    expect(h.tzCalls).toBeGreaterThan(0)
    expect(h.sqlCalls[0].sql).toMatch(/make_interval/)
    expect(h.sqlCalls[0].values).not.toContain('Asia/Tokyo')
  })
})

describe('requeueSkipped', () => {
  it('does nothing while sending is switched off', async () => {
    h.enabled = false; h.adsDataset = '123456'
    expect(await requeueSkipped('acc-1')).toBe(0)
    expect(h.updates).toHaveLength(0)
  })
  it('requeues only skipped rows whose cause is fixed, for this account', async () => {
    h.adsDataset = '123456'; h.adsToken = 'enc'
    const n = await requeueSkipped('acc-1')
    expect(n).toBe(2)
    expect(h.updates.length).toBeGreaterThan(0)
    for (const u of h.updates) {
      expect(u.where.account_id).toBe('acc-1')
      expect(u.where.status).toBe('skipped')
      expect(u.data.status).toBe('pending')
    }
    const text = JSON.stringify(h.updates.map((u) => u.where))
    expect(text).toMatch(/results dataset/)
    expect(text).not.toMatch(/Lead Ads dataset ID/)
    expect(text).not.toMatch(/Messenger first/)
    expect(text).not.toMatch(/No ad click id/)
  })
  it('requeues nothing when nothing is fixed', async () => {
    expect(await requeueSkipped('acc-1')).toBe(0)
    expect(h.updates).toHaveLength(0)
  })
})

describe('GET /api/meta-ads/conversions/status', () => {
  it('refuses an agent and an admin (owner only, like the tab)', async () => {
    for (const role of ['agent', 'admin']) {
      h.role = role
      expect((await GET()).status).toBe(403)
    }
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
