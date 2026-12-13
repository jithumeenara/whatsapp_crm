// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/** A lead whose own branch is switched off is counted under another: say which. */
const h = vi.hoisted(() => ({ lead: {} as Record<string, string | null> }))
vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: 'supervisor' }) }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async (url: string) => url === '/api/branches'
    ? { json: async () => ({ branches: [{ id: 'old', name: 'Old', is_active: false }, { id: 'north', name: 'North', is_active: true }] }) }
    : { json: async () => h.lead },
}))
import { LeadBranch } from './lead-branch'

let root: Root; let el: HTMLDivElement
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el) })
afterEach(() => { act(() => root.unmount()); el.remove() })

describe('lead branch picker', () => {
  it('own branch off: says it is switched off and which branch it is counted under', async () => {
    h.lead = { branch_id: 'old', number_branch_id: 'north', counted_branch_id: 'north' }
    act(() => root.render(createElement(LeadBranch, { leadId: 'l' })))
    await flush()
    expect(el.textContent).toMatch(/Old is switched off; counted under North/)
  })
  it('own branch off and nothing else: counted as Unassigned', async () => {
    h.lead = { branch_id: 'old', number_branch_id: null, counted_branch_id: null }
    act(() => root.render(createElement(LeadBranch, { leadId: 'l' })))
    await flush()
    expect(el.textContent).toMatch(/Old is switched off; counted under Unassigned/)
  })
  it('the clear option is called "Use the number\'s branch"', async () => {
    h.lead = { branch_id: 'north', number_branch_id: 'north', counted_branch_id: 'north' }
    act(() => root.render(createElement(LeadBranch, { leadId: 'l' })))
    await flush()
    expect(el.querySelector('option[value=""]')?.textContent).toMatch(/Use the number's branch/)
  })
  it('a lead with no WhatsApp number: the empty option says Unassigned', async () => {
    h.lead = { branch_id: null, number_branch_id: null, counted_branch_id: null, has_number: false } as never
    act(() => root.render(createElement(LeadBranch, { leadId: 'l' })))
    await flush()
    expect(el.querySelector('option[value=""]')?.textContent).toBe('Unassigned')
  })
})
