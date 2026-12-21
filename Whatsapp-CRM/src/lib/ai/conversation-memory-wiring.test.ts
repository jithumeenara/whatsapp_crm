import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'
import { EMPTY_MEMORY } from './conversation-memory'

// S2 wiring: in "act" the reply is told what the chat already established;
// in "observe" and "off" the prompt is exactly what it was. Both AI paths
// (the assistant and a chatbot's AI step) load it, check drafts against it
// and update it after a reply.

const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const sources = {
  companyBlock: 'COMPANY: Example Driving School.',
  customerContext: '',
  toolInstruction: '',
  nowBlock: 'NOW',
  timezone: 'Asia/Kolkata',
  accuracyRules: undefined,
  preferredLanguage: null,
} as never

const build = (memory: unknown) =>
  buildCustomerSystemPrompt({
    aiConfig,
    accountId: 'a1',
    contactId: 'c1',
    customerMessage: 'when can I start?',
    selected: { qaPairs: [], documentChunks: [], confidence: 0 },
    toolsAvailable: false,
    sources,
    memory: memory as never,
  })

describe('the memory block in the prompt', () => {
  it('is there when a memory is given', async () => {
    const p = (await build({ ...EMPTY_MEMORY, facts: [{ key: 'licence_type', value: 'car', evidence: 'car' }] })).systemPrompt
    expect(p).toContain('ALREADY KNOWN IN THIS CONVERSATION')
    expect(p).toContain('licence type: car')
  })

  it('is absent without one (memory off or observe)', async () => {
    const p = (await build(null)).systemPrompt
    expect(p).not.toContain('ALREADY KNOWN')
  })
})

describe('both AI paths use the memory', () => {
  const root = process.cwd()
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8')
  const engine = read('src/lib/flows/engine.ts')
  const autoReply = read('src/lib/ai/auto-reply.ts')
  const pipeline = read('src/lib/ai/customer-pipeline.ts')

  it('the assistant loads it for "act" and updates it after replying', () => {
    expect(autoReply).toMatch(/memoryForReply\(args\.accountId, args\.conversationId\)/)
    expect(autoReply).toMatch(/refreshConversationMemory\(/)
    expect(pipeline).toMatch(/asksForKnown\(reply, args\.memory\)/)
  })

  it("the chatbot's AI step does the same", () => {
    // It runs the assistant's turn (rebuild phase 1), which gives the memory
    // to the prompt and redoes a draft that asks for it again.
    expect(engine).toMatch(/memoryForReply\(run\.account_id, run\.conversation_id\)/)
    expect(engine).toMatch(/await runCustomerTurn\(\{[\s\S]{0,1200}\bmemory,/)
    expect(pipeline).toMatch(/args\.memory \? memoryPromptBlock\(args\.memory\)/)
    expect(pipeline).toMatch(/memory: args\.memory \?\? null/)
    expect(engine).toMatch(/refreshConversationMemory\(/)
  })
})
