import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The engine follows the branch the A/B split chose, and writes the choice
 * to the run's step log so results can be counted.
 */

const h = vi.hoisted(() => ({
  steps: [] as Array<Record<string, unknown>>,
  /** Values written by update_contact_field steps. */
  written: [] as unknown[],
  /** Everything the run appended to its log. */
  logged: [] as Array<{ step_type: string; detail?: string }>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: () => Promise.resolve({ id: 'c' }),
      findUnique: () => Promise.resolve({ id: 'c' }),
      updateMany: (args: { data: Record<string, unknown> }) => {
        h.written.push(Object.values(args.data)[0])
        return Promise.resolve({ count: 1 })
      },
    },
    automation: {
      findMany: () =>
        Promise.resolve([{ id: 'a1', account_id: 'acct', user_id: 'u1', trigger_type: 'new_message_received', trigger_config: {}, is_active: true }]),
      update: () => Promise.resolve({}),
    },
    automationStep: {
      findMany: (args: { where: { parent_step_id: string | null; branch?: string } }) => {
        const { parent_step_id, branch } = args.where
        return Promise.resolve(
          h.steps
            .filter((s) => s.parent_step_id === parent_step_id && (parent_step_id === null || s.branch === branch))
            .sort((a, b) => (a.position as number) - (b.position as number)),
        )
      },
    },
    automationLog: {
      create: () => Promise.resolve({ id: 'log1' }),
      findUnique: () => Promise.resolve({ steps_executed: [], status: 'success' }),
      update: (args: { data: { steps_executed?: Array<{ step_type: string; detail?: string }> } }) => {
        h.logged.push(...(args.data.steps_executed ?? []))
        return Promise.resolve({})
      },
    },
    automationPendingExecution: { create: () => Promise.resolve({}), update: () => Promise.resolve({}) },
  },
}))

vi.mock('./meta-send', () => ({
  engineSendText: vi.fn(),
  engineSendTemplate: vi.fn(),
  engineSendCatalogItem: vi.fn(),
}))

import { runAutomationsForTrigger } from './engine'
import { chooseVariant } from './ab-split'

const variants = [{ label: 'Short', weight: 50 }, { label: 'Long', weight: 50 }]
const write = (id: string, branch: string, value: string) => ({
  id, automation_id: 'a1', parent_step_id: 'split1', branch, position: 0,
  step_type: 'update_contact_field', step_config: { field: 'company', value },
})

/** A contact id that the hash sends to the wanted variant. */
function contactFor(wanted: number): string {
  for (let i = 0; i < 1000; i++) {
    const id = `contact-${i}`
    if (chooseVariant(variants, { automationId: 'a1', stepId: 'split1', contactId: id }) === wanted) return id
  }
  throw new Error('no contact found')
}

beforeEach(() => {
  h.written = []
  h.logged = []
  h.steps = [
    { id: 'split1', automation_id: 'a1', parent_step_id: null, branch: null, position: 0, step_type: 'ab_split', step_config: { variants } },
    write('w0', 'v0', 'text-short'),
    write('w1', 'v1', 'text-long'),
  ]
})

describe('executeAutomation with an A/B split', () => {
  for (const [index, label, value] of [[0, 'Short', 'text-short'], [1, 'Long', 'text-long']] as const) {
    it(`runs only variant ${label}'s steps for a contact that hashes to it, and logs it`, async () => {
      await runAutomationsForTrigger({ accountId: 'acct', triggerType: 'new_message_received', contactId: contactFor(index), context: {} })
      expect(h.written).toEqual([value])
      const entry = h.logged.find((l) => l.step_type === 'ab_split')
      expect(entry?.detail).toBe(`variant=${label}; branch=v${index}`)
    })
  }

  it('sends the same contact down the same branch when the automation runs again', async () => {
    const contactId = contactFor(1)
    for (let i = 0; i < 3; i++) {
      await runAutomationsForTrigger({ accountId: 'acct', triggerType: 'new_message_received', contactId, context: {} })
    }
    expect(h.written).toEqual(['text-long', 'text-long', 'text-long'])
  })

  it('fails the run with a clear log line when the split has no usable variants', async () => {
    h.steps[0].step_config = { variants: [] }
    await runAutomationsForTrigger({ accountId: 'acct', triggerType: 'new_message_received', contactId: 'x', context: {} })
    expect(h.written).toEqual([])
    expect(h.logged.find((l) => l.step_type === 'ab_split')?.detail).toContain('2 to 4 variants')
  })
})
