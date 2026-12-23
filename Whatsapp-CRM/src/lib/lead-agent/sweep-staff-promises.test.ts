import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Lead AI step 3, part C is run by the sweep: after the customer's words,
 * the team's words are read, inside the same time budget so a slow pass
 * never starves the lead loop.
 */
describe('sweep runs the team-promise scan', () => {
  it('calls scanStaffPromises after scanCustomerPromises, both inside the time budget', () => {
    const src = readFileSync(join(process.cwd(), 'src/lib/lead-agent/sweep.ts'), 'utf8')
    const customer = src.indexOf('scanCustomerPromises({')
    const staff = src.indexOf('scanStaffPromises({')
    expect(customer).toBeGreaterThan(0)
    expect(staff).toBeGreaterThan(customer)
    const between = src.slice(customer, staff)
    expect(between).toMatch(/RUN_BUDGET_MS/)
  })
})
