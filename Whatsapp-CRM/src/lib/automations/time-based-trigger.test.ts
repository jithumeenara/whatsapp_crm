import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('./meta-send', () => ({}))
vi.mock('@/lib/leads/create-from-automation', () => ({}))

import { triggerMatches } from './engine'
import type { Automation } from '@/types'

const auto = (id: string) => ({ id, trigger_type: 'time_based', trigger_config: {} }) as unknown as Automation

describe('a "time based" automation', () => {
  it('runs only when the dispatch names it', () => {
    expect(triggerMatches(auto('a1'), { vars: { time_based_automation_id: 'a1' } })).toBe(true)
  })
  it('ignores a dispatch for another automation or none', () => {
    expect(triggerMatches(auto('a1'), { vars: { time_based_automation_id: 'a2' } })).toBe(false)
    expect(triggerMatches(auto('a1'), {})).toBe(false)
    expect(triggerMatches(auto('a1'), undefined)).toBe(false)
  })
})
