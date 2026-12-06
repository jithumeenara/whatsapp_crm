// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

/** Final review: a 409 on save must not replace what the person typed. Only "Load newer version" reloads. */
const h = vi.hoisted(() => ({
  gets: 0,
  confirms: [] as unknown[],
  confirmAnswer: true,
  putStatus: 409,
}))

vi.mock('sonner', () => ({ toast: { error: () => {}, success: () => {} } }))
vi.mock('@/hooks/use-confirm', () => ({ useConfirm: () => async (o: unknown) => { h.confirms.push(o); return h.confirmAnswer } }))
vi.mock('@/lib/api-fetch', async () => {
  class ApiError extends Error {
    status: number
    constructor(m: string, s: number) { super(m); this.status = s }
  }
  const json = (b: unknown) => ({ json: async () => b })
  return {
    ApiError,
    errorText: (e: unknown, f: string) => (e instanceof Error ? e.message || f : f),
    apiFetch: async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PUT') throw new ApiError('Someone else saved newer wording', h.putStatus)
      if (url.endsWith('/profile')) { h.gets += 1; return json({ profile: { instructions: h.gets > 1 ? 'newer text' : 'old text' }, version: h.gets, conflicts: [] }) }
      if (url.endsWith('/templates')) return json({ templates: [] })
      return json({ versions: [] })
    },
  }
})

import { TrainAgentSection } from './train-agent-section'

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

async function mount() {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(createElement(TrainAgentSection, { agentKey: 'lead', canEdit: true })) })
  await flush()
  return { el, root }
}
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined
async function type(ta: HTMLTextAreaElement, v: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, v)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

afterEach(() => { document.body.innerHTML = ''; h.gets = 0; h.confirms = []; h.confirmAnswer = true })

describe('TrainAgentSection: a refused save (409)', () => {
  it('keeps the draft, offers "Load newer version", and reloads only when asked (after confirming)', async () => {
    const { el } = await mount()
    const ta = el.querySelector('textarea') as HTMLTextAreaElement
    await type(ta, 'my unsaved edit')
    await act(async () => { button(el, 'Save changes')!.click() })
    await flush()
    expect(h.gets).toBe(1) // no reload by itself
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).toBe('my unsaved edit')
    expect(el.textContent).toContain('Someone else saved newer wording')
    const load = button(el, 'Load newer version')
    expect(load).toBeTruthy()
    await act(async () => { load!.click() })
    await flush()
    expect(h.confirms).toHaveLength(1) // there were unsaved edits
    expect(h.gets).toBe(2)
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).toBe('newer text')
    expect(button(el, 'Load newer version')).toBeUndefined()
  })

  it('declining the confirmation keeps the draft and does not reload', async () => {
    h.confirmAnswer = false
    const { el } = await mount()
    await type(el.querySelector('textarea') as HTMLTextAreaElement, 'my unsaved edit')
    await act(async () => { button(el, 'Save changes')!.click() })
    await flush()
    await act(async () => { button(el, 'Load newer version')!.click() })
    await flush()
    expect(h.gets).toBe(1)
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).toBe('my unsaved edit')
  })
})
