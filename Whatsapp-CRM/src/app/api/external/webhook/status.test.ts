import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * BUGS.md "lead status accepts any text": the external webhook saved the
 * caller's lead.status as given. Any other system's word ("contacted",
 * "Hot") hid the lead from every status filter, and with migration 244 the
 * database refuses it. An outside system's lead must never be lost over it:
 * a new lead falls back to 'new', an existing lead keeps its status, and the
 * reply says so.
 */

const OWNER = '44444444-4444-4444-8444-444444444444'
const ACC = '11111111-1111-4111-8111-111111111111'

const h = vi.hoisted(() => ({
  calls: [] as Array<{ ctx: Record<string, unknown>; entry: Record<string, unknown> }>,
  secretOk: true,
  created: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
  existing: null as Record<string, unknown> | null,
}))

vi.mock('@/lib/audit/write', async (orig) => {
  const real = await orig<typeof import('@/lib/audit/write')>()
  return {
    ...real,
    audit: vi.fn(async (ctx: Record<string, unknown>, e: unknown) => {
      for (const entry of (Array.isArray(e) ? e : [e]) as Array<Record<string, unknown>>) h.calls.push({ ctx, entry })
    }),
  }
})
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => (h.secretOk ? [{ account_id: ACC }] : [])),
    profile: { findFirst: vi.fn(async () => ({ user_id: OWNER })) },
    contact: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async (a: { data: Record<string, unknown> }) => { h.created.push(a.data); return { id: 'contact-1' } }),
      update: vi.fn(),
    },
    lead: {
      findFirst: vi.fn(async () => h.existing),
      create: vi.fn(async (a: { data: Record<string, unknown> }) => { h.created.push(a.data); return { id: 'lead-1' } }),
      update: vi.fn(async (a: { data: Record<string, unknown> }) => { h.updated.push(a.data); return { id: 'lead-0' } }),
    },
    leadActivity: { create: vi.fn(async () => ({})) },
  },
}))

import { NextRequest } from 'next/server'
import { POST } from './route'
import { resetThrottleForTests, flushThrottled } from '@/lib/audit/throttle'
import { prepare } from '@/lib/audit/write'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const tick = () => new Promise((r) => setTimeout(r, 0))

function post(body: unknown, secret = 's3cret', ip = `10.1.0.${Math.floor(Math.random() * 250)}`) {
  return POST(new NextRequest(`http://x/api/external/webhook?secret=${secret}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  h.calls.length = 0
  h.created.length = 0
  h.updated.length = 0
  h.existing = null
  h.secretOk = true
  resetThrottleForTests()
  __resetRateLimitForTests()
})

describe('external webhook lead status', () => {
  it('a new lead with a status outside the list is still saved, as new, and the reply says why', async () => {
    const res = await post({ contact: { name: 'Anu', phone: '+919847012345' }, lead: { title: 'Enquiry', status: 'contacted' } })
    expect(res.status).toBe(200)
    const lead = h.created.find((d) => 'title' in d)!
    expect(lead.status).toBe('new')
    expect(JSON.stringify(await res.json())).toMatch(/status/i)
  })

  it('an existing lead keeps its status when the caller sends one outside the list', async () => {
    h.existing = { id: 'lead-0', status: 'visited', notes: null }
    const res = await post({ external_id: 'hms-1', contact: { name: 'Anu', phone: '+919847012345' }, lead: { title: 'Enquiry', status: 'Hot' } })
    expect(res.status).toBe(200)
    expect(h.updated).toHaveLength(1)
    expect('status' in h.updated[0]).toBe(false)
  })

  it('a lead status is kept as sent', async () => {
    await post({ contact: { name: 'Anu', phone: '+919847012345' }, lead: { title: 'Enquiry', status: 'follow_up' } })
    expect(h.created.find((d) => 'title' in d)!.status).toBe('follow_up')
  })

  it('attack inputs: an object, a huge string or SQL text as status never reach the database, the reply stays short', async () => {
    for (const status of [{ in: ['new'] }, 'x'.repeat(100_000), "new'; DROP TABLE leads; --"]) {
      h.created.length = 0
      const res = await post({ contact: { name: 'Anu', phone: '+919847012345' }, lead: { title: 'Enquiry', status } })
      expect(res.status).toBe(200)
      expect(h.created.find((d) => 'title' in d)!.status).toBe('new')
      expect((await res.text()).length).toBeLessThan(600)
    }
  })
})
