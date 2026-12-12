// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/** Step 1c review H1: the real useAuth flags — isAdmin is exact-match, false for an owner. */
const h = vi.hoisted(() => ({ role: 'owner' as string, fetched: [] as string[] }))
function flags(role: string) {
  return {
    userId: 'u1', accountRole: role, isOwner: role === 'owner', isAdmin: role === 'admin',
    isSupervisor: role === 'supervisor', canManageMembers: role === 'owner' || role === 'admin' || role === 'supervisor',
  }
}

vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {}, info: () => {} } }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => flags(h.role) }))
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

async function mount(role: string) {
  h.role = role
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

describe('Members tab by role', () => {
  it.each(['owner', 'admin'])('%s sees the team', async (role) => {
    await mount(role)
    expect(h.fetched.some((u) => u.includes('/api/account/members') || u.includes('/members'))).toBe(true)
  })
  it.each(['supervisor', 'agent', 'viewer'])('%s sees only My alerts', async (role) => {
    const el = await mount(role)
    expect(el.querySelector('[data-testid="my-alerts"]')).not.toBeNull()
    expect(h.fetched.some((u) => u.includes('members'))).toBe(false)
  })
})
