// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Step 1c review, the bell:
 *  A1  after "read" the shared 5-second cache still held the old list, so the
 *      next page change or poll brought the unread dot back;
 *  A6a a double click sent two requests; a stale click took one off the count twice;
 *  A6b the once-a-minute poll replaced the list with page 1, throwing away
 *      older pages the person had loaded;
 *  and the badge counted a lead twice (the stored "lead given to you" alert
 *  AND the live "new leads for you" count).
 */
const h = vi.hoisted(() => ({
  pathname: '/dashboard',
  clock: 1_000_000,
  alerts: [] as any[],
  page2: [] as any[],
  live: { items: [] as any[], total: 0 },
  posts: [] as string[],
  postGate: null as null | Promise<void>,
}))

// The shared loader reads the clock it was given when it was made: give it ours, so each test starts with an empty cache.
vi.mock('@/lib/notifications/bell-client', async (orig) => {
  const actual = await orig<typeof import('@/lib/notifications/bell-client')>()
  return { ...actual, makeSharedLoader: <T,>(f: () => Promise<T>) => actual.makeSharedLoader(f, () => h.clock) }
})
vi.mock('next/navigation', () => ({ usePathname: () => h.pathname }))
vi.mock('next/link', () => ({
  default: ({ href, children, onClick, className }: any) => createElement('a', { href, onClick: (e: any) => { e.preventDefault(); onClick?.(e) }, className }, children),
}))
vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/hooks/use-now', () => ({ useNow: () => undefined }))
vi.mock('@/lib/visible-interval', () => ({ everyWhileVisible: () => () => {} }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async (url: string, init?: { method?: string }) => {
    const json = (b: unknown) => ({ json: async () => b })
    if (init?.method === 'POST') {
      h.posts.push(url)
      if (h.postGate) await h.postGate
      const id = url.split('/').slice(-2)[0]
      if (url.endsWith('/read-all')) h.alerts.forEach((a) => (a.unread = false))
      else for (const a of [...h.alerts, ...h.page2]) if (a.id === id) a.unread = false
      return json({ ok: true })
    }
    if (url.startsWith('/api/notifications/bell')) return json(h.live)
    if (url.includes('before=')) return json({ items: h.page2.map((a) => ({ ...a })), next: null, unread: [...h.alerts, ...h.page2].filter((a) => a.unread).length })
    const unread = [...h.alerts, ...h.page2].filter((a) => a.unread).length
    return json({ items: h.alerts.map((a) => ({ ...a })), next: h.page2.length ? 'cursor-1' : null, unread })
  },
}))

import { NotificationBell } from './notification-bell'

const alert = (id: string, over: Record<string, any> = {}) => ({
  id, kind: 'lead_assigned', title: `Alert ${id}`, body: '', link: null, urgent: false, unread: true,
  created_at: '2026-12-07T05:00:00.000Z', telegram_status: 'sent', date_label: '7 Dec', ...over,
})

let root: Root | null = null
let realNow: () => number

beforeEach(() => {
  realNow = Date.now
  // A new "time" per test, frozen inside it: the shared loader keeps a result for 5 seconds.
  h.clock += 60_000
  vi.spyOn(Date, 'now').mockImplementation(() => h.clock)
  h.pathname = '/dashboard'
  h.alerts = [alert('a1'), alert('a2')]
  h.page2 = []
  h.live = { items: [], total: 0 }
  h.posts = []
  h.postGate = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  Date.now = realNow
})

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

async function mount() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => { root!.render(createElement(NotificationBell)) })
  await flush()
  return el
}
async function rerender() {
  await act(async () => { root!.render(createElement(NotificationBell, { className: 'again' })) })
  await flush()
}
const trigger = () => document.querySelector('button[aria-label^="Notifications"]') as HTMLButtonElement
const label = () => trigger().getAttribute('aria-label')
async function openBell() {
  await act(async () => { trigger().click() })
  await flush()
}
const rowButton = (title: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(title)) as HTMLButtonElement | undefined
const click = (b: HTMLElement | undefined) => act(async () => { b?.click() })

describe('after reading an alert', () => {
  it('A1: the next page change does not bring the unread dot back from the stale cache', async () => {
    await mount()
    await openBell()
    expect(label()).toBe('Notifications: 2 waiting')
    await click(rowButton('Alert a1'))
    await flush()
    expect(label()).toBe('Notifications: 1 waiting')
    h.pathname = '/leads'
    await rerender()
    expect(label()).toBe('Notifications: 1 waiting')
  })

  it('A6a: pressing the same alert twice sends one request and takes one off the count', async () => {
    await mount()
    await openBell()
    let release!: () => void
    h.postGate = new Promise<void>((r) => { release = r })
    const b = rowButton('Alert a1')
    await act(async () => { b?.click(); b?.click() })
    release()
    await flush()
    expect(h.posts.filter((u) => u.endsWith('/a1/read'))).toHaveLength(1)
    expect(label()).toBe('Notifications: 1 waiting')
  })
})

describe('the minute poll', () => {
  it('A6b: keeps the older pages the person loaded', async () => {
    h.page2 = [alert('a3', { created_at: '2026-12-06T05:00:00.000Z' })]
    await mount()
    await openBell()
    expect(document.body.textContent).not.toContain('Alert a3')
    const more = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Load more'))
    await click(more)
    await flush()
    expect(document.body.textContent).toContain('Alert a3')
    h.pathname = '/leads'
    await rerender()
    expect(document.body.textContent).toContain('Alert a3')
    expect(document.body.textContent).toContain('Alert a1')
  })
})

describe('the badge', () => {
  it('counts stored alerts, overdue and today follow-ups and missed calls — not the new-leads count the stored alert already covers', async () => {
    h.live = {
      items: [
        { key: 'overdue', label: 'Overdue follow-ups', count: 1, href: '/follow-ups' },
        { key: 'today', label: 'Follow-ups due today', count: 0, href: '/follow-ups' },
        { key: 'new', label: 'New leads for you', count: 4, href: '/leads' },
        { key: 'missed', label: 'Missed calls', count: 1, href: '/calls' },
      ],
      total: 6,
    }
    await mount()
    // 2 unread alerts + 1 overdue + 1 missed call; the 4 new leads are still listed but not added.
    expect(label()).toBe('Notifications: 4 waiting')
    await openBell()
    expect(document.body.textContent).toContain('New leads for you')
  })
})
