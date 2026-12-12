// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/** Step 1c review A4: a link that broke (the member blocked the bot) is not "connected": the banner asks them to reconnect. */
const h = vi.hoisted(() => ({ body: {} as Record<string, unknown> }))
vi.mock('next/link', () => ({ default: ({ href, children, className }: { href: string; children: unknown; className?: string }) => createElement('a', { href, className }, children as never) }))
vi.mock('@/lib/api-fetch', () => ({ apiFetch: async () => ({ json: async () => h.body }) }))

import { TelegramLinkBanner } from './telegram-link-banner'

let root: Root | null = null
beforeEach(() => { window.localStorage.clear() })
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

async function mount() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const el = document.createElement('div')
  document.body.appendChild(el)
  root = createRoot(el)
  await act(async () => { root!.render(createElement(TelegramLinkBanner)) })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  return el
}

describe('TelegramLinkBanner', () => {
  it('is hidden for a healthy connection', async () => {
    h.body = { status: 'linked', bot_connected: true, last_error: null }
    expect((await mount()).textContent).toBe('')
  })
  it('shows for a member who has not connected', async () => {
    h.body = { status: 'not_linked', bot_connected: true, last_error: null }
    expect((await mount()).textContent).toContain('Get your lead alerts on Telegram')
  })
  it('shows for a connection that broke, asking to reconnect', async () => {
    h.body = { status: 'linked', bot_connected: true, last_error: 'You blocked the bot — open Telegram and press Start again.' }
    const text = (await mount()).textContent ?? ''
    expect(text).toMatch(/reconnect/i)
  })
  it('is hidden when the business has no bot', async () => {
    h.body = { status: 'not_linked', bot_connected: false, last_error: null }
    expect((await mount()).textContent).toBe('')
  })
})
