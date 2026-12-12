import { describe, expect, it, vi } from 'vitest'

// An impossible calendar date in the cursor (31 February) passed the shape check and reached the
// database, which cannot cast it: a 500. It is refused with the other made-up cursors instead.
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { decodeCursor } from './member-notifications'

const ID = '00000000-0000-4000-8000-0000000000a1'

describe('alert cursor dates', () => {
  it('refuses days that do not exist', () => {
    expect(decodeCursor(`2026-02-31T10:00:00.123456Z|${ID}`)).toBeNull()
    expect(decodeCursor(`2026-04-31T10:00:00Z|${ID}`)).toBeNull()
    expect(decodeCursor(`2026-02-29T10:00:00Z|${ID}`)).toBeNull() // 2026 is not a leap year
    expect(decodeCursor(`2026-12-07T25:00:00Z|${ID}`)).toBeNull()
  })

  it('still reads real dates, including a leap day', () => {
    expect(decodeCursor(`2028-02-29T23:59:59.999999Z|${ID}`)).toMatchObject({ id: ID })
    expect(decodeCursor(`2026-12-07T10:00:00Z|${ID}`)).toMatchObject({ id: ID })
  })
})
