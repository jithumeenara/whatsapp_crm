import { describe, expect, it, vi } from 'vitest'

// Saving the style checks must keep any other keys in the same column
// (reply length / tone / emoji live there too) — a merge, not a replace.

const h = vi.hoisted(() => ({ sql: '' as string, values: [] as unknown[] }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: async (q: { strings: readonly string[]; values: unknown[] }) => {
      h.sql = q.strings.join('?')
      h.values = q.values
      return 1
    },
  },
}))

import { setStyleSettings } from './reply-style-store'

describe('setStyleSettings', () => {
  it('merges the checks into what is stored, scoped to the account', async () => {
    await setStyleSettings('acc-1', { checks: 'act' } as never)
    expect(h.sql).toMatch(/style_settings = COALESCE\(style_settings, '\{\}'::jsonb\) \|\| \?::jsonb/)
    expect(h.sql).toMatch(/WHERE account_id = \?::uuid/)
    expect(h.values).toEqual([JSON.stringify({ checks: 'act' }), 'acc-1'])
  })
})
