import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'
import { buildMemoryPrompt, memorySchemaFor, MEMORY_SCHEMA } from './conversation-memory-update'
import { EMPTY_MEMORY } from './conversation-memory'
import type { NextStep } from './next-step'

// S6b wiring: the step is proposed in the memory call (only when switched
// on), checked and saved; in "act" both AI paths give it to the reply.

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')
const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const base = { companyBlock: 'COMPANY', customerContext: '', toolInstruction: '', nowBlock: 'NOW', timezone: 'Asia/Kolkata', accuracyRules: undefined, preferredLanguage: null }
const step: NextStep = { action: 'ask_detail', detail: 'Preferred day', step: null, when: null, needsTemplate: false, reason: '', proposed: null, at: '' }
const build = (nextStep: NextStep | null) =>
  buildCustomerSystemPrompt({
    aiConfig,
    accountId: 'a1',
    contactId: 'c1',
    customerMessage: 'how much?',
    selected: { qaPairs: [], documentChunks: [], confidence: 0 },
    toolsAvailable: false,
    sources: base as never,
    nextStep,
  })

describe('next step wiring', () => {
  it('the reply prompt carries the checked step only when given one', async () => {
    expect((await build(step)).systemPrompt).toMatch(/NEXT STEP \(checked by the business system\): after answering, ask only for: Preferred day\./)
    expect((await build(null)).systemPrompt).not.toMatch(/NEXT STEP/)
  })

  it('the memory call asks for it only when switched on', () => {
    expect(buildMemoryPrompt(EMPTY_MEMORY, [{ from: 'customer', text: 'hi' }])).not.toMatch(/next_step/)
    expect(buildMemoryPrompt(EMPTY_MEMORY, [{ from: 'customer', text: 'hi' }], [], false, true)).toMatch(/- next_step: /)
    expect(memorySchemaFor(false, false)).toBe(MEMORY_SCHEMA)
    expect(Object.keys(memorySchemaFor(false, true).properties ?? {})).toContain('next_step')
  })

  it('the proposal is checked in code before it is saved', () => {
    const src = read('src/lib/ai/conversation-memory-update.ts')
    expect(src).toMatch(/const step = decideNextStep\(/)
    expect(src).toMatch(/if \(step\) await nextStepStore\.saveNextStep\(accountId, conversationId, step\)/)
  })

  it('both AI paths load it for "act" and add the same block', () => {
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/nextStepForReply\(args\.accountId, args\.conversationId\)/)
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/runCustomerTurn\(\{\s*memory,\s*nextStep,/)
    // The chatbot step runs the assistant's turn (rebuild phase 1).
    const engine = read('src/lib/flows/engine.ts')
    expect(engine).toMatch(/nextStepForReply\(run\.account_id, run\.conversation_id\)/)
    expect(engine).toMatch(/await runCustomerTurn\(\{[\s\S]{0,1200}\bnextStep,/)
    expect(read('src/lib/ai/customer-pipeline.ts')).toMatch(/args\.nextStep \? nextStepBlock\(args\.nextStep\)/)
  })
})
