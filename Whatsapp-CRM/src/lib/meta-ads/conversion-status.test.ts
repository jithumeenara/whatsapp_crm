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
  counts: [] as Array<Record<string, unknown>>,
  fbFails: false,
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
        if (text.includes('facebook_config')) return h.fbFails ? Promise.reject(new Error('db down')) : Promise.resolve(h.fbConnected ? [{ ok: 1 }] : [])
        if (text.includes('instagram_config')) return Promise.resolve(h.igPage ? [{ page_id: h.igPage }] : [])
        return Promise.resolve([])
      }
      const s = q as { values: unknown[]; sql: string }
      h.sqlCalls.push({ values: s.values, sql: s.sql })
      return Promise.resolve(h.rows)
    },
    metaAdsConfig: { findUnique: () => Promise.resolve({ dataset_id: h.adsDataset, access_token: h.adsToken }) },
    conversionSettings: { findUnique: () => Promise.resolve({ crm_dataset_id: h.crmDataset, enabled: h.enabled }) },
    conversionEvent: { count: (a: { where: Record<string, unknown> }) => { h.counts.push(a.where); return Promise.resolve(4) }, updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 2 }) } },
  },
}))

import { explainReason, summarize, loadConversionStatus, requeueSkipped, retryableCounts, oldFailedCount } from './conversion-status'
import { TOO_OLD_MS } from './conversion-messages'
import { GET } from '@/app/api/meta-ads/conversions/status/route'

beforeEach(() => {
  h.role = 'owner'; h.rows = []; h.sqlCalls = []; h.tzCalls = 0; h.zoneKnown = true
  h.adsDataset = null; h.adsToken = null; h.crmDataset = null; h.enabled = true; h.fbConnected = false; h.igPage = null; h.updates = []; h.counts = []; h.fbFails = false
})

const row = (channel: string, status: string, reason: string | null, n = 1, last_sent: string | null = null, old = false) => ({ channel, status, reason, n, last_sent, old })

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

