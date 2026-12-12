// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Step 1c review, the "My alerts" card:
 *  - the countdown is not inside the live region (a screen reader would announce every second),
 *    and it restarts from the new time when the link is renewed;
 *  - quiet hours say plainly that they do nothing when no working hours are set;
 *  - "Since <date>" is the business's day, not the browser's;
 *  - "Open Telegram" is the shared Button component.
 */
const h = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  tz: 'Asia/Kolkata',
}))

vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {}, info: () => {} } }))
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => async () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ account: { id: 'a', name: 'Acme', default_currency: 'INR', timezone: h.tz } }) }))
vi.mock('@/lib/visible-interval', () => ({ everyWhileVisible: () => () => {} }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST' && url === '/api/me/telegram-link') {
      h.state = { ...h.state, status: 'waiting', expires_at: '2099-01-01T00:15:00.000Z' }
      return { json: async () => ({ link: 'https://t.me/acme_bot?start=mbX', qr: null, expires_at: '2099-01-01T00:15:00.000Z' }) }
    }
    return { json: async () => h.state }
  },
}))

import { Countdown, MyAlertsCard } from './my-alerts-card'

const base = {
  status: 'not_linked', name: null, linked_at: null, last_error: null, expires_at: null, bot_connected: true,
  kinds: { lead_assigned: true, customer_wants_person: true, lead_ai_decision: true, callback_booked: true, callback_cancelled: true, callback_moved: true, reminder: true, system: true },
  quiet_outside_hours: false, has_working_hours: true,
}

let root: Root | null = null
beforeEach(() => {
  h.state = { ...base }
  h.tz = 'Asia/Kolkata'
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
async function mount(node: any) {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => { root!.render(node) })
  await flush()
  return el
}

describe('quiet hours', () => {
  it('say they have no effect when no working hours are set', async () => {
    h.state = { ...base, has_working_hours: false }
    const el = await mount(createElement(MyAlertsCard))
    expect(el.textContent).toContain('No working hours set — quiet hours have no effect')
  })
  it('say nothing of the kind when working hours are set', async () => {
    const el = await mount(createElement(MyAlertsCard))
    expect(el.textContent).not.toContain('quiet hours have no effect')
  })
})

describe('"Since <date>"', () => {
  const linked = { ...base, status: 'linked', name: 'Anu (@anu_k)', linked_at: '2026-12-06T20:00:00.000Z' }
  it('is the day in the business zone (Kolkata is already on the 7th)', async () => {
    h.state = linked
    h.tz = 'Asia/Kolkata'
    const el = await mount(createElement(MyAlertsCard))
    expect(el.textContent).toContain('Since 7 Dec 2026')
  })
  it('and still the 6th in Los Angeles, whatever zone the browser is in', async () => {
    h.state = linked
    h.tz = 'America/Los_Angeles'
    const el = await mount(createElement(MyAlertsCard))
    expect(el.textContent).toContain('Since 6 Dec 2026')
  })
})

describe('connecting', () => {
  it('keeps the countdown out of the live region, and "Open Telegram" is the shared Button', async () => {
    const el = await mount(createElement(MyAlertsCard))
    const connect = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Connect Telegram')) as HTMLButtonElement
    await act(async () => { connect.click() })
    await flush()
    const live = el.querySelector('[aria-live="polite"]')
    expect(live).not.toBeNull()
    expect(live!.textContent).toContain('Waiting for you to press Start')
    expect(live!.textContent).not.toMatch(/\d:\d\d/)
    expect(el.textContent).toMatch(/\d+:\d\d left/)
    const open = [...el.querySelectorAll('a')].find((a) => a.textContent?.includes('Open Telegram'))
    expect(open?.getAttribute('data-slot')).toBe('button')
  })
})

describe('Countdown', () => {
  it('restarts from the new time as soon as the link is renewed', async () => {
    const soon = new Date(Date.now() + 10 * 60_000).toISOString()
    const later = new Date(Date.now() + 2 * 60_000).toISOString()
    const el = await mount(createElement(Countdown, { expiresAt: soon, onExpired: () => {} }))
    expect(el.textContent).toMatch(/^(9|10):\d\d left$/)
    await act(async () => { root!.render(createElement(Countdown, { expiresAt: later, onExpired: () => {} })) })
    expect(el.textContent).toMatch(/^[12]:\d\d left$/)
  })
})
