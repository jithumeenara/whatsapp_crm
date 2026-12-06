import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Row { id: string; item_id: string; name: string | null; question: string | null; answer: string | null; content: string | null; created_at: Date }
const h = vi.hoisted(() => ({
  store: [] as Array<Record<string, unknown>>,
  item: null as null | Record<string, unknown>,
  findFirstWhere: [] as unknown[],
  n: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findFirst: async ({ where }: { where: { id: string; account_id: string } }) => {
        h.findFirstWhere.push(where)
        return h.item && h.item.id === where.id && where.account_id === 'acc' ? h.item : null
      },
    },
    // A tiny table behind the raw SQL: it reads the statement text to decide what to do.
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      const sql = q.sql
      if (/INSERT INTO knowledge_entry_versions/.test(sql)) {
        const [account_id, item_id, name, question, answer, content] = q.values
        const id = `v${++h.n}`
        h.store.push({ id, account_id, item_id, name, question, answer, content, created_at: new Date(1_000 + h.n) })
        return [{ id }]
      }
      if (/ORDER BY created_at DESC, id DESC\s+LIMIT 1/.test(sql)) {
        const mine = h.store.filter((r) => r.account_id === q.values[0] && r.item_id === q.values[1])
        return mine.slice(-1).reverse()
      }
      if (/WHERE id = /.test(sql)) {
        return h.store.filter((r) => r.id === q.values[0] && r.item_id === q.values[1] && r.account_id === q.values[2])
      }
      return []
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      if (/DELETE FROM knowledge_entry_versions/.test(q.sql)) {
        const keep = q.values[4] as number
        const mine = h.store.filter((r) => r.account_id === q.values[0] && r.item_id === q.values[1])
        const drop = new Set(mine.slice(0, Math.max(0, mine.length - keep)).map((r) => r.id))
        h.store = h.store.filter((r) => !drop.has(r.id))
      }
      return 1
    },
  },
}))

import { getVersion, MAX_VERSIONS, snapshotItemVersion } from './versions'

const item = (over: Record<string, unknown> = {}) => ({ id: 'I1', kind: 'text', name: 'Fees', question: null, answer: null, content: 'v0', ...over })

beforeEach(() => {
  h.store = []; h.n = 0; h.findFirstWhere = []
  h.item = item()
})

describe('snapshotItemVersion', () => {
  it('keeps what the entry holds now', async () => {
    expect(await snapshotItemVersion('acc', 'I1', 'u1')).toBe('v1')
    expect(h.store).toHaveLength(1)
    expect(h.store[0]).toMatchObject({ account_id: 'acc', item_id: 'I1', content: 'v0' })
  })

  it('does not keep the same content twice in a row', async () => {
    await snapshotItemVersion('acc', 'I1', 'u1')
    expect(await snapshotItemVersion('acc', 'I1', 'u1')).toBeNull()
    expect(h.store).toHaveLength(1)
  })

  it('keeps only the newest 20 per entry', async () => {
    for (let i = 0; i < 25; i++) {
      h.item = item({ content: `text ${i}` })
      await snapshotItemVersion('acc', 'I1', 'u1')
    }
    expect(h.store).toHaveLength(MAX_VERSIONS)
    expect(h.store[0].content).toBe('text 5')
    expect(h.store[h.store.length - 1].content).toBe('text 24')
  })

  it('does nothing for entries whose text comes from a source, or another account', async () => {
    h.item = item({ kind: 'website' })
    expect(await snapshotItemVersion('acc', 'I1', 'u1')).toBeNull()
    h.item = item()
    expect(await snapshotItemVersion('other', 'I1', 'u1')).toBeNull()
    expect(h.store).toHaveLength(0)
    expect(h.findFirstWhere).toContainEqual({ id: 'I1', account_id: 'other' })
  })
})

describe('getVersion (what Restore reads)', () => {
  it('returns a version only inside its own account and entry', async () => {
    await snapshotItemVersion('acc', 'I1', 'u1')
    expect((await getVersion('acc', 'I1', 'v1'))?.content).toBe('v0')
    expect(await getVersion('other', 'I1', 'v1')).toBeNull()
    expect(await getVersion('acc', 'I2', 'v1')).toBeNull()
  })
})

export type { Row }
