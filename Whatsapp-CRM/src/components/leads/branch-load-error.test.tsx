// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * When the branches cannot be loaded, the lead picker and the bulk "Set
 * branch" say so and offer Retry. They never pretend there are none.
 */
const h = vi.hoisted(() => ({ fail: true, calls: 0 }))
vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: 'supervisor' }) }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async (url: string) => {
    h.calls++
    if (h.fail) throw new Error('boom')
    if (url === '/api/branches') return { json: async () => ({ branches: [{ id: 'b1', name: 'North', is_active: true }] }) }
    return { json: async () => ({ branch_id: null, number_branch_id: null }) }
  },
}))

import { LeadBranch } from './lead-branch'
import { BulkBranchSelect } from './bulk-branch-select'

let root: Root
let el: HTMLDivElement
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  h.fail = true; h.calls = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el)
})
afterEach(() => { act(() => root.unmount()); el.remove(); vi.restoreAllMocks() })

const retry = () => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Try again' || b.textContent === 'Retry') as HTMLButtonElement

describe('branches that fail to load', () => {
  it('the lead picker shows a short error and Try again, then the picker', async () => {
    act(() => root.render(createElement(LeadBranch, { leadId: 'l1' })))
    await flush()
    expect(el.querySelector('[role=alert]')?.textContent).toMatch(/Could not load the branches/)
    h.fail = false
    await act(async () => { retry().click() })
    await flush()
    expect(el.querySelector('select')).toBeTruthy()
    expect(el.querySelector('[role=alert]')).toBeNull()
  })

  it('the bulk Set branch shows an error and Retry, then the select', async () => {
    act(() => root.render(createElement(BulkBranchSelect, { onPick: () => {} })))
    await flush()
    expect(el.querySelector('[role=alert]')?.textContent).toMatch(/Branches did not load/)
    h.fail = false
    await act(async () => { retry().click() })
    await flush()
    expect(el.querySelector('select')?.textContent).toMatch(/North/)
  })
})
