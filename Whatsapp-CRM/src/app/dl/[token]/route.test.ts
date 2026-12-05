import { beforeEach, describe, expect, it, vi } from 'vitest'

/** /dl/<token>: public one-time content link of the follow gate. */
const h = vi.hoisted(() => ({
  open: { outcome: 'not_found' } as Record<string, unknown>,
  limit: true,
  opened: 0,
}))
vi.mock('@/lib/meta/follow-gate', () => ({ openGateLink: async () => { h.opened++; return h.open } }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: h.limit }) }))
vi.mock('@/lib/net/client-ip', () => ({ clientIpKey: () => 'ip' }))
vi.mock('@/lib/files/account-files', () => ({ attachmentHeaders: () => ({}), contentMatchesType: () => true, readAccountFile: async () => null }))

import { GET } from './route'

const TOKEN = 'A'.repeat(43)
const call = (token = TOKEN, ua = 'Mozilla/5.0') =>
  GET(new Request(`https://crm.example/dl/${token}`, { headers: { 'user-agent': ua } }), { params: Promise.resolve({ token }) })

beforeEach(() => { h.open = { outcome: 'not_found' }; h.limit = true; h.opened = 0 })

describe('GET /dl/<token>', () => {
  it('junk token: 404 before the database is asked', async () => {
    const r = await call('../../etc/passwd')
    expect(r.status).toBe(404)
    expect(h.opened).toBe(0)
  })
  it('rate limited: 429 with Retry-After', async () => {
    h.limit = false
    const r = await call()
    expect(r.status).toBe(429)
    expect(r.headers.get('Retry-After')).toBe('60')
    expect(h.opened).toBe(0)
  })
  it('expired: friendly 410, no data', async () => {
    h.open = { outcome: 'expired' }
    const r = await call()
    expect(r.status).toBe(410)
    expect(await r.text()).not.toMatch(/https?:\/\/example|account/i)
  })
  it('forwarded to another browser: 403', async () => {
    h.open = { outcome: 'forwarded' }
    expect((await call()).status).toBe(403)
  })
  it('a link preview robot never uses the link up', async () => {
    const r = await call(TOKEN, 'facebookexternalhit/1.1')
    expect(r.status).toBe(200)
    expect(h.opened).toBe(0)
  })
  it('first open: redirects to the target with a device cookie, no referrer', async () => {
    h.open = { outcome: 'open', target: { kind: 'link', url: 'https://example.com/guide.pdf' } }
    const r = await call()
    expect(r.status).toBe(302)
    expect(r.headers.get('Location')).toBe('https://example.com/guide.pdf')
    expect(r.headers.get('Set-Cookie')).toMatch(/HttpOnly/)
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer')
  })
  it('unsafe target address is not followed', async () => {
    h.open = { outcome: 'open', target: { kind: 'link', url: 'javascript:alert(1)' } }
    expect((await call()).status).toBe(404)
  })
})
