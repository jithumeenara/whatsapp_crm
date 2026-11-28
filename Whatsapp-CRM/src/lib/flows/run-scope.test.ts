import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { runScopeFor } from './run-scope'

/**
 * Bug (reported live, 2026-11-29): a chatbot running on Instagram sent its
 * replies to WhatsApp. The active run was found by contact only, so a
 * message on Instagram resumed the run started in the person's WhatsApp
 * conversation. A run must only continue in its own conversation.
 */
describe('runScopeFor', () => {
  it('a message in the same conversation continues the run', () => {
    expect(runScopeFor({ conversation_id: 'wa-1' }, 'wa-1')).toBe('resume')
  })
  it('a message in another conversation (another channel) never continues it', () => {
    expect(runScopeFor({ conversation_id: 'wa-1' }, 'ig-7')).toBe('end_other')
  })
  it('no active run: nothing to continue', () => {
    expect(runScopeFor(null, 'ig-7')).toBe('none')
  })
  it('old runs without a conversation keep the old behaviour', () => {
    expect(runScopeFor({ conversation_id: null }, 'ig-7')).toBe('resume')
  })
})

describe('the engine uses it', () => {
  it('both places that find the active run check its conversation', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/flows/engine.ts'), 'utf8')
    expect((src.match(/runScopeFor\(/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })
})
