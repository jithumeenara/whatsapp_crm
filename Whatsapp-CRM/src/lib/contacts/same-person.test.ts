import { describe, expect, it } from 'vitest'
import { findSamePerson } from './same-person'

/**
 * Human-like AI plan 1b, item 2 (2026-12-13): an Instagram / Messenger /
 * website customer types their number (saved as alternate_phone). When that
 * number is an existing WhatsApp contact's number, the contact and lead
 * screens say "this may be the same person". Only a hint — nothing joins
 * on its own, and only this workspace's contacts are ever looked at.
 */
type Row = { id: string; account_id: string; name: string | null; phone: string | null; alternate_phone: string | null; email: string | null; created_at: Date; merged_into_contact_id: string | null; archived_at: Date | null }

const at = new Date('2026-12-01T10:00:00Z')
const rows: Row[] = [
  { id: 'ig', account_id: 'A', name: 'Anu (Instagram)', phone: '17841400000000001', alternate_phone: '+91 94950 43668', email: null, created_at: at, merged_into_contact_id: null, archived_at: null },
  { id: 'wa', account_id: 'A', name: 'Anu', phone: '919495043668', alternate_phone: null, email: null, created_at: at, merged_into_contact_id: null, archived_at: null },
  { id: 'other-acc', account_id: 'B', name: 'Someone else', phone: '919495043668', alternate_phone: null, email: null, created_at: at, merged_into_contact_id: null, archived_at: null },
  { id: 'gone', account_id: 'A', name: 'Merged away', phone: '09495043668', alternate_phone: null, email: null, created_at: at, merged_into_contact_id: 'wa', archived_at: null },
  { id: 'web', account_id: 'A', name: 'Web visitor', phone: 'web:abc', alternate_phone: null, email: null, created_at: at, merged_into_contact_id: null, archived_at: null },
]

// A small stand-in for the database. The SQL's number match is deliberately
// rough; this fake is rougher still (every live contact in the workspace),
// so the exact matching in the code is what the tests check.
const db = {
  contact: {
    findFirst: async (q: { where: { id: string; account_id: string } }) => rows.find((r) => r.id === q.where.id && r.account_id === q.where.account_id) ?? null,
  },
  $queryRaw: async (_s: TemplateStringsArray, ...v: unknown[]) => {
    const [accountId, contactId] = v as string[]
    return rows.filter((r) => r.account_id === accountId && r.merged_into_contact_id === null && r.archived_at === null && r.id !== contactId)
  },
}

describe('findSamePerson', () => {
  it('the Instagram contact whose typed number is a WhatsApp contact\'s number is told about it', async () => {
    const out = await findSamePerson(db as never, 'A', 'ig')
    expect(out.map((m) => m.id)).toEqual(['wa'])
    expect(out[0].reasons).toContain('Alternate number matches')
    // The WhatsApp contact (a real number) is the one to keep.
    expect(out[0].keep).toBe('wa')
  })

  it('and the WhatsApp contact is told about the Instagram one', async () => {
    const out = await findSamePerson(db as never, 'A', 'wa')
    expect(out.map((m) => m.id)).toEqual(['ig'])
    expect(out[0].keep).toBe('wa')
  })

  it('never another workspace\'s contact, a merged-away one, or a placeholder', async () => {
    const ids = (await findSamePerson(db as never, 'A', 'ig')).map((m) => m.id)
    expect(ids).not.toContain('other-acc')
    expect(ids).not.toContain('gone')
    expect(ids).not.toContain('web')
  })

  it('a contact from another workspace gets nothing', async () => {
    expect(await findSamePerson(db as never, 'B', 'ig')).toEqual([])
  })

  it('a contact with no real number gets nothing', async () => {
    expect(await findSamePerson(db as never, 'A', 'web')).toEqual([])
  })

  it('a placeholder phone never leaves the server', async () => {
    const out = await findSamePerson(db as never, 'A', 'wa')
    expect(out[0].phone).toBeNull() // the Instagram id stored as phone is not a number
  })
})
