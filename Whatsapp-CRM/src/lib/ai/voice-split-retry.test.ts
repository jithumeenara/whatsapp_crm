import { describe, expect, it } from 'vitest'
import { retryOnce } from './voice-split'

/**
 * Review finding (2026-12-12, medium): a long reply is now spoken in one or
 * two sentences that say "the details are in a message" — so the written
 * copy is no longer optional. One failed send (a Meta 5xx, a timeout) lost
 * the answer. It is tried a second time before giving up.
 */
describe('retryOnce', () => {
  it('a send that fails once is tried again and succeeds', async () => {
    let calls = 0
    const out = await retryOnce(async () => {
      calls += 1
      if (calls === 1) throw new Error('Meta 503')
      return 'sent'
    }, 0)
    expect(out).toBe('sent')
    expect(calls).toBe(2)
  })

  it('a send that works first time is not repeated', async () => {
    let calls = 0
    await retryOnce(async () => { calls += 1; return 'ok' }, 0)
    expect(calls).toBe(1)
  })

  it('two failures throw the second error', async () => {
    let calls = 0
    await expect(retryOnce(async () => { calls += 1; throw new Error(`fail ${calls}`) }, 0)).rejects.toThrow('fail 2')
    expect(calls).toBe(2)
  })
})
