import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Pre-push security review of the Practice wiring (2026-12-22):
 * M1 the Gemini key was decrypted before the mode check and outside any
 *    try/catch, so a key saved under an old secret stopped every customer
 *    reply even with Practice off;
 * L2 a slow reading could hold up a fast reply by up to 2.5 s;
 * L4 the newest message was sent twice (history already ends with it).
 */

const h = vi.hoisted(() => ({ mode: 'off', history: null as unknown }))
vi.mock('./turn-plan-store', () => ({ understandSettingsFor: async () => ({ mode: h.mode }) }))
vi.mock('./table-search-store', () => ({ loadSearchableTables: async () => [] }))
vi.mock('./turn-understand', async (original) => ({
  ...(await original<typeof import('./turn-understand')>()),
  understandTurn: async (input: { history: unknown }) => {
    h.history = input.history
    return { ok: false, error: 'failed', latencyMs: 1 }
  },
}))

const { startPractice } = await import('./turn-practice')
const base = { accountId: 'a', live: true, customerMessage: 'which doctor?', awaitingHuman: false, nextStep: null }
beforeEach(() => { h.mode = 'off'; h.history = null })

describe('M1: the key', () => {
  it('is not even read while Practice is off', async () => {
    const key = vi.fn(() => 'k')
    expect(await startPractice({ ...base, history: [], geminiApiKey: key })).toBeNull()
    expect(key).not.toHaveBeenCalled()
  })
  it('a key that cannot be decrypted skips Practice, never throws', async () => {
    h.mode = 'observe'
    await expect(startPractice({ ...base, history: [], geminiApiKey: () => { throw new Error('Unsupported state or unable to authenticate data') } })).resolves.toBeNull()
  })
  it('runCustomerTurn no longer decrypts it itself', () => {
    const src = fs.readFileSync(path.join(__dirname, 'customer-pipeline.ts'), 'utf8')
    expect(src).not.toMatch(/geminiApiKey: practiceKey \? decrypt\(practiceKey\)/)
  })
})

describe('L2: a slow reading never holds up the reply for long', () => {
  it('the reply waits at most a short grace for it', () => {
    const src = fs.readFileSync(path.join(__dirname, 'customer-pipeline.ts'), 'utf8')
    expect(src).not.toMatch(/const plan = await practice\b/)
    expect(src).toMatch(/const plan = await practiceWithin\(practice, PRACTICE_GRACE_MS\)/)
  })
})

describe('L4: the newest message is sent once', () => {
  it('the trailing turn that is this message is taken off; earlier quick messages stay', async () => {
    h.mode = 'observe'
    await startPractice({
      ...base,
      geminiApiKey: () => 'k',
      history: [{ role: 'model', text: 'Hello' }, { role: 'user', text: 'hi' }, { role: 'user', text: 'which doctor?' }],
    })
    expect(h.history).toEqual([{ role: 'model', text: 'Hello' }, { role: 'user', text: 'hi' }])
  })
})