describe('old results', () => {
  it('an old failed or skipped result says it is too old and keeps its real cause visible', () => {
    const wa = summarize([row('whatsapp', 'failed', 'Meta refused the event — check the connection in Settings.', 2, null, true), row('whatsapp', 'skipped', 'Connect Ads first.', 1, null, true)]).find((c) => c.channel === 'whatsapp')!
    expect(wa.reasons).toHaveLength(2)
    expect(wa.reasons.every((r) => r.text.startsWith('Too old for Meta (about 7 days).'))).toBe(true)
    expect(wa.reasons.map((r) => r.text).join(' ')).toMatch(/Meta refused the result/)
    expect(wa.reasons.map((r) => r.text).join(' ')).toMatch(/Ads is not connected/)
    expect(wa.reasons[0].action).toMatch(/cannot be sent/i)
  })
  it('a row skipped as too old at send time shows the line once, with no "Last error" repeat', () => {
    const wa = summarize([row('whatsapp', 'skipped', 'Too old for Meta (about 7 days).', 2, null, true)]).find((c) => c.channel === 'whatsapp')!
    expect(wa.reasons).toHaveLength(1)
    expect(wa.reasons[0].text).toBe('Too old for Meta (about 7 days).')
  })
  it('recent problems stay on top even when old rows outnumber them', () => {
    const wa = summarize([
      row('whatsapp', 'failed', 'Meta refused the event — check the connection in Settings.', 50, null, true),
      row('whatsapp', 'failed', 'Meta did not allow it — the app needs the events permission (and Advanced Access for other businesses).', 40, null, true),
      row('whatsapp', 'skipped', 'Connect Ads first.', 30, null, true),
      row('whatsapp', 'skipped', 'Connect WhatsApp with Quick Connect so the results dataset is created.', 20, null, true),
      row('whatsapp', 'failed', 'The connection expired — reconnect it in Settings.', 1),
    ]).find((c) => c.channel === 'whatsapp')!
    expect(wa.reasons).toHaveLength(3)
    expect(wa.reasons[0].text).toMatch(/connection has expired/i)
    expect(wa.reasons[0].text).not.toMatch(/^Too old/)
    expect(wa.reasonsMore).toBe(2)
  })
  it('the switched-off skip tells the owner what to do only when sending really is off', () => {
    const off = summarize([row('whatsapp', 'skipped', 'Sending is switched off.', 1)], false).find((c) => c.channel === 'whatsapp')!
    expect(off.reasons[0].action).toMatch(/Switch it on above/)
    const on = summarize([row('whatsapp', 'skipped', 'Sending is switched off.', 1)], true).find((c) => c.channel === 'whatsapp')!
    expect(on.reasons[0].action).not.toMatch(/Switch it on above/)
    expect(on.reasons[0].action).toMatch(/Make sure sending is on, then use Retry/)
  })
  it('the old-count query is cut at the same line as everything else', async () => {
    await oldFailedCount('acc-1')
    const w = h.counts[0] as { status: string; account_id: string; created_at: { lt: Date } }
    expect(w).toMatchObject({ status: 'failed', account_id: 'acc-1' })
    expect(Math.abs(Date.now() - w.created_at.lt.getTime() - TOO_OLD_MS)).toBeLessThan(5_000)
  })
  it('a skip that can never be fixed keeps its own reason even when old', () => {
    const wa = summarize([row('whatsapp', 'skipped', 'No ad click id for this chat.', 1, null, true)]).find((c) => c.channel === 'whatsapp')!
    expect(wa.reasons[0].text).toMatch(/didn't come from an ad/)
  })
  it('the status query marks old rows with the shared cutoff, bound as a value', async () => {
    await loadConversionStatus('acc-1', 'Asia/Kolkata')
    const dates = h.sqlCalls[0].values.filter((v): v is Date => v instanceof Date)
    expect(dates.some((d) => Math.abs(Date.now() - d.getTime() - TOO_OLD_MS) < 5_000)).toBe(true)
    expect(h.sqlCalls[0].sql).not.toMatch(/interval '7 days'/)
  })
})

describe('shared messages', () => {
  it('a switched-off skip is explained and told to switch on and Retry', () => {
    const r = explainReason('Sending is switched off.', 'skipped', 'whatsapp')
    expect(r.text).toMatch(/switched off/i)
    expect(r.action).toMatch(/Retry/)
  })
  it('a database error in the Messenger lookup is logged, not swallowed', async () => {
    h.fbFails = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await loadConversionStatus('acc-1', 'Asia/Kolkata')
    expect(out.setup.messengerConnected).toBe(false)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('retryableCounts', () => {
  it('counts failed rows from the last 7 days, and skipped rows only if their cause is fixed', async () => {
    h.adsDataset = '123456'
    const out = await retryableCounts('acc-1')
    expect(out).toEqual({ failed: 4, skipped: 4 })
    for (const w of h.counts) {
      expect(w.account_id).toBe('acc-1')
      const age = Date.now() - (w.created_at as { gte: Date }).gte.getTime()
      expect(age).toBeGreaterThan(6.9 * 86_400_000)
      expect(age).toBeLessThan(7.1 * 86_400_000)
    }
  })
  it('with nothing connected, only the switched-off skips count (sending is on again)', async () => {
    await retryableCounts('acc-1')
    const skipped = h.counts.find((w) => w.status === 'skipped') as { last_error: { in: string[] } }
    expect(skipped.last_error.in).toEqual(['Sending is switched off.'])
  })
  it('counts none while sending is switched off', async () => {
    h.enabled = false; h.adsDataset = '123456'
    expect(await retryableCounts('acc-1')).toEqual({ failed: 0, skipped: 0 })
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
  it('only results from the last 7 days are requeued, and the switched-off skip is picked up', async () => {
    h.adsDataset = '123456'; h.adsToken = 'enc'
    await requeueSkipped('acc-1')
    const where = h.updates[0].where as { created_at: { gte: Date } }
    const age = Date.now() - where.created_at.gte.getTime()
    expect(age).toBeGreaterThan(6.9 * 86_400_000)
    expect(age).toBeLessThan(7.1 * 86_400_000)
    expect(JSON.stringify(h.updates[0].where)).toContain('Sending is switched off.')
  })
  it('with nothing connected, only the switched-off skips are requeued', async () => {
    await requeueSkipped('acc-1')
    expect((h.updates[0].where as { last_error: { in: string[] } }).last_error.in).toEqual(['Sending is switched off.'])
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
