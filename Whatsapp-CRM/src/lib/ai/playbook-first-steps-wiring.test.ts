import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Rebuild phase 3 wiring: a playbook the owner switched on gives its
 * first-step rows to the understand call, and the plan kept with the reply
 * carries the row's first step. No playbook = nothing extra is sent.
 */

const ROW = { when: 'describes a common symptom', first: 'General OP consultation', further: 'they ask for a specialist', urgent: 'chest pain' }
const h = vi.hoisted(() => ({ playbook: null as unknown, input: null as unknown }))
vi.mock('./turn-plan-store', () => ({ understandSettingsFor: async () => ({ mode: 'observe' }) }))
vi.mock('./table-search-store', () => ({ loadSearchableTables: async () => [] }))
vi.mock('./playbook-store', () => ({ playbookFor: async () => h.playbook }))
vi.mock('./turn-understand', async (original) => ({
  ...(await original<typeof import('./turn-understand')>()),
  understandTurn: async (input: unknown) => {
    h.input = input
    return { ok: true, latencyMs: 5, understanding: { want: 'headache', intent: 'question', emotion: 'worried', redFlag: false, wantsPerson: false, tables: [], lookFor: '', situation: 1, further: false } }
  },
}))

const { startPractice } = await import('./turn-practice')
const base = { accountId: 'a', geminiApiKey: () => 'k', live: true, history: [], customerMessage: 'bad headache since morning', awaitingHuman: false, nextStep: null }
beforeEach(() => { h.playbook = null; h.input = null })

describe('first-step rows reach understand and the stored plan', () => {
  it('a switched-on playbook sends its rows and the plan keeps the first step', async () => {
    h.playbook = { goal: 'g', find_out: [], first_steps: [ROW] }
    const plan = await startPractice(base)
    expect(h.input).toMatchObject({ situations: [ROW.when], further: [ROW.further], urgentAlso: [ROW.urgent] })
    expect(plan?.first).toBe('General OP consultation')
  })

  it('no playbook: no rows sent and no first step', async () => {
    const plan = await startPractice(base)
    expect(h.input).not.toHaveProperty('situations')
    expect(plan).not.toHaveProperty('first')
  })
})
