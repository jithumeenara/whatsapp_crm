import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  failFor: new Set<string>(),
  throwFor: new Set<string>(),
  errorText: 'Template not approved',
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    account: { findUnique: () => Promise.resolve({ owner_user_id: 'o' }) },
    profile: { findUnique: () => Promise.resolve({ phone: '+919400000000' }) },
  },
}))
vi.mock('@/lib/whatsapp/staff-alert', () => ({
  sendStaffAlert: (a: Record<string, unknown>) => {
    h.calls.push(a)
    const template = a.template as string
    if (h.throwFor.has(template)) return Promise.reject(new Error('boom'))
    if (h.failFor.has(template)) return Promise.resolve({ sent: 0, failed: [{ to: (a.numbers as string[])[0], error: h.errorText }] })
    return Promise.resolve({ sent: 1, failed: [] })
  },
}))

import { sendFormConfirmations } from './form-confirm'

let n = 0
function args(extra: Record<string, unknown> = {}) {
  n += 1
  return {
    accountId: 'acc',
    tableId: `t${n}`,
    business: 'B',
    reference: 'R',
    rows: [{ data: { phone: `98470${String(10000 + n)}`, programme: 'Leadership' } }],
    nameKey: null,
    contactPhone: null,
    submitter: { template: 'reg_confirm', templates: { hi: 'reg_confirm_hi' }, phone_key: 'phone', params: ['field:programme'] },
    person: null,
    sender: `ip${n}`,
    sensitive: new Set<string>(),
    lang: 'hi',
    mainLang: 'en',
    ...extra,
  } as Parameters<typeof sendFormConfirmations>[0]
}

beforeEach(() => {
  h.calls = []
  h.failFor = new Set()
  h.throwFor = new Set()
  h.errorText = 'Template not approved'
})

describe('the confirmation in the reader’s language', () => {
  it('goes out in that language’s template, asking for that language', async () => {
    await sendFormConfirmations(args())
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toMatchObject({ template: 'reg_confirm_hi', language: 'hi' })
  })

  it('falls back once to the usual template when the language’s one is not approved', async () => {
    h.failFor.add('reg_confirm_hi')
    await sendFormConfirmations(args())
    expect(h.calls.map((c) => c.template)).toEqual(['reg_confirm_hi', 'reg_confirm'])
    expect(h.calls[1]).toMatchObject({ language: 'en', templateParams: ['Leadership'] })
  })

  it('falls back when sending the language’s template throws', async () => {
    h.throwFor.add('reg_confirm_hi')
    await sendFormConfirmations(args())
    expect(h.calls.map((c) => c.template)).toEqual(['reg_confirm_hi', 'reg_confirm'])
  })

  it('does not send twice when the language’s template worked', async () => {
    await sendFormConfirmations(args())
    expect(h.calls).toHaveLength(1)
  })

  it('does not retry when the usual template is the one that failed', async () => {
    h.failFor.add('reg_confirm')
    await sendFormConfirmations(args({ lang: 'en' }))
    expect(h.calls).toHaveLength(1)
  })

  it('never sends a second message when Meta may already have the first (timeout, odd reply)', async () => {
    h.failFor.add('reg_confirm_hi')
    for (const err of ['The operation was aborted due to timeout', "Cannot read properties of undefined (reading 'id')"]) {
      h.calls = []
      h.errorText = err
      await sendFormConfirmations(args())
      expect(h.calls.map((c) => c.template)).toEqual(['reg_confirm_hi'])
    }
  })

  it('still falls back when Meta refused the language template outright', async () => {
    h.failFor.add('reg_confirm_hi')
    h.errorText = 'Template name does not exist in the translation (code 132001)'
    await sendFormConfirmations(args())
    expect(h.calls.map((c) => c.template)).toEqual(['reg_confirm_hi', 'reg_confirm'])
  })
})
