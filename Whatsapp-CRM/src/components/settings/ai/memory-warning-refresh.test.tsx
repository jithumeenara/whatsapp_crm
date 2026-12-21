// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * Owner, 2026-12-20: after choosing Observe for Conversation memory, the
 * Lead temperature and Next step cards kept saying "Switch on
 * Conversation memory first (Observe is enough)" until the page was
 * reloaded. They read whether memory is on only when they first load.
 */

const h = vi.hoisted(() => ({ memory: 'off' as 'off' | 'observe' | 'act' }))

vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/lib/api-fetch', () => {
  const json = (b: unknown) => ({ json: async () => b })
  return {
    errorText: (_e: unknown, f: string) => f,
    apiFetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (url.endsWith('/memory')) {
        if (init?.method === 'PUT') h.memory = JSON.parse(init.body ?? '{}').mode
        return json({ mode: h.memory, ready: true })
      }
      // temperature and next-step answer the same way.
      return json({ mode: 'off', memoryOn: h.memory !== 'off', ready: true })
    },
  }
})

import { MemorySetting } from './memory-setting'
import { TemperatureSetting } from './temperature-setting'
import { NextStepSetting } from './next-step-setting'

const WARN = 'Switch on Conversation memory first (Observe is enough).'
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })
const warnings = (el: HTMLElement) => el.textContent!.split(WARN).length - 1

describe('memory switched on in the card above', () => {
  it('clears the "switch on memory first" warning on Lead temperature and Next step without a reload', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const el = document.createElement('div')
    document.body.appendChild(el)
    const root = createRoot(el)
    await act(async () => {
      root.render(createElement('div', null, createElement(MemorySetting), createElement(TemperatureSetting), createElement(NextStepSetting)))
    })
    await flush()
    expect(warnings(el)).toBe(2)

    // Choose Observe in the memory card (its second option).
    const radios = el.querySelectorAll('[role="radio"]')
    expect(radios.length).toBeGreaterThanOrEqual(3)
    await act(async () => { (radios[1] as HTMLElement).click() })
    await flush()

    expect(h.memory).toBe('observe')
    expect(warnings(el)).toBe(0)
    await act(async () => root.unmount())
  }, 120_000)
})
