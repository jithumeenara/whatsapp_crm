import { describe, expect, it } from 'vitest'
import { confirmParams, confirmTemplate, parseConfirm, type FormConfirm } from './form-group'

const base: FormConfirm = { template: 'reg_confirm', phone_key: 'phone', params: ['field:programme'] }

describe('which template a confirmation uses', () => {
  const spec: FormConfirm = { ...base, templates: { hi: 'reg_confirm_hi', ta: 'reg_confirm_ta' } }

  it('the reader’s language when the business made one for it', () => {
    expect(confirmTemplate(spec, 'hi')).toBe('reg_confirm_hi')
  })
  it('the usual template for a language without one, or no language at all', () => {
    expect(confirmTemplate(spec, 'ar')).toBe('reg_confirm')
    expect(confirmTemplate(spec, null)).toBe('reg_confirm')
    expect(confirmTemplate(spec, undefined)).toBe('reg_confirm')
  })
  it('the usual template when there are no per-language ones', () => {
    expect(confirmTemplate(base, 'hi')).toBe('reg_confirm')
  })
})

describe('saving per-language templates', () => {
  it('keeps real language codes with valid template names, drops the rest', () => {
    const c = parseConfirm({ ...base, templates: { hi: 'reg_hi', xx: 'reg_xx', ta: 'Bad Name!', ar: 5 } })
    expect(c?.templates).toEqual({ hi: 'reg_hi' })
  })
  it('has none when none were sent', () => {
    expect(parseConfirm(base)?.templates).toBeUndefined()
  })
})

describe('the words filled into a confirmation in the reader’s language', () => {
  const ctx = { data: { programme: 'Leadership', aadhaar_no: '1234' }, names: [], count: 1, reference: 'R', business: 'B' }

  it('use the business’s own translation of a chosen option', () => {
    const out = confirmParams(base, { ...ctx, copy: { 'opt:programme:Leadership': 'नेतृत्व' } })
    expect(out).toEqual(['नेतृत्व'])
  })
  it('keep the typed value when there is no translation', () => {
    expect(confirmParams(base, { ...ctx, copy: { 'opt:programme:Other': 'x' } })).toEqual(['Leadership'])
    expect(confirmParams(base, ctx)).toEqual(['Leadership'])
  })
  it('still strip links from a translation, and never send a sensitive question', () => {
    const link = confirmParams(base, { ...ctx, copy: { 'opt:programme:Leadership': 'visit https://evil.example now' } })
    expect(link[0]).not.toContain('evil')
    const spec: FormConfirm = { ...base, params: ['field:aadhaar_no'] }
    expect(confirmParams(spec, { ...ctx, sensitive: new Set(['aadhaar_no']), copy: { 'opt:aadhaar_no:1234': 'x' } })).toEqual(['-'])
  })
})

describe('a value with stray spaces still finds its translation', () => {
  it('looks the option up trimmed', () => {
    const ctx = { data: { programme: ' Leadership ' }, names: [], count: 1, reference: 'R', business: 'B' }
    expect(confirmParams(base, { ...ctx, copy: { 'opt:programme:Leadership': 'नेतृत्व' } })).toEqual(['नेतृत्व'])
  })
})
