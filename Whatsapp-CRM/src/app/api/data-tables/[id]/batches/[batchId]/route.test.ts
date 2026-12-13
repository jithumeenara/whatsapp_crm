import { beforeEach, describe, expect, it, vi } from 'vitest'

const T = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-1111-4111-8111-111111111111'

const h = vi.hoisted(() => ({
  member: { ok: true as boolean, status: 403, body: { error: 'Forbidden' } },
  table: { id: 't', name: 'Registrations', form_config: { group: { enabled: true, label: 'Participant', person_keys: ['name'], min: 1, max: 10 } } } as null | Record<string, unknown>,
  rows: [] as Array<Record<string, unknown>>,
  updated: 0,
  executed: [] as unknown[][],
  findManyWhere: null as unknown,
  tableWhere: null as unknown,
  audits: [] as unknown[],
}))

vi.mock('@/lib/data-store/access', () => ({
  dataStoreMember: () => Promise.resolve(h.member.ok ? { ok: true, ctx: { accountId: 'acc', userId: 'u1', role: 'agent' } } : h.member),
  rowRank: (m: string) => (m === 'GET' ? 'viewer' : 'agent'),
}))
vi.mock('@/lib/audit', () => ({ audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('@/lib/data-store/record-events', () => ({ afterRecordsChanged: () => {} }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhooks: () => {} }))
vi.mock('@/lib/db', () => ({
  prisma: {
    dataTable: { findFirst: (a: { where: unknown }) => { h.tableWhere = a.where; return Promise.resolve(h.table) } },
    dataField: {
      findMany: () => Promise.resolve([
        { field_key: 'programme', label: 'Programme', field_type: 'select' },
        { field_key: 'status', label: 'Status', field_type: 'select' },
        { field_key: 'name', label: 'Name', field_type: 'text' },
        { field_key: 'aadhaar_no', label: 'ID number', field_type: 'text' },
      ]),
    },
    dataRecord: {
      findMany: (a: { where: unknown }) => { h.findManyWhere = a.where; return Promise.resolve(h.rows) },
    },
    $executeRaw: (...args: unknown[]) => { h.executed.push(args); return Promise.resolve(h.updated) },
  },
}))

import { GET, PATCH } from './route'

const ctx = (t = T, b = B) => ({ params: Promise.resolve({ id: t, batchId: b }) })
const patch = (body: unknown, t = T, b = B) =>
  PATCH(new Request('http://x', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), ctx(t, b))

beforeEach(() => {
  h.member = { ok: true, status: 403, body: { error: 'Forbidden' } }
  h.table = { id: 't', name: 'Registrations', form_config: { group: { enabled: true, label: 'Participant', person_keys: ['name'], min: 1, max: 10 } } }
  h.rows = [
    { id: 'r1', batch_index: 1, data: { name: 'Anu', programme: 'A', aadhaar_no: '1111' }, created_at: new Date(), updated_at: new Date() },
    { id: 'r2', batch_index: 2, data: { name: 'Ravi', programme: 'A', aadhaar_no: '2222' }, created_at: new Date(), updated_at: new Date() },
  ]
  h.updated = 2
  h.executed = []
  h.audits = []
  h.findManyWhere = null
  h.tableWhere = null
})

describe('one group of a public form, edited together', () => {
  it('refuses someone who is not signed in or not allowed', async () => {
    h.member = { ok: false, status: 401, body: { error: 'Unauthorized' } }
    expect((await patch({ values: { status: 'x' } })).status).toBe(401)
    expect(h.executed).toHaveLength(0)
  })

  it('refuses a batch id that is not a real uuid, before any query', async () => {
    const res = await patch({ values: { status: 'x' } }, T, 'not-a-uuid')
    expect(res.status).toBe(400)
    expect(h.executed).toHaveLength(0)
    expect((await GET(new Request('http://x'), ctx(T, 'x'.repeat(36)))).status).toBe(400)
  })

  it('looks the table up with the account, and answers 404 for another account’s table', async () => {
    h.table = null
    const res = await patch({ values: { status: 'x' } })
    expect(res.status).toBe(404)
    expect(h.tableWhere).toMatchObject({ id: T, account_id: 'acc' })
    expect(h.executed).toHaveLength(0)
  })

  it('the group list is scoped by account, table and batch, and never shows ID numbers', async () => {
    const res = await GET(new Request('http://x'), ctx())
    const body = await res.json()
    expect(h.findManyWhere).toMatchObject({ account_id: 'acc', table_id: T, batch_id: B })
    expect(body.records).toHaveLength(2)
    expect(JSON.stringify(body)).not.toContain('1111')
    expect(body.editable.map((f: { field_key: string }) => f.field_key)).toEqual(['programme', 'status'])
  })

  it('changes the shared fields on every row in one statement, and audits it', async () => {
    const res = await patch({ values: { status: 'confirmed' } })
    expect(res.status).toBe(200)
    expect(h.executed).toHaveLength(1)
    const sql = (h.executed[0][0] as { sql: string }).sql
    expect(sql).toMatch(/UPDATE data_records/i)
    expect(sql).toMatch(/account_id/)
    expect(sql).toMatch(/table_id/)
    expect(sql).toMatch(/batch_id/)
    const body = await res.json()
    expect(body.updated).toBe(2)
    expect(JSON.stringify(body)).not.toContain('1111')
    expect(h.audits).toHaveLength(1)
    expect(JSON.stringify(h.audits[0])).not.toContain('confirmed')
    expect(h.audits[0]).toMatchObject({ action: 'record.updated' })
  })

  it('refuses a per-person or sensitive field, and changes nothing', async () => {
    expect((await patch({ values: { name: 'Hacked' } })).status).toBe(400)
    expect((await patch({ values: { aadhaar_no: '9' } })).status).toBe(400)
    expect((await patch({ values: { not_a_field: '9' } })).status).toBe(400)
    expect(h.executed).toHaveLength(0)
  })

  it('answers 404 when the group has no rows in this table', async () => {
    h.updated = 0
    expect((await patch({ values: { status: 'x' } })).status).toBe(404)
  })
})
