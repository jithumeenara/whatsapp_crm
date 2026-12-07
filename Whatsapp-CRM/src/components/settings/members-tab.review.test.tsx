// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Step 1c review S1: a supervisor can open Settings → Members (to reach "My alerts"),
 * but the team list and its admin controls answer 403 for them. They must see only
 * their own alerts card, and the page must not even ask for the team.
 */
const h = vi.hoisted(() => ({
  auth: { userId: 'u1', isAdmin: false, canManageMembers: true, accountRole: 'supervisor' as string },
  fetched: [] as string[],
}))

vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {}, info: () => {} } }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => h.auth }))
vi.mock('@/hooks/use-realtime', () => ({ useRealtime: () => ({}) }))
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => async () => true }))
vi.mock('./my-alerts-card', () => ({ MyAlertsCard: () => createElement('div', { 'data-testid': 'my-alerts' }, 'My alerts card') }))
vi.mock('@/lib/api-fetch', () => ({
  apiFetch: async (url: string) => {
    h.fetched.push(String(url))
    return { json: async () => ({ members: [], invitations: [] }) }
  },
  errorText: (_e: unknown, f: string) => f,
}))

import { MembersTab } from './members-tab'

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  h.fetched = []
})

async function mount() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('fetch', async (url: string) => {
    h.fetched.push(String(url))
    return { ok: true, status: 200, json: async () => ({ members: [], invitations: [], telegram_bot_connected: true }) }
  })
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => { root!.render(createElement(MembersTab)) })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  return el
}

describe('Settings → Members for a supervisor', () => {
  it('shows only "My alerts": no team list, and the team endpoints are never called', async () => {
    h.auth = { userId: 'u1', isAdmin: false, canManageMembers: true, accountRole: 'supervisor' }
    const el = await mount()
    expect(el.querySelector('[data-testid="my-alerts"]')).not.toBeNull()
    expect(h.fetched.filter((u) => u.includes('/api/account/members') || u.includes('/api/account/invitations'))).toEqual([])
  })

  it('an admin still gets the team list below the alerts card', async () => {
    h.auth = { userId: 'u1', isAdmin: true, canManageMembers: true, accountRole: 'admin' }
    const el = await mount()
    expect(el.querySelector('[data-testid="my-alerts"]')).not.toBeNull()
    expect(h.fetched.some((u) => u.includes('/api/account/members'))).toBe(true)
  })
})
