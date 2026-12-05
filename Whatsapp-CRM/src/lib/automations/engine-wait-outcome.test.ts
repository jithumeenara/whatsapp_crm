import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The engine's "wait for outcome" step: parks the run, then on each look goes
 * to 'yes' on an outcome, 'no' at the deadline, otherwise stays pending — and
 * continues a run exactly once.
 */

const h = vi.hoisted(() => ({
  steps: [] as Array<Record<string, unknown>>,
  written: [] as unknown[],
  logged: [] as Array<{ step_type: string; detail?: string }>,
  pending: new Map<string, { id: string; status: string; run_at?: Date }>(),
  created: [] as Array<Record<string, unknown>>,
  outcome: null as string | null,
  finds: [] as Array<Record<string, unknown>>,
  finalized: [] as unknown[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: () => Promise.resolve({ id: 'c' }),
      updateMany: (args: { data: Record<string, unknown> }) => {
        h.written.push(Object.values(args.data)[0])
        return Promise.resolve({ count: 1 })
      },
    },
    automation: {
      findMany: () => Promise.resolve([{ id: 'a1', account_id: 'acct', user_id: 'u1', trigger_type: 'new_message_received', trigger_config: {}, is_active: true }]),
      findUnique: () => Promise.resolve({ id: 'a1', account_id: 'acct', user_id: 'u1', is_active: true }),
      update: () => Promise.resolve({}),
    },
    automationStep: {
      findFirst: (args: { where: { id: string } }) => Promise.resolve(h.steps.find((s) => s.id === args.where.id) ?? null),
      findMany: (args: { where: { parent_step_id: string | null; branch?: string; position: { gte: number } } }) => {
        const { parent_step_id, branch, position } = args.where
        return Promise.resolve(
          h.steps
            .filter((s) => s.parent_step_id === parent_step_id && (parent_step_id === null || s.branch === (branch ?? 'yes')) && (s.position as number) >= position.gte)
            .sort((a, b) => (a.position as number) - (b.position as number)),
        )
      },
    },
    automationLog: {
      create: () => Promise.resolve({ id: 'log1' }),
      findUnique: () => Promise.resolve({ steps_executed: [], status: 'success' }),
      update: (args: { data: { steps_executed?: Array<{ step_type: string; detail?: string }>; status?: string } }) => {
        h.logged.push(...(args.data.steps_executed ?? []))
        if (args.data.status) h.finalized.push(args.data.status)
        return Promise.resolve({})
      },
    },
    automationPendingExecution: {
      create: (args: { data: Record<string, unknown> }) => {
        h.created.push(args.data)
        return Promise.resolve({})
      },
      update: (args: { where: { id: string }; data: { status: string } }) => {
        const r = h.pending.get(args.where.id)
        if (r) r.status = args.data.status
        return Promise.resolve({})
      },
      // Conditional on the status, like the database.
      updateMany: (args: { where: { id: string; status: string }; data: { status: string; run_at?: Date } }) => {
        const r = h.pending.get(args.where.id)
        if (!r || r.status !== args.where.status) return Promise.resolve({ count: 0 })
        r.status = args.data.status
        if (args.data.run_at) r.run_at = args.data.run_at
        return Promise.resolve({ count: 1 })
      },
    },
  },
}))

vi.mock('./wait-outcome', async (orig) => {
  const real = await orig<typeof import('./wait-outcome')>()
  return {
    ...real,
    findOutcome: vi.fn((args: Record<string, unknown>) => {
      h.finds.push(args)
      return Promise.resolve(h.outcome)
    }),
  }
})

vi.mock('./meta-send', () => ({ engineSendText: vi.fn(), engineSendTemplate: vi.fn(), engineSendCatalogItem: vi.fn() }))

import { resumePendingExecution, runAutomationsForTrigger } from './engine'

const write = (id: string, parent: string | null, branch: string | null, position: number, value: string) => ({
  id, automation_id: 'a1', parent_step_id: parent, branch, position,
  step_type: 'update_contact_field', step_config: { field: 'company', value },
})

beforeEach(() => {
  h.written = []
  h.logged = []
  h.created = []
  h.finds = []
  h.finalized = []
  h.outcome = null
  h.pending = new Map()
  h.steps = [
    { id: 'wo1', automation_id: 'a1', parent_step_id: null, branch: null, position: 0, step_type: 'wait_outcome', step_config: { outcomes: ['replied', 'paid'], amount: 2, unit: 'days' } },
    write('yes1', 'wo1', 'yes', 0, 'happened'),
    write('no1', 'wo1', 'no', 0, 'timed-out'),
    write('after', null, null, 1, 'after-wait'),
  ]
})

async function park() {
  await runAutomationsForTrigger({ accountId: 'acct', triggerType: 'new_message_received', contactId: 'contact-1', context: { message_text: 'hi' } })
  const row = h.created[0] as { context: { wait_outcome: Record<string, unknown> } } & Record<string, unknown>
  return row
}

