import { beforeEach, describe, expect, it, vi } from 'vitest'

// WhatsApp business-scoped user ids (BSUID): read from the webhook, kept on
// the contact without ever replacing a different id, and number / id
// changes applied without merging or stealing another contact's number.

type Row = { id: string; account_id: string; phone: string; wa_user_id: string | null; wa_username: string | null; merged_into_contact_id: string | null }

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  sql: [] as Array<{ text: string; values: unknown[] }>,
  failRaw: false,
}))

// A tiny in-memory stand-in that understands just the statements bsuid.ts runs.
vi.mock('@/lib/db', () => {
  const norm = (s: string) => s.replace(/\s+/g, ' ')
  return {
    prisma: {
      $executeRaw: async (q: { sql: string; values: unknown[] }) => {
        const text = norm(q.sql)
        h.sql.push({ text, values: q.values })
        if (h.failRaw) throw new Error('column "wa_user_id" does not exist')
        const v = q.values
        if (text.includes('COALESCE(wa_user_id')) {
          const [id, name, contactId, accountId, id2] = v as [string, string | null, string, string, string]
          const r = h.rows.find((x) => x.id === contactId && x.account_id === accountId && (x.wa_user_id === null || x.wa_user_id === id2))
          if (!r) return 0
          if (h.rows.some((x) => x !== r && x.account_id === accountId && x.wa_user_id === id)) throw Object.assign(new Error('unique'), { code: '23505' })
          r.wa_user_id = r.wa_user_id ?? id
          r.wa_username = name ?? r.wa_username
          return 1
        }
        if (text.includes('SET wa_user_id = ?')) {
          const [next, contactId, accountId, prevOrNext, acc2, next2, self] = v as string[]
          const r = h.rows.find((x) => x.id === contactId && x.account_id === accountId && (x.wa_user_id === null || x.wa_user_id === prevOrNext))
          if (!r) return 0
          if (h.rows.some((x) => x.account_id === acc2 && x.wa_user_id === next2 && x.id !== self)) return 0
          r.wa_user_id = next
          return 1
        }
        return 0
      },
      $queryRaw: async (q: { sql: string; values: unknown[] }) => {
        const text = norm(q.sql)
        h.sql.push({ text, values: q.values })
        if (h.failRaw) throw new Error('column "wa_user_id" does not exist')
        const [accountId, id] = q.values as string[]
        return h.rows.filter((x) => x.account_id === accountId && x.wa_user_id === id).slice(0, 1).map((x) => ({ id: x.id }))
      },
      contact: {
        findMany: async (a: { where: { account_id: string; phone: { endsWith: string }; merged_into_contact_id?: null } }) =>
          h.rows
            .filter((x) => x.account_id === a.where.account_id && x.phone.endsWith(a.where.phone.endsWith))
            .filter((x) => !('merged_into_contact_id' in a.where) || x.merged_into_contact_id === null)
            .map((x) => ({ id: x.id, phone: x.phone })),
        updateMany: async (a: { where: { id: string; account_id: string }; data: { phone: string } }) => {
          const r = h.rows.find((x) => x.id === a.where.id && x.account_id === a.where.account_id)
          if (!r) return { count: 0 }
          r.phone = a.data.phone
          return { count: 1 }
        },
      },
    },
  }
})

import { bsuidFromWebhook, contactByBsuid, handleSystemChange, rememberBsuid, validUserId, validUsername } from './bsuid'

const ACC = '11111111-1111-1111-1111-111111111111'
const OTHER = '22222222-2222-2222-2222-222222222222'
const C1 = 'aaaaaaaa-0000-0000-0000-000000000001'
const C2 = 'aaaaaaaa-0000-0000-0000-000000000002'
const C3 = 'aaaaaaaa-0000-0000-0000-000000000003'
const OLD_ID = 'US.10230984751029384756'
const NEW_ID = 'US.13491208655302741918'

function row(p: Partial<Row> & { id: string }): Row {
  return { account_id: ACC, phone: '', wa_user_id: null, wa_username: null, merged_into_contact_id: null, ...p }
}

