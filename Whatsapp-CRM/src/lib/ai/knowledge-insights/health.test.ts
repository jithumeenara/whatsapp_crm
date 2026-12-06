import { describe, expect, it } from 'vitest'
import { expiringEntries, unusedEntries, type EntryLite } from './health'

const now = new Date('2026-12-06T00:00:00Z')
const day = 86_400_000
const e = (id: string, over: Partial<EntryLite> = {}): EntryLite => ({
  id, name: `E${id}`, kind: 'qa', status: 'trained', created_at: new Date(now.getTime() - 90 * day), effective_until: null, ...over,
})

describe('unusedEntries', () => {
  it('lists entries no reply cited', () => {
    expect(unusedEntries([e('1'), e('2')], new Set(['1']), now).map((x) => x.id)).toEqual(['2'])
  })
  it('leaves out new, disabled and lapsed entries', () => {
    const list = [
      e('new', { created_at: new Date(now.getTime() - 5 * day) }),
      e('off', { status: 'disabled' }),
      e('lapsed', { effective_until: new Date(now.getTime() - day) }),
      e('old'),
    ]
    expect(unusedEntries(list, new Set(), now).map((x) => x.id)).toEqual(['old'])
  })
  it('handles an empty knowledge base', () => {
    expect(unusedEntries([], new Set(), now)).toEqual([])
  })
})

describe('expiringEntries', () => {
  it('lists end dates within 14 days, soonest first, not past ones', () => {
    const list = [
      e('far', { effective_until: new Date(now.getTime() + 30 * day) }),
      e('late', { effective_until: new Date(now.getTime() + 10 * day) }),
      e('soon', { effective_until: new Date(now.getTime() + 2 * day) }),
      e('past', { effective_until: new Date(now.getTime() - day) }),
      e('none'),
    ]
    expect(expiringEntries(list, now).map((x) => x.id)).toEqual(['soon', 'late'])
  })
})
