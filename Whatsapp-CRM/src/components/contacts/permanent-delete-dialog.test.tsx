// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * Owner, 2026-12-20: archived contacts could not be deleted. The server
 * deletes for good only with ?permanent=1, and no screen sent it.
 */

const h = vi.hoisted(() => ({ calls: [] as string[], failId: '', archived: true }))

vi.mock('@/lib/api-fetch', () => {
  const json = (b: unknown) => ({ json: async () => b })
  return {
    errorText: (e: unknown, f: string) => (e instanceof Error && e.message ? e.message : f),
    apiFetch: async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/delete-impact')) return json({ conversations: 2, messages: 40, leads: 1, won_leads: 1, notes: 0, follow_ups: 0, tasks: 0, deals: 2, won_deals: 1, people: 3, archived: h.archived })
      h.calls.push(`${init?.method} ${url}`)
      if (h.failId && url.includes(h.failId)) throw new Error('Only the account owner can delete a contact and its history for good.')
      return json({ ok: true })
    },
  }
})

import { PermanentDeleteDialog, deleteContactsForGood } from './permanent-delete-dialog'

async function open(ids: string[]) {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  document.body.innerHTML = ''
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  const finished = vi.fn()
  await act(async () => {
    root.render(createElement(PermanentDeleteDialog, { ids, label: 'Ravi', onCancel: () => {}, onFinished: finished }))
  })
  await flush()
  return { root, finished, page: document.body }
}

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })

describe('deleting archived contacts for good', () => {
  it('asks the server to delete each one for good (?permanent=1), one after another', async () => {
    h.calls = []
    h.failId = ''
    const r = await deleteContactsForGood(['a', 'b'])
    expect(h.calls).toEqual(['DELETE /api/contacts/a?permanent=1', 'DELETE /api/contacts/b?permanent=1'])
    expect(r).toEqual({ deleted: ['a', 'b'], failed: [] })
  })

  it('a failure is reported with its reason and does not stop the others', async () => {
    h.calls = []
    h.failId = 'b'
    const r = await deleteContactsForGood(['a', 'b', 'c'])
    expect(r.deleted).toEqual(['a', 'c'])
    expect(r.failed).toEqual([{ id: 'b', reason: 'Only the account owner can delete a contact and its history for good.' }])
  })

  it('the dialog deletes nothing until DELETE is typed, and shows what goes with the contact', async () => {
    h.calls = []
    h.failId = ''
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const el = document.createElement('div')
    document.body.appendChild(el)
    const root = createRoot(el)
    const finished = vi.fn()
    await act(async () => {
      root.render(createElement(PermanentDeleteDialog, { ids: ['x1'], label: 'Ravi', onCancel: () => {}, onFinished: finished }))
    })
    await flush()

    const page = document.body
    expect(page.textContent).toContain('40 messages')
    expect(page.textContent).toContain('1 won lead')
    const button = [...page.querySelectorAll('button')].find((b) => b.textContent?.includes('Delete for good')) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    await act(async () => { button.click() })
    expect(h.calls).toEqual([])

    const input = page.querySelector('#permanent-delete-confirm') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(input, 'delete')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(button.disabled).toBe(false)
    await act(async () => { button.click() })
    await flush()

    expect(h.calls).toEqual(['DELETE /api/contacts/x1?permanent=1'])
    expect(finished).toHaveBeenCalledWith({ deleted: ['x1'], failed: [] })
    await act(async () => root.unmount())
  }, 120_000)

  it('refuses a contact that messaged back and is active again', async () => {
    h.calls = []
    h.archived = false
    const { root, page } = await open(['x2'])
    expect(page.textContent).toContain('active again')
    const input = page.querySelector('#permanent-delete-confirm') as HTMLInputElement | null
    expect(input).toBeNull()
    const button = [...page.querySelectorAll('button')].find((b) => b.textContent?.includes('Delete for good')) as HTMLButtonElement | undefined
    expect(!button || button.disabled).toBe(true)
    expect(h.calls).toEqual([])
    h.archived = true
    await act(async () => root.unmount())
  }, 120_000)

  it('warns about won deals and the people on the number, and says what is kept', async () => {
    h.archived = true
    const { root, page } = await open(['x3'])
    const text = page.textContent ?? ''
    expect(text).toContain('1 won deal')
    expect(text).toContain('3 people on this number')
    expect(text).toMatch(/kept/i)
    expect(text).toMatch(/registrations/i)
    expect(text).toMatch(/payments/i)
    await act(async () => root.unmount())
  }, 120_000)

  it('a failed delete is also written to the console', async () => {
    h.failId = 'z'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await deleteContactsForGood(['z'])
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
    h.failId = ''
  })
})
