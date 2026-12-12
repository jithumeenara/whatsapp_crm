// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Step 1c review, the admin's member list:
 *  - "Disconnect Telegram" asks first (useConfirm), like every destructive action;
 *  - a broken link (blocked bot) shows its own badge and offers Disconnect and Reconnect (remind);
 *  - when the business has no Telegram bot, the per-row Telegram badges are hidden (the summary line says why).
 */
const h = vi.hoisted(() => ({
  confirms: [] as any[],
  answer: true,
  members: [] as any[],
  bot: true,
  calls: [] as Array<{ url: string; method: string }>,
  toasts: [] as string[],
  reminder: { ok: true, reminded: true } as Record<string, unknown>,
}))

vi.mock('sonner', () => ({ toast: { error: (m: string) => h.toasts.push(`error:${m}`), success: (m: string) => h.toasts.push(`success:${m}`), info: (m: string) => h.toasts.push(`info:${m}`) } }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ userId: 'me', isAdmin: true, canManageMembers: true, accountRole: 'admin', profileLoading: false }) }))
vi.mock('@/hooks/use-realtime', () => ({ useRealtime: () => ({}) }))
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => async (o: any) => { h.confirms.push(o); return h.answer } }))
vi.mock('./my-alerts-card', () => ({ MyAlertsCard: () => null }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async (url: string, init?: { method?: string }) => {
    h.calls.push({ url: String(url), method: init?.method ?? 'GET' })
    return { json: async () => h.reminder }
  },
}))

import { MembersTab } from './members-tab'

const member = (id: string, name: string, telegram: string) => ({
  user_id: id, full_name: name, email: `${id}@x.com`, avatar_url: null, role: 'agent', restrict_to_assigned: false,
  joined_at: '2026-01-01T00:00:00Z', last_seen_at: null, went_offline_at: null, working_hours: null, page_access: null, team: null, handles_categories: [], telegram,
})

let root: Root | null = null
beforeEach(() => {
  h.confirms = []; h.answer = true; h.calls = []; h.toasts = []; h.bot = true; h.reminder = { ok: true, reminded: true }
  h.members = [member('me', 'Admin One', 'not_linked'), member('u2', 'Binu', 'linked'), member('u3', 'Chitra', 'broken')]
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', async (url: string) => ({
    ok: true, status: 200,
    json: async () => (String(url).includes('invitations') ? { invitations: [] } : { members: h.members, account_timezone: 'Asia/Kolkata', telegram_bot_connected: h.bot }),
  }))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
async function mount() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => { root!.render(createElement(MembersTab)) })
  await flush()
  await flush()
  return el
}
async function openMenu(name: string) {
  const trigger = document.querySelector(`button[aria-label="Telegram alerts for ${name}"]`) as HTMLElement
  expect(trigger).not.toBeNull()
  await act(async () => { trigger.click() })
  await flush()
}
const item = (text: string) => [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.includes(text)) as HTMLElement | undefined

describe('Disconnect Telegram (admin)', () => {
  it('asks first, and does nothing when the admin says no', async () => {
    h.answer = false
    await mount()
    await openMenu('Binu')
    await act(async () => { item('Disconnect Telegram')?.click() })
    await flush()
    expect(h.confirms).toHaveLength(1)
    expect(h.calls.filter((c) => c.method === 'DELETE')).toEqual([])
  })

  it('goes ahead after a yes', async () => {
    await mount()
    await openMenu('Binu')
    await act(async () => { item('Disconnect Telegram')?.click() })
    await flush()
    expect(h.confirms).toHaveLength(1)
    expect(h.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(['/api/account/members/u2/telegram-link'])
  })
})

describe('a broken link', () => {
  it('has its own badge and offers both Disconnect and Reconnect', async () => {
    const el = await mount()
    expect(el.textContent).toContain('Telegram needs attention')
    await openMenu('Chitra')
    expect(item('Disconnect Telegram')).toBeDefined()
    expect(item('Remind to reconnect Telegram')).toBeDefined()
  })

  it('a failed reminder does not say "already reminded"', async () => {
    h.reminder = { ok: true, reminded: false, reason: 'failed' }
    await mount()
    await openMenu('Chitra')
    await act(async () => { item('Remind to reconnect Telegram')?.click() })
    await flush()
    expect(h.toasts.some((t) => /already reminded/i.test(t))).toBe(false)
    expect(h.toasts.some((t) => t.startsWith('error:'))).toBe(true)
  })

  it('an already-sent reminder today says so', async () => {
    h.reminder = { ok: true, reminded: false, reason: 'duplicate' }
    await mount()
    await openMenu('Chitra')
    await act(async () => { item('Remind to reconnect Telegram')?.click() })
    await flush()
    expect(h.toasts.some((t) => /already reminded/i.test(t))).toBe(true)
  })
})

describe('no Telegram bot for the business', () => {
  it('hides the per-row Telegram badges', async () => {
    h.bot = false
    h.members = [member('me', 'Admin One', 'not_linked'), member('u2', 'Binu', 'not_linked')]
    const el = await mount()
    expect(el.textContent).not.toContain('Telegram not connected')
    expect(el.textContent).toContain('no Telegram bot is connected yet')
  })
})
