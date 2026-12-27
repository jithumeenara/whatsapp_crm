// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * Review of aca0f452 (2026-12-27): when the setting could not be loaded the
 * card was never shown, so the admin could not find it again without a
 * reload. It now says so and offers "Try again".
 */

const h = vi.hoisted(() => ({ fail: true, calls: 0 }))
vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/lib/api-fetch', () => ({
  errorText: (_e: unknown, f: string) => f,
  apiFetch: async () => {
    h.calls++
    if (h.fail) throw new Error('500')
    return { json: async () => ({ mode: 'off', ready: true }) }
  },
}))

import { ClaimCheckSetting } from './claim-check-setting'
import { UnderstandSetting } from './understand-setting'

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })

beforeEach(() => {
  h.fail = true
  h.calls = 0
})

describe('a setting that could not be loaded', () => {
  for (const [name, C] of [['Check what the reply says', ClaimCheckSetting], ['Read the message first', UnderstandSetting]] as const) {
    it(`${name}: shows the card with Try again, which loads it`, async () => {
      const el = document.createElement('div')
      document.body.appendChild(el)
      const root = createRoot(el)
      await act(async () => root.render(createElement(C)))
      await flush()
      expect(el.textContent).toContain(name)
      const retry = [...el.querySelectorAll('button')].find((b) => /try again/i.test(b.textContent ?? ''))
      expect(retry).toBeTruthy()
      h.fail = false
      await act(async () => retry!.click())
      await flush()
      expect(el.querySelectorAll('[role="radio"]').length).toBeGreaterThanOrEqual(3)
      await act(async () => root.unmount())
      el.remove()
    })
  }
})
