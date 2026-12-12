/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from './testkit'

/**
 * Step 1c review: an id or cursor that only LOOKS like a uuid (36 hex characters and dashes) used to reach
 * the database, which refuses to cast it and answered 500. It is a 404 / ignored cursor, and the
 * database is never asked.
 */
const h = vi.hoisted(() => ({ db: null as any, asked: 0 }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { decodeCursor, markAlertRead } from './member-notifications'

beforeEach(() => {
  h.db = makeFakeDb()
  h.asked = 0
  const real = h.db.prisma.memberNotification
  for (const k of ['findFirst', 'updateMany'] as const) {
    const fn = real[k]
    real[k] = (...a: any[]) => { h.asked += 1; return fn(...a) }
  }
})

const LOOKALIKES = ['a'.repeat(36), '-'.repeat(36), 'abcdef01abcd-abcd-abcd-abcdef0123456']

describe('markAlertRead', () => {
  it.each(LOOKALIKES)('%s is not an alert id: false, and nothing is asked of the database', async (id) => {
    expect(await markAlertRead(ACC, USER_A, id)).toBe(false)
    expect(h.asked).toBe(0)
  })
})

describe('decodeCursor', () => {
  it.each(LOOKALIKES)('a cursor ending in %s is ignored', (id) => {
    expect(decodeCursor(`2026-12-07T10:00:00.000Z|${id}`)).toBeNull()
  })
  it('a real cursor still decodes', () => {
    expect(decodeCursor('2026-12-07T10:00:00.000Z|00000000-0000-4000-8000-0000000000a1')).toMatchObject({ id: '00000000-0000-4000-8000-0000000000a1' })
  })
})
