/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A, USER_B, makeFakeDb } from '@/lib/notifications/testkit'

/** Stored alerts: every read and every "mark read" is for the signed-in member only. */
const h = vi.hoisted(() => ({ db: null as any, ctx: {} as any, allow: true }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => h.ctx,
  toErrorResponse: (e: Error) => new Response(JSON.stringify({ error: e.message }), { status: 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: h.allow }), rateLimitResponse: () => new Response('slow', { status: 429 }) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata', humanDate: () => '7 December 2026' }))

import { GET } from './route'
import { POST as READ_ONE } from './[id]/read/route'
import { POST as READ_ALL } from './read-all/route'

const IDS = {
  a1: '00000000-0000-4000-8000-0000000000a1',
  a2: '00000000-0000-4000-8000-0000000000a2',
  b1: '00000000-0000-4000-8000-0000000000b1',
  x1: '00000000-0000-4000-8000-0000000000c1',
}
let t = Date.now()
const note = (id: string, account_id: string, user_id: string, title = 'T') => ({
  id, account_id, user_id, kind: 'lead_assigned', title, body: 'b', link: '/leads/1', urgent: false, read_at: null, telegram_status: 'sent', dedupe_key: id, created_at: new Date((t += 1000)),
})

beforeEach(() => {
  h.db = makeFakeDb()
  h.ctx = { accountId: ACC, userId: USER_A, role: 'agent' }
  h.allow = true
  t = Date.now()
  h.db.notifications.rows.push(note(IDS.a1, ACC, USER_A, 'mine 1'), note(IDS.a2, ACC, USER_A, 'mine 2'), note(IDS.b1, ACC, USER_B, 'Binu only'), note(IDS.x1, ACC2, USER_A, 'other workspace'))
})

const call = (id: string) => READ_ONE(new Request('http://x', { method: 'POST' }), { params: Promise.resolve({ id }) })
const get = (qs = '') => GET(new Request(`http://x/api/notifications/alerts${qs}`))

describe('GET /api/notifications/alerts', () => {
  it('lists only my own alerts, newest first, in my workspace', async () => {
    const body = await (await get()).json()
    expect(body.items.map((i: any) => i.title)).toEqual(['mine 2', 'mine 1'])
    expect(body.unread).toBe(2)
    expect(body.items[0].date_label).toBe('7 December 2026')
    expect(JSON.stringify(body)).not.toContain('Binu only')
    expect(JSON.stringify(body)).not.toContain('other workspace')
  })

  it('pages with a cursor', async () => {
    for (let i = 0; i < 35; i++) h.db.notifications.rows.push(note(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, ACC, USER_A, `n${i}`))
    const first = await (await get()).json()
    expect(first.items).toHaveLength(30)
    expect(first.next).toBeTruthy()
    const second = await (await get(`?before=${encodeURIComponent(first.next)}`)).json()
    expect(second.items.length).toBe(7) // 37 mine in all
    const seen = new Set([...first.items, ...second.items].map((i: any) => i.id))
    expect(seen.size).toBe(37)
    expect(second.next).toBeNull()
  })

  it('an empty list is a normal answer', async () => {
    h.ctx = { accountId: ACC, userId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', role: 'agent' }
    expect(await (await get()).json()).toMatchObject({ items: [], next: null, unread: 0 })
  })

  it('is rate limited', async () => {
    h.allow = false
    expect((await get()).status).toBe(429)
  })

  it('a database without migration 219 gives an empty list, not an error', async () => {
    h.db.prisma.memberNotification.findMany = () => Promise.reject(Object.assign(new Error('The table does not exist'), { code: 'P2021' }))
    expect(await (await get()).json()).toMatchObject({ items: [], unread: 0 })
  })
})

describe('mark read', () => {
  it('marks my own alert', async () => {
    expect((await call(IDS.a1)).status).toBe(200)
    expect(h.db.notifications.rows.find((r: any) => r.id === IDS.a1).read_at).toBeInstanceOf(Date)
  })

  it("cannot mark somebody else's alert: 404 and it stays unread", async () => {
    const res = await call(IDS.b1)
    expect(res.status).toBe(404)
    expect(h.db.notifications.rows.find((r: any) => r.id === IDS.b1).read_at).toBeNull()
  })

  it("cannot mark an alert of another workspace, even with the same person's id", async () => {
    expect((await call(IDS.x1)).status).toBe(404)
    expect(h.db.notifications.rows.find((r: any) => r.id === IDS.x1).read_at).toBeNull()
  })

  it('a made-up id is a 404', async () => {
    expect((await call('nope')).status).toBe(404)
  })

  it('read-all marks only mine', async () => {
    const res = await READ_ALL()
    expect((await res.json()).marked).toBe(2)
    const unread = h.db.notifications.rows.filter((r: any) => r.read_at === null).map((r: any) => r.id).sort()
    expect(unread).toEqual([IDS.b1, IDS.x1].sort())
  })
})
