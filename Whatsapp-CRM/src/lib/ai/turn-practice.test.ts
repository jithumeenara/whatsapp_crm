import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Rebuild phase 2, Practice mode (owner, 2026-12-20: a week in observe
 * before anything acts): the message is read and a plan decided beside the
 * normal reply. The plan is kept with the reply for staff; the reply does
 * not change. Off by default; nothing runs without the switch and a key.
 */

const h = vi.hoisted(() => ({ mode: 'observe', result: null as unknown, calls: 0 }))
vi.mock('./turn-plan-store', () => ({ understandSettingsFor: async () => ({ mode: h.mode }) }))
vi.mock('./table-search-store', () => ({ loadSearchableTables: async () => [{ name: 'Doctors' }, { name: 'OP timings' }] }))
vi.mock('./turn-understand', async (original) => ({
  ...(await original<typeof import('./turn-understand')>()),
  understandTurn: async (input: { tableNames: string[] }) => {
    h.calls += 1
    expect(input.tableNames).toEqual(['Doctors', 'OP timings'])
    return h.result
  },
}))

const { startPractice, readStoredPlan } = await import('./turn-practice')
const base = { accountId: 'a', geminiApiKey: () => 'k', live: true, history: [], customerMessage: 'my head hurts badly, which doctor?', awaitingHuman: false, nextStep: null }
const good = { ok: true, latencyMs: 300, understanding: { want: 'which doctor for a headache', intent: 'question', emotion: 'worried', redFlag: false, wantsPerson: false, tables: ['Doctors'], lookFor: '' } }
beforeEach(() => { h.mode = 'observe'; h.result = good; h.calls = 0 })

describe('Practice runs only when it should', () => {
  it('off: nothing runs', async () => {
    h.mode = 'off'
    expect(await startPractice(base)).toBeNull()
    expect(h.calls).toBe(0)
  })
  it('no Gemini key, or not a live chat (draft, eval): nothing runs', async () => {
    expect(await startPractice({ ...base, geminiApiKey: () => null })).toBeNull()
    expect(await startPractice({ ...base, live: false })).toBeNull()
    expect(h.calls).toBe(0)
  })
  it('act is treated as practice until replies can follow the plan', async () => {
    h.mode = 'act'
    expect((await startPractice(base))?.mode).toBe('observe')
  })
})

describe('what is kept with the reply', () => {
  it('the reading and the plan, no customer words beyond the short want', async () => {
    const p = await startPractice(base)
    expect(p).toMatchObject({ mode: 'observe', understood: true, action: 'answer', rule: 'default', intent: 'question', emotion: 'worried', red_flag: false, wants_person: false, tables: ['Doctors'] })
    expect(JSON.stringify(p)).not.toContain('head hurts')
  })
  it('angry is planned as calm first', async () => {
    h.result = { ...good, understanding: { ...good.understanding, emotion: 'angry' } }
    expect((await startPractice(base))?.action).toBe('calm_and_offer_person')
  })
  it('a failed reading is kept as not understood, never thrown', async () => {
    h.result = { ok: false, error: 'timeout', latencyMs: 2500 }
    expect(await startPractice(base)).toMatchObject({ understood: false, error: 'timeout', action: 'answer' })
  })
  it('a waiting thread is planned as answer only', async () => {
    expect((await startPractice({ ...base, awaitingHuman: true }))?.rule).toBe('awaiting_person')
  })
})

describe('reading it back from ai_meta', () => {
  it('keeps only known values', () => {
    expect(readStoredPlan({ mode: 'observe', understood: true, action: 'hack', rule: 'x', intent: 'question', emotion: 'angry', red_flag: true, wants_person: 'yes', tables: ['Doctors', 5], want: 'a'.repeat(500) })).toMatchObject({
      action: 'answer', rule: 'default', emotion: 'angry', red_flag: true, wants_person: false, tables: ['Doctors'],
    })
    expect(readStoredPlan('nope')).toBeNull()
  })
})