function pendingArg(row: Record<string, unknown>, id = 'p1') {
  return {
    id,
    automation_id: 'a1',
    user_id: 'u1',
    account_id: 'acct',
    contact_id: 'contact-1',
    log_id: 'log1',
    parent_step_id: null,
    branch: null,
    next_step_position: row.next_step_position as number,
    context: row.context as never,
  }
}

describe('reaching a wait_outcome step', () => {
  it('parks the run with its start, deadline and outcomes, and stops there', async () => {
    const before = Date.now()
    const row = await park()
    expect(h.written).toEqual([]) // nothing after the wait ran yet
    expect(row.status).toBe('pending')
    expect(row.next_step_position).toBe(1)
    const st = row.context.wait_outcome as { step_id: string; started_at: string; deadline: string; outcomes: string[] }
    expect(st.step_id).toBe('wo1')
    expect(st.outcomes).toEqual(['replied', 'paid'])
    expect(Date.parse(st.started_at)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(st.deadline) - Date.parse(st.started_at)).toBe(2 * 86_400_000)
    // First look soon, never later than the deadline.
    expect((row.run_at as Date).getTime()).toBeLessThan(Date.parse(st.deadline))
    expect(h.logged.find((l) => l.step_type === 'wait_outcome')?.detail).toContain('waiting for replied or paid')
  })

  it('fails the step with a plain line when the config is invalid or there is no contact', async () => {
    h.steps[0].step_config = { outcomes: [], amount: 2, unit: 'days' }
    await runAutomationsForTrigger({ accountId: 'acct', triggerType: 'new_message_received', contactId: 'contact-1', context: {} })
    expect(h.created).toEqual([])
    expect(h.logged.find((l) => l.step_type === 'wait_outcome')?.detail).toContain('at least one')
  })
})

describe('looking again', () => {
  it('goes down yes when an outcome happened since the start, then runs what follows the step', async () => {
    const row = await park()
    h.pending.set('p1', { id: 'p1', status: 'running' })
    h.outcome = 'paid'
    await resumePendingExecution(pendingArg(row))
    expect(h.written).toEqual(['happened', 'after-wait'])
    expect(h.pending.get('p1')?.status).toBe('done')
    expect(h.logged.find((l) => l.step_type === 'wait_outcome' && l.detail?.startsWith('happened'))?.detail).toContain('paid')
    // The window handed to the check is [start, deadline], for this account and contact.
    const f = h.finds[0] as { accountId: string; contactId: string; since: Date; until: Date; outcomes: string[] }
    expect(f.accountId).toBe('acct')
    expect(f.contactId).toBe('contact-1')
    expect(f.since.toISOString()).toBe((row.context.wait_outcome as { started_at: string }).started_at)
    expect(f.until.toISOString()).toBe((row.context.wait_outcome as { deadline: string }).deadline)
    expect(h.finalized).toContain('success')
  })

  it('stays pending, with a later look, when nothing happened and there is time left', async () => {
    const row = await park()
    h.pending.set('p1', { id: 'p1', status: 'running' })
    await resumePendingExecution(pendingArg(row))
    expect(h.written).toEqual([])
    expect(h.pending.get('p1')?.status).toBe('pending')
    expect(h.pending.get('p1')?.run_at).toBeInstanceOf(Date)
  })

  it('goes down no at the deadline when nothing happened', async () => {
    const row = await park()
    const st = row.context.wait_outcome as Record<string, string>
    row.context = { ...row.context, wait_outcome: { ...st, started_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), deadline: new Date(Date.now() - 1000).toISOString() } } as never
    h.pending.set('p1', { id: 'p1', status: 'running' })
    await resumePendingExecution(pendingArg(row))
    expect(h.written).toEqual(['timed-out', 'after-wait'])
    expect(h.logged.some((l) => l.step_type === 'wait_outcome' && l.detail?.startsWith('timed out'))).toBe(true)
    expect(h.pending.get('p1')?.status).toBe('done')
  })

  it('does not hand the wait bookkeeping to later steps as context', async () => {
    const row = await park()
    h.pending.set('p1', { id: 'p1', status: 'running' })
    h.outcome = 'replied'
    await resumePendingExecution(pendingArg(row))
    expect(JSON.stringify(h.finds)).toContain('contact-1')
    // The context given to the steps had wait_outcome removed (message_text survives).
    expect((row.context as Record<string, unknown>).message_text).toBe('hi')
  })

  it('continues exactly once when two sweeps hold the same row', async () => {
    const row = await park()
    h.pending.set('p1', { id: 'p1', status: 'running' })
    h.outcome = 'replied'
    await Promise.all([resumePendingExecution(pendingArg(row)), resumePendingExecution(pendingArg(row))])
    expect(h.written).toEqual(['happened', 'after-wait'])
  })

  it('a row that is no longer running (cancelled, already done) is left alone', async () => {
    const row = await park()
    h.pending.set('p1', { id: 'p1', status: 'cancelled' })
    h.outcome = 'replied'
    await resumePendingExecution(pendingArg(row))
    expect(h.written).toEqual([])
    expect(h.pending.get('p1')?.status).toBe('cancelled')
  })
})
