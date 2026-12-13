import { describe, expect, it, vi } from 'vitest'

vi.mock('./reports/all', () => ({ allReport: vi.fn() }))
vi.mock('./reports/leads', () => ({ leadReport: vi.fn() }))
vi.mock('./reports/agents', () => ({ agentReport: vi.fn() }))
vi.mock('./reports/sales', () => ({ salesReport: vi.fn() }))
vi.mock('./reports/spending', () => ({ spendingReport: vi.fn() }))
vi.mock('./reports/ads', () => ({ adReport: vi.fn() }))
vi.mock('./reports/branches', () => ({ branchReport: vi.fn() }))

import { accessFor, findReport, menuFor } from './registry'

describe('Branch report access', () => {
  const supervisor = { userId: 's', role: 'supervisor' as const }
  const agent = { userId: 'a', role: 'agent' as const }
  it('hidden until a branch exists, then for supervisors and above only', () => {
    expect(menuFor(supervisor).some((m) => m.key === 'branches')).toBe(false)
    expect(menuFor(supervisor, { branches: false }).some((m) => m.key === 'branches')).toBe(false)
    expect(menuFor(supervisor, { branches: true }).some((m) => m.key === 'branches')).toBe(true)
    expect(menuFor(agent, { branches: true }).some((m) => m.key === 'branches')).toBe(false)
    expect(accessFor(findReport('branches')!, agent).allowed).toBe(false)
  })
  it('a supervisor sees it without money; an admin with', () => {
    expect(accessFor(findReport('branches')!, supervisor)).toMatchObject({ allowed: true, canSeeMoney: false })
    expect(accessFor(findReport('branches')!, { userId: 'd', role: 'admin' })).toMatchObject({ allowed: true, canSeeMoney: true })
  })
})
