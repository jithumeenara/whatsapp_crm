import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { formatTurnTimings } from './customer-pipeline'

const base = { retrieval: 0, embedding: 0, promptSources: 12, generation: 800, checks: 3, total: 820 }

describe('ai-latency log line', () => {
  it('says when the knowledge search was skipped for small talk', () => {
    expect(formatTurnTimings({ ...base, retrievalSkipped: true })).toContain('retrieval-skipped=small-talk')
  })
  it('says nothing extra when it ran', () => {
    expect(formatTurnTimings({ ...base, retrieval: 240, embedding: 180 })).not.toContain('skipped')
  })
})
