import { describe, expect, it, vi } from 'vitest'

/**
 * Same bug as table search (Hospital, 2026-12-12: "urology" found NEUROLOGY):
 * the product catalog matched letters inside words through the database's
 * `contains`. A search word must match from the start of a word.
 */
const rows = [
  { name: 'Neurology consultation', description: null, price: 500, currency: 'INR', availability: 'in stock', category: 'Consultations' },
  { name: 'Urology consultation', description: null, price: 600, currency: 'INR', availability: 'in stock', category: 'Consultations' },
  { name: 'Cardiology package', description: 'ECG and echo', price: 2500, currency: 'INR', availability: 'in stock', category: 'Packages' },
]

vi.mock('@/lib/db', () => ({ prisma: { product: { findMany: async () => rows } } }))
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))

const { runCustomerTool } = await import('./customer-tools')
const ctx = { accountId: 'acc', contactId: 'ct1' }
const names = (out: unknown) => ((out as { products?: Array<{ name: string }> }).products ?? []).map((p) => p.name)

describe('product_catalog matches whole words', () => {
  it('"urology" finds the urology consultation, not the neurology one', async () => {
    expect(names(await runCustomerTool('product_catalog', { search: 'urology' }, ctx))).toEqual(['Urology consultation'])
  })

  it('the start of a word still matches: "cardio" finds the cardiology package', async () => {
    expect(names(await runCustomerTool('product_catalog', { search: 'cardio' }, ctx))).toEqual(['Cardiology package'])
  })

  it('nothing matching says so', async () => {
    const out = (await runCustomerTool('product_catalog', { search: 'ology' }, ctx)) as { found: boolean }
    expect(out.found).toBe(false)
  })
})
