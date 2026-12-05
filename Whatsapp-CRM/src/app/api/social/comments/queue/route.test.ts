import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The reply queue routes: viewer+ reads, supervisor+ cancels / sends now,
 * admin+ changes the settings. Every query carries the caller's own
 * workspace id — an id in the body never reaches another workspace's row.
 */

const ACC = '11111111-1111-4111-8111-111111111111'
const ITEM = '44444444-4444-4444-8444-444444444444'
const h = vi.hoisted(() => ({
  budgetLeft: true,
  role: 'viewer' as string,
  accountIds: [] as unknown[],
  writes: [] as Array<{ sql: string; values: unknown[] }>,
  owner: '' as string,
  sends: 0,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async (_page: string, min: string) => {
    const rank = ['viewer', 'agent', 'supervisor', 'admin', 'owner']
    if (rank.indexOf(h.role) < rank.indexOf(min)) throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: ACC, userId: 'u-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response(null, { status: 429 }), RATE_LIMITS: { send: {} } }))
vi.mock('@/lib/meta/social-comments', () => ({ automatedPrivateReply: async () => { h.sends++; return { ok: true, contactId: null } } }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('account_id =')) h.accountIds.push(values.find((v) => v === ACC || (typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) && v !== ITEM)))
      if (sql.includes('FROM comment_settings')) return [{ hourly_cap: 700, spike_public_reply: null }]
      if (sql.includes('FROM private_reply_queue q') && sql.includes("status = 'queued'")) {
        return [{ id: ITEM, channel: 'instagram', status: 'queued', priority: 3, attempts: 0, last_error: null, created_at: new Date(), sent_at: null, from_name: 'Asha', from_username: null, comment_text: 'fee?', text: 'Sent you the details' }]
      }
      if (sql.includes('UPDATE private_reply_queue SET claimed_at')) {
        // Only this workspace's item can be claimed.
        return values.includes(h.owner) ? [{ id: ITEM, account_id: h.owner, channel: 'instagram', comment_id: ITEM, text: 'r', user_id: ITEM, attempts: 1 }] : []
      }
      return []
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      h.writes.push({ sql, values })
      if (sql.includes('INSERT INTO private_reply_usage')) return h.budgetLeft ? 1 : 0
      if (sql.includes("SET status = 'cancelled'")) return values.includes(h.owner) ? 1 : 0
      return 1
    },
  },
}))

import { GET, POST, PUT } from './route'

const post = (body: unknown) => new Request('http://x', { method: 'POST', body: JSON.stringify(body) })
const put = (body: unknown) => new Request('http://x', { method: 'PUT', body: JSON.stringify(body) })

beforeEach(() => {
  h.role = 'viewer'; h.accountIds = []; h.writes = []; h.owner = ACC; h.sends = 0
})

describe('roles', () => {
  it('a viewer reads the queue and the budget, scoped to the workspace', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.queued[0]).toMatchObject({ id: ITEM, from_name: 'Asha', priority: 3, comment_preview: 'fee?' })
    expect(body.budget.map((b: { channel: string }) => b.channel)).toEqual(['instagram', 'facebook'])
    expect(body.settings).toEqual({ hourly_cap: 700, spike_public_reply: null })
    expect(body.timezone).toBe('Asia/Kolkata')
    expect(JSON.stringify(body)).not.toMatch(/token|user_id|account_id/)
    expect(h.accountIds.length).toBeGreaterThan(0)
    expect(h.accountIds.every((a) => a === ACC)).toBe(true)
  })

  it('a viewer or agent cannot cancel or send now; nothing changes', async () => {
    for (const role of ['viewer', 'agent']) {
      h.role = role
      expect((await POST(post({ action: 'cancel', id: ITEM }))).status).toBe(403)
      expect((await POST(post({ action: 'send_now', id: ITEM }))).status).toBe(403)
    }
    expect(h.writes).toEqual([])
    expect(h.sends).toBe(0)
  })

  it('a supervisor cancels and sends now; but cannot change the settings', async () => {
    h.role = 'supervisor'
    expect((await POST(post({ action: 'cancel', id: ITEM }))).status).toBe(200)
    expect((await POST(post({ action: 'send_now', id: ITEM }))).status).toBe(200)
    expect(h.sends).toBe(1)
    expect((await PUT(put({ hourly_cap: 500 }))).status).toBe(403)
  })

  it('an admin saves the settings, field by field, validated', async () => {
    h.role = 'admin'
    expect((await PUT(put({ hourly_cap: 800 }))).status).toBe(400)
    expect((await PUT(put({ hourly_cap: 49 }))).status).toBe(400)
    expect((await PUT(put({ hourly_cap: 12.5 }))).status).toBe(400)
    expect((await PUT(put({ spike_public_reply: 'x'.repeat(301) }))).status).toBe(400)
    expect((await PUT(put({ spike_public_reply: 5 }))).status).toBe(400)
    expect((await PUT(put({ account_id: 'other' }))).status).toBe(400)
    expect(h.writes).toEqual([])
    const res = await PUT(put({ hourly_cap: 600, spike_public_reply: '  Check your DM 📩  ', account_id: 'other', role: 'owner' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ hourly_cap: 600, spike_public_reply: 'Check your DM 📩' })
    const w = h.writes.find((x) => x.sql.includes('INSERT INTO comment_settings'))!
    expect(w.values).toEqual([ACC, 600, 'Check your DM 📩'])
  })
})

describe('account scoping', () => {
  it("an id belonging to another workspace is never cancelled or sent", async () => {
    h.role = 'supervisor'
    h.owner = '99999999-9999-4999-8999-999999999999' // the item lives elsewhere
    expect((await POST(post({ action: 'cancel', id: ITEM }))).status).toBe(409)
    expect((await POST(post({ action: 'send_now', id: ITEM }))).status).toBe(409)
    expect(h.sends).toBe(0)
    // Every write carried the caller's workspace id.
    for (const w of h.writes) expect(w.values).toContain(ACC)
  })

  it('a bad action or id is refused in plain words', async () => {
    h.role = 'supervisor'
    const bad = await POST(post({ action: 'delete', id: ITEM }))
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toMatch(/cancel or send now/)
    expect((await POST(post({ action: 'cancel', id: '1 OR 1=1' }))).status).toBe(404)
  })

  it('send now with no budget left answers in plain words and keeps the item', async () => {
    h.role = 'supervisor'
    h.budgetLeft = false
    const res = await POST(post({ action: 'send_now', id: ITEM }))
    h.budgetLeft = true
    expect(res.status).toBe(429)
    expect((await res.json()).error).toMatch(/limit is used up/)
    expect(h.sends).toBe(0)
    vi.restoreAllMocks()
  })
})