beforeEach(() => {
  h.rows = []
  h.sql = []
  h.failRaw = false
})

describe('bsuidFromWebhook', () => {
  it('maps phone to user id and username (Meta’s documented shape)', () => {
    const m = bsuidFromWebhook({
      contacts: [
        { profile: { name: 'Pablo', username: 'pablomorales' }, wa_id: '16505551234', user_id: NEW_ID },
        { profile: { name: 'No user id' }, wa_id: '919876543210' },
        { profile: { name: 'No phone', username: 'nophone' }, user_id: OLD_ID },
      ],
    })
    expect([...m.entries()]).toEqual([['16505551234', { userId: NEW_ID, username: 'pablomorales' }]])
  })
  it('drops invalid ids and usernames, survives empty or odd input', () => {
    const m = bsuidFromWebhook({
      contacts: [
        { wa_id: '111111111', user_id: "US.1'; DROP TABLE contacts;--" },
        { wa_id: '222222222', user_id: NEW_ID, profile: { username: 'bad name!' } },
        null,
        'x',
      ],
    })
    expect(m.has('111111111')).toBe(false)
    expect(m.get('222222222')).toEqual({ userId: NEW_ID, username: null })
    expect(bsuidFromWebhook(undefined).size).toBe(0)
    expect(bsuidFromWebhook({ contacts: 'nope' }).size).toBe(0)
  })
  it('validates length and characters', () => {
    expect(validUserId('US.ENT.11815799212886844830')).toBe('US.ENT.11815799212886844830')
    expect(validUserId('a'.repeat(161))).toBeNull()
    expect(validUserId('US 123')).toBeNull()
    expect(validUserId(42)).toBeNull()
    expect(validUsername('pablo.morales_1')).toBe('pablo.morales_1')
    expect(validUsername('a'.repeat(41))).toBeNull()
    expect(validUsername('ab')).toBeNull()
    expect(validUsername('pablo-m')).toBeNull()
  })
})

describe('rememberBsuid', () => {
  it('stores the id and username on an empty contact', async () => {
    h.rows = [row({ id: C1, phone: '16505551234' })]
    expect(await rememberBsuid(ACC, C1, NEW_ID, 'pablomorales')).toBe(true)
    expect(h.rows[0]).toMatchObject({ wa_user_id: NEW_ID, wa_username: 'pablomorales' })
  })
  it('never overwrites a different id already stored', async () => {
    h.rows = [row({ id: C1, wa_user_id: OLD_ID, wa_username: 'keep' })]
    expect(await rememberBsuid(ACC, C1, NEW_ID, 'other')).toBe(false)
    expect(h.rows[0]).toMatchObject({ wa_user_id: OLD_ID, wa_username: 'keep' })
    expect(h.sql[0].text).toContain('wa_user_id IS NULL OR wa_user_id = ?')
  })
  it('is scoped to the account', async () => {
    h.rows = [row({ id: C1, account_id: OTHER })]
    expect(await rememberBsuid(ACC, C1, NEW_ID, null)).toBe(false)
    expect(h.rows[0].wa_user_id).toBeNull()
    expect(h.sql[0].text).toContain('account_id = ?::uuid')
    expect(h.sql[0].values).toContain(ACC)
  })
  it('never throws when the migration is missing; rejects a bad id without a query', async () => {
    h.failRaw = true
    await expect(rememberBsuid(ACC, C1, NEW_ID, null)).resolves.toBe(false)
    h.sql = []
    expect(await rememberBsuid(ACC, C1, 'not valid!', null)).toBe(false)
    expect(h.sql).toEqual([])
  })
})

describe('contactByBsuid', () => {
  it('finds within the account only, null on failure', async () => {
    h.rows = [row({ id: C1, account_id: OTHER, wa_user_id: NEW_ID })]
    expect(await contactByBsuid(ACC, NEW_ID)).toBeNull()
    h.rows.push(row({ id: C2, wa_user_id: NEW_ID }))
    expect(await contactByBsuid(ACC, NEW_ID)).toBe(C2)
    h.failRaw = true
    expect(await contactByBsuid(ACC, NEW_ID)).toBeNull()
  })
})

