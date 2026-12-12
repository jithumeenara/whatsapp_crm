/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@prisma/client'
import { ACC, USER_A, makeFakeDb } from './testkit'

/**
 * The alert list pages by (created_at, id). Postgres keeps microseconds; a JS Date keeps
 * milliseconds. A cursor made from a Date therefore cut the time to the millisecond and the
 * next page compared against the cut value: alerts created inside the same millisecond as the
 * last one shown could be skipped or shown twice. The cursor now carries the database's own
 * time as text, and the page is compared in SQL on the pair (created_at, id).
 */
const h = vi.hoisted(() => ({ db: null as any, real: null as any }))
vi.mock('@/lib/db', () => ({
  get prisma() {
    return h.real ?? h.db.prisma
  },
}))

import { decodeCursor, listAlerts } from './member-notifications'

const ID = '00000000-0000-4000-8000-0000000000a1'

beforeEach(() => {
  h.db = makeFakeDb()
  h.real = null
})

describe('alert cursor', () => {
  it('keeps the microseconds of the last alert shown', () => {
    expect(decodeCursor(`2026-12-07T10:00:00.123456Z|${ID}`)).toEqual({ at: '2026-12-07T10:00:00.123456Z', id: ID })
  })

  it('still reads an older millisecond cursor, and refuses a made-up time', () => {
    expect(decodeCursor(`2026-12-07T10:00:00.000Z|${ID}`)).toMatchObject({ id: ID })
    expect(decodeCursor(`yesterday|${ID}`)).toBeNull()
    expect(decodeCursor(`2026-12-07T10:00:00.123456Z'; DROP TABLE x;--|${ID}`)).toBeNull()
  })

  it('compares the page against the cursor in SQL, on (created_at, id), scoped to the member', async () => {
    const seen: Array<{ sql: string; values: unknown[] }> = []
    h.db.prisma.$queryRaw = async (q: { sql: string; values: unknown[] }) => {
      seen.push(q)
      return []
    }
    await listAlerts({ accountId: ACC, userId: USER_A, before: `2026-12-07T10:00:00.123456Z|${ID}` })
    const paged = seen.find((q) => /member_notifications/.test(q.sql))!
    expect(paged.sql).toMatch(/\(created_at, id\) </)
    expect(paged.values).toEqual(expect.arrayContaining([ACC, USER_A, '2026-12-07T10:00:00.123456Z', ID]))
  })
})

// Against a real PostgreSQL (set ALERTS_EQUIV_DB, e.g. crm_test_scratch). The table may not exist
// there (migration 219), so the test makes a temporary one that exists only inside a
// transaction that is rolled back.
const target = process.env.ALERTS_EQUIV_DB
const url = (() => {
  if (!target || !process.env.DATABASE_URL) return null
  const u = new URL(process.env.DATABASE_URL)
  u.pathname = `/${target}`
  return u.toString()
})()

class Rollback extends Error {}

describe.skipIf(!url)('alert paging in the database', () => {
  let db: PrismaClient
  afterAll(async () => {
    h.real = null
    await db?.$disconnect()
  })

  it('every alert is shown exactly once when several share the same millisecond', async () => {
    db = new PrismaClient({ datasourceUrl: url as string })
    const account = randomUUID()
    const user = randomUUID()
    // 12 alerts; groups of 4 share a millisecond and differ only in microseconds.
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: randomUUID(),
      at: `2026-12-07 10:00:0${Math.floor(i / 4)}.123${String(100 + i * 7).padStart(3, '0')}+00`,
    }))
    let shown: string[] = []
    await db
      .$transaction(
        async (tx) => {
          await tx.$executeRaw`CREATE TEMP TABLE member_notifications (
            id uuid PRIMARY KEY, account_id uuid NOT NULL, user_id uuid NOT NULL, kind text NOT NULL, title text NOT NULL,
            body text NOT NULL DEFAULT '', link text, lead_id uuid, conversation_id uuid, urgent boolean NOT NULL DEFAULT false,
            read_at timestamptz, telegram_status text NOT NULL DEFAULT 'skipped', dedupe_key text NOT NULL, created_at timestamptz NOT NULL) ON COMMIT DROP`
          for (const r of rows) {
            await tx.$executeRaw`INSERT INTO member_notifications (id, account_id, user_id, kind, title, dedupe_key, created_at)
              VALUES (${r.id}::uuid, ${account}::uuid, ${user}::uuid, 'system', 't', ${r.id}, ${r.at}::timestamptz)`
          }
          // The count goes through the model (the real, schema-qualified table); only the page is under test.
          h.real = new Proxy(tx, { get: (t, k) => (k === 'memberNotification' ? { count: async () => 0 } : (t as any)[k]) })
          let before: string | null = null
          for (let guard = 0; guard < 20; guard++) {
            const page = await listAlerts({ accountId: account, userId: user, before, limit: 5 })
            shown.push(...page.items.map((i) => i.id))
            if (!page.next) break
            before = page.next
          }
          throw new Rollback()
        },
        { timeout: 60_000 },
      )
      .catch((e) => {
        if (!(e instanceof Rollback)) throw e
      })
    const newestFirst = [...rows].sort((a, b) => (a.at < b.at ? 1 : -1)).map((r) => r.id)
    expect(shown).toEqual(newestFirst)
    shown = []
  }, 90_000)
})
