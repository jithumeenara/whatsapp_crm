import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('./team-hours', () => ({ teamHoursNow: async () => null }))

/**
 * Bug (review of 62fc502, 2026-12-07): a handover because the AI service
 * failed (e.g. the Hospital's 429 limit) was logged as 'other', so Reports
 * showed AI outages under "Other". It must keep its own reason.
 */
describe('a failed AI reply in the handover log', () => {
  it('keeps the reason generation_failed', async () => {
    const { handoverRecord } = await import('./handover-log')
    const row = handoverRecord({ accountId: 'a', conversationId: 'c', source: 'ai', reason: 'generation_failed' }, true)
    expect(row.reason).toBe('generation_failed')
  })
})
