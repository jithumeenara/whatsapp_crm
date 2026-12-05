import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * "Wait for outcome": each outcome is read from data the app already stores,
 * scoped to the account and the contact, inside [start, deadline].
 */

const h = vi.hoisted(() => ({ calls: [] as Array<{ table: string; where: Record<string, unknown> }>, hits: new Set<string>() }))

function table(name: string) {
  return {
    findFirst: (args: { where: Record<string, unknown> }) => {
      h.calls.push({ table: name, where: args.where })
      return Promise.resolve(h.hits.has(name) ? { id: 'x' } : null)
    },
  }
}

vi.mock('@/lib/db', () => ({
  prisma: {
    message: table('message'),
    whatsAppPayment: table('payment'),
    lead: table('lead'),
    dataRecord: table('dataRecord'),
    followUp: table('followUp'),
  },
}))

import { findOutcome, waitOutcomePollMs, waitOutcomeProblem, readWaitOutcomeState } from './wait-outcome'
import { validateStepsForActivation } from './validate'

const since = new Date('2026-12-01T10:00:00Z')
const until = new Date('2026-12-02T10:00:00Z')
const base = { accountId: 'acct-1', contactId: 'contact-1', since, until }

beforeEach(() => {
  h.calls = []
  h.hits = new Set()
})

describe('findOutcome', () => {
  it('replied: an inbound message in any conversation of this contact and account, inside the window', async () => {
    h.hits.add('message')
    expect(await findOutcome({ ...base, outcomes: ['replied'] })).toBe('replied')
    const w = h.calls[0].where as { sender_type: string; created_at: unknown; conversation: unknown; deleted_at: unknown }
    expect(w.sender_type).toBe('customer')
    expect(w.deleted_at).toBeNull()
    expect(w.created_at).toEqual({ gte: since, lte: until })
    expect(w.conversation).toEqual({ account_id: 'acct-1', contact_id: 'contact-1' })
  })

  it('paid: only a completed payment of this account and contact, inside the window', async () => {
    h.hits.add('payment')
    expect(await findOutcome({ ...base, outcomes: ['paid'] })).toBe('paid')
    expect(h.calls[0].where).toEqual({ account_id: 'acct-1', contact_id: 'contact-1', status: 'completed', updated_at: { gte: since, lte: until } })
  })

  it('registered: a lead won in the window, else a Data Store record linked to the contact', async () => {
    h.hits.add('lead')
    expect(await findOutcome({ ...base, outcomes: ['registered'] })).toBe('registered')
    expect(h.calls.map((c) => c.table)).toEqual(['lead'])
    expect(h.calls[0].where).toEqual({ account_id: 'acct-1', contact_id: 'contact-1', converted_at: { gte: since, lte: until } })

    h.calls = []
    h.hits = new Set(['dataRecord'])
    expect(await findOutcome({ ...base, outcomes: ['registered'] })).toBe('registered')
    expect(h.calls.map((c) => c.table)).toEqual(['lead', 'dataRecord'])
    expect(h.calls[1].where).toEqual({ account_id: 'acct-1', contact_id: 'contact-1', created_at: { gte: since, lte: until } })
  })

  it('booked: a follow-up the assistant wrote for a booking, created in the window', async () => {
    h.hits.add('followUp')
    expect(await findOutcome({ ...base, outcomes: ['booked'] })).toBe('booked')
    expect(h.calls[0].where).toEqual({
      account_id: 'acct-1', contact_id: 'contact-1', created_at: { gte: since, lte: until }, note: { contains: 'Booked by the assistant' },
    })
  })

  it('the booking mark is the one calendar.ts writes', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/google/calendar.ts'), 'utf8')
    expect(src).toContain("'Booked by the assistant'")
  })

  it('returns null when nothing happened, and checks only the chosen outcomes', async () => {
    expect(await findOutcome({ ...base, outcomes: ['paid'] })).toBeNull()
    expect(h.calls.map((c) => c.table)).toEqual(['payment'])
  })

  it('any one of several counts', async () => {
    h.hits.add('payment')
    expect(await findOutcome({ ...base, outcomes: ['replied', 'paid'] })).toBe('paid')
  })
})

describe('validation', () => {
  const ok = { outcomes: ['replied'], amount: 2, unit: 'days' }
  it('accepts 1 hour to 30 days and known outcomes', () => {
    expect(waitOutcomeProblem(ok)).toBeNull()
    expect(waitOutcomeProblem({ outcomes: ['paid', 'booked'], amount: 1, unit: 'hours' })).toBeNull()
    expect(waitOutcomeProblem({ outcomes: ['registered'], amount: 30, unit: 'days' })).toBeNull()
    expect(waitOutcomeProblem({ outcomes: ['registered'], amount: 720, unit: 'hours' })).toBeNull()
  })
  it('refuses none, unknown, too short, too long, bad unit', () => {
    expect(waitOutcomeProblem({ ...ok, outcomes: [] })).toMatch(/at least one/)
    expect(waitOutcomeProblem({ ...ok, outcomes: undefined })).toMatch(/at least one/)
    expect(waitOutcomeProblem({ ...ok, outcomes: ['read'] })).toMatch(/not known/)
    expect(waitOutcomeProblem({ ...ok, amount: 0.5, unit: 'hours' })).toMatch(/at least 1 hour/)
    expect(waitOutcomeProblem({ ...ok, amount: 31, unit: 'days' })).toMatch(/at most 30 days/)
    expect(waitOutcomeProblem({ ...ok, amount: 721, unit: 'hours' })).toMatch(/at most 30 days/)
    expect(waitOutcomeProblem({ ...ok, unit: 'minutes' })).toMatch(/hours or days/)
    expect(waitOutcomeProblem({ ...ok, amount: 'x' })).toMatch(/hours or days/)
  })
  it('validateStepsForActivation reports it and walks both branches', () => {
    const issues = validateStepsForActivation([
      {
        step_type: 'wait_outcome',
        step_config: { ...ok, outcomes: [] },
        branches: {
          yes: [{ step_type: 'add_tag', step_config: {} }],
          no: [{ step_type: 'send_message', step_config: { text: '' } }],
        },
      },
    ])
    const paths = issues.map((i) => i.path)
    expect(paths).toContain('steps[0].outcomes')
    expect(paths).toContain('steps[0].yes.steps[0].tag_id')
    expect(paths).toContain('steps[0].no.steps[0].text')
  })
})

describe('polling and state', () => {
  it('polls every 2 to 15 minutes', () => {
    expect(waitOutcomePollMs(3_600_000)).toBe(180_000)
    expect(waitOutcomePollMs(60_000)).toBe(120_000)
    expect(waitOutcomePollMs(30 * 86_400_000)).toBe(900_000)
  })
  it('reads a saved state and refuses a broken one', () => {
    const st = { step_id: 's', started_at: since.toISOString(), deadline: until.toISOString(), outcomes: ['paid', 'bogus'] }
    expect(readWaitOutcomeState({ wait_outcome: st })?.outcomes).toEqual(['paid'])
    expect(readWaitOutcomeState({ wait_outcome: { ...st, deadline: 'x' } })).toBeNull()
    expect(readWaitOutcomeState({})).toBeNull()
    expect(readWaitOutcomeState(null)).toBeNull()
  })
})
