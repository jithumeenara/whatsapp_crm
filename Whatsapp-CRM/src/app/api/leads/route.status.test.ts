import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * BUGS.md "lead status accepts any text": PATCH was fixed, but creating a
 * lead (screen or API key) still saved any status text, which hid the lead
 * from every status filter (and migration 244 makes the database refuse it).
 * A status outside the lead statuses is refused with a plain message; none
 * given means 'new'.
 */

const ACC = 'acc'
const h = vi.hoisted(() => ({
  contacts: [] as Array<Record<string, unknown>>,
  people: [] as Array<Record<string, unknown>>,
  leads: [] as Array<Record<string, unknown>>,
  contactUpdates: [] as Array<Record<string, unknown>>,
  detailsSaved: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: async () => ({ accountId: 'acc', userId: 'me', role: 'agent' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/contacts/callable', () => ({ withCallablePhones: (x: unknown) => x }))
vi.mock('@/lib/leads/origin', () => ({ leadOrigin: async () => ({ whatsapp_config_id: null, ad_id: null }) }))
vi.mock('@/lib/leads/owned-refs', () => ({ checkOwnedRefs: async () => null }))
vi.mock('@/lib/leads/contact-details', async () => {
  const actual = await vi.importActual<typeof import('@/lib/leads/contact-details')>('@/lib/leads/contact-details')
  return { ...actual, saveContactDetails: async (_a: string, contactId: string, d: Record<string, unknown>) => { h.detailsSaved.push({ contactId, ...d }) } }
})
vi.mock('@/lib/contacts/find-or-create', () => ({
  findOrCreateContact: async ({ phone }: { phone: string }) => {
    const c = h.contacts.find((x) => x.phone === phone)
    return { contact: c, created: false }
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: async ({ where }: { where: { id: string; account_id: string } }) => h.contacts.find((c) => c.id === where.id && c.account_id === where.account_id) ?? null,
      update: async (a: Record<string, unknown>) => { h.contactUpdates.push(a); return {} },
    },
    contactPerson: {
      findFirst: async ({ where }: { where: { id: string; account_id: string; contact_id: string } }) =>
        h.people.find((p) => p.id === where.id && p.account_id === where.account_id && p.contact_id === where.contact_id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => { const p = { id: `p${h.people.length + 1}`, ...data }; h.people.push(p); return p },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { const p = h.people.find((x) => x.id === where.id)!; Object.assign(p, data); return p },
    },
    lead: {
      findMany: async ({ where }: { where: { contact_id: string; account_id: string; person_id?: string | null } }) =>
        h.leads.filter((l) => l.contact_id === where.contact_id && l.account_id === where.account_id && ('person_id' in where ? (l.person_id ?? null) === where.person_id : true))
          .map((l) => ({ ...l, assignee: null, activities: [] })),
      create: async ({ data }: { data: Record<string, unknown> }) => { const l = { id: `L${h.leads.length + 1}`, ...data, contact: null, assignee: null }; h.leads.push(l); return l },
    },
    leadActivity: { create: async () => ({}) },
  },
}))

import { POST } from './route'

const post = (body: unknown) => POST(new NextRequest('http://x/api/leads', { method: 'POST', body: JSON.stringify(body) }))

beforeEach(() => {
  h.contacts = [{ id: 'C1', account_id: ACC, name: 'Ravi (father)', phone: '919847012345' }, { id: 'C9', account_id: 'other', name: 'X', phone: '911111111111' }]
  h.people = [{ id: '11111111-1111-4111-8111-111111111111', account_id: ACC, contact_id: 'C1', name: 'Anu' }, { id: '99999999-9999-4999-8999-999999999999', account_id: 'other', contact_id: 'C9', name: 'Not yours' }]
  h.leads = [{ id: 'L0', account_id: ACC, contact_id: 'C1', person_id: null, title: 'Ravi', status: 'new' }]
  h.contactUpdates = []; h.detailsSaved = []
})

describe('new lead status', () => {
  it('a status that is not a lead status is refused with a plain message, nothing saved', async () => {
    const before = h.leads.length
    const res = await post({ title: 'Course enquiry', status: 'contacted' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/status/i)
    expect(h.leads.length).toBe(before)
  })

  it('a lead status is kept; none given is new', async () => {
    expect((await post({ title: 'A', status: 'follow_up' })).status).toBe(201)
    expect(h.leads.at(-1)).toMatchObject({ status: 'follow_up' })
    expect((await post({ title: 'B' })).status).toBe(201)
    expect(h.leads.at(-1)).toMatchObject({ status: 'new' })
    expect((await post({ title: 'C', status: '' })).status).toBe(201)
    expect(h.leads.at(-1)).toMatchObject({ status: 'new' })
  })

  it('attack inputs: a number, an object, a huge string, SQL text and a near-miss are all refused', async () => {
    for (const status of [123, { in: ['new'] }, 'x'.repeat(100_000), "new'; DROP TABLE leads; --", 'New', ' new', '__proto__']) {
      expect((await post({ title: 'A', status })).status).toBe(400)
    }
  })
})