const numberChange = (from: string | undefined, to: string) => ({
  from,
  type: 'system',
  system: { type: 'user_changed_number', wa_id: to, user_id: NEW_ID, previous_user_id: OLD_ID, body: 'changed' },
})

describe('handleSystemChange — user_changed_number', () => {
  it('moves the contact to the new number and the new user id', async () => {
    h.rows = [row({ id: C1, phone: '16505551234', wa_user_id: OLD_ID })]
    const r = await handleSystemChange(ACC, numberChange('16505551234', '12195555358'))
    expect(r).toMatchObject({ kind: 'user_changed_number', contactId: C1, phoneChanged: true, userIdChanged: true })
    expect(h.rows[0]).toMatchObject({ phone: '12195555358', wa_user_id: NEW_ID })
  })
  it('refuses when another contact already has the new number — never merges', async () => {
    h.rows = [row({ id: C1, phone: '16505551234' }), row({ id: C2, phone: '12195555358' })]
    const r = await handleSystemChange(ACC, numberChange('16505551234', '12195555358'))
    expect(r.phoneChanged).toBe(false)
    expect(r.reason).toMatch(/already has the new number/)
    expect(h.rows.map((x) => x.phone)).toEqual(['16505551234', '12195555358'])
  })
  it('a merged-away contact holding the new number still blocks the change', async () => {
    h.rows = [row({ id: C1, phone: '16505551234' }), row({ id: C2, phone: '12195555358', merged_into_contact_id: C3 })]
    expect((await handleSystemChange(ACC, numberChange('16505551234', '12195555358'))).phoneChanged).toBe(false)
  })
  it('another workspace’s contacts are neither changed nor in the way', async () => {
    h.rows = [row({ id: C1, account_id: OTHER, phone: '16505551234' }), row({ id: C2, account_id: OTHER, phone: '12195555358' })]
    const r = await handleSystemChange(ACC, numberChange('16505551234', '12195555358'))
    expect(r.contactId).toBeNull()
    expect(h.rows.map((x) => x.phone)).toEqual(['16505551234', '12195555358'])
  })
  it('finds the contact by its previous user id when the old number is absent', async () => {
    h.rows = [row({ id: C1, phone: '16505551234', wa_user_id: OLD_ID })]
    const r = await handleSystemChange(ACC, numberChange(undefined, '12195555358'))
    expect(r).toMatchObject({ contactId: C1, phoneChanged: true })
  })
})

describe('handleSystemChange — user_changed_user_id', () => {
  const idChange = { type: 'system', system: { type: 'user_changed_user_id', user_id: NEW_ID, previous_user_id: OLD_ID } }
  it('replaces the previous id with the new one', async () => {
    h.rows = [row({ id: C1, wa_user_id: OLD_ID })]
    const r = await handleSystemChange(ACC, idChange)
    expect(r).toMatchObject({ kind: 'user_changed_user_id', contactId: C1, userIdChanged: true })
    expect(h.rows[0].wa_user_id).toBe(NEW_ID)
  })
  it('leaves things alone when another contact already has the new id', async () => {
    h.rows = [row({ id: C1, wa_user_id: OLD_ID }), row({ id: C2, wa_user_id: NEW_ID })]
    const r = await handleSystemChange(ACC, idChange)
    expect(r.userIdChanged).toBe(false)
    expect(h.rows.map((x) => x.wa_user_id)).toEqual([OLD_ID, NEW_ID])
  })
  it('nothing to do when no contact here holds the previous id; never throws', async () => {
    h.rows = [row({ id: C1, account_id: OTHER, wa_user_id: OLD_ID })]
    expect(await handleSystemChange(ACC, idChange)).toMatchObject({ contactId: null, userIdChanged: false })
    h.failRaw = true
    await expect(handleSystemChange(ACC, idChange)).resolves.toMatchObject({ userIdChanged: false })
  })
  it('ignores other system messages', async () => {
    const r = await handleSystemChange(ACC, { type: 'system', system: { type: 'customer_identity_changed' } })
    expect(r.kind).toBe('ignored')
  })
})
