import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'
import { PLAYBOOK_PRESETS } from './playbook'
import { EMPTY_MEMORY } from './conversation-memory'

// S4 wiring: the playbook reaches the prompt only when switched on, the
// details already in memory are left out of "still to find out", and both
// AI paths and the memory notes use it.

const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const base = { companyBlock: 'COMPANY', customerContext: '', toolInstruction: '', nowBlock: 'NOW', timezone: 'Asia/Kolkata', accuracyRules: undefined, preferredLanguage: null }
const build = (playbook: unknown, memory: typeof EMPTY_MEMORY | null = null) =>
  buildCustomerSystemPrompt({
    aiConfig,
    accountId: 'a1',
    contactId: 'c1',
    customerMessage: 'hi',
    selected: { qaPairs: [], documentChunks: [], confidence: 0 },
    toolsAvailable: false,
    sources: { ...base, playbook } as never,
    memory,
  })

describe('the playbook in the prompt', () => {
  it('off: nothing about a playbook', async () => {
    const { systemPrompt } = await build(null)
    expect(systemPrompt).not.toMatch(/PLAYBOOK/)
  })

  it('on: the business block and what is still unknown', async () => {
    const { systemPrompt } = await build(PLAYBOOK_PRESETS.hospital.playbook)
    expect(systemPrompt).toContain('BUSINESS PLAYBOOK')
    expect(systemPrompt).toMatch(/PLAYBOOK — DETAILS THAT HELP[\s\S]*What the problem is/)
  })

  it('a detail memory holds is not listed again', async () => {
    const memory = { ...EMPTY_MEMORY, facts: [{ key: 'problem', value: 'headache', evidence: 'headache' }] }
    const { systemPrompt } = await build(PLAYBOOK_PRESETS.hospital.playbook, memory)
    const turn = systemPrompt.split('PLAYBOOK — DETAILS THAT HELP')[1] ?? ''
    expect(turn).not.toMatch(/What the problem is/)
    expect(turn).toMatch(/Preferred day and time/)
  })

  it('the playbook comes before the CRM rules, which win', async () => {
    const { systemPrompt } = await build(PLAYBOOK_PRESETS.hospital.playbook)
    expect(systemPrompt.indexOf('BUSINESS PLAYBOOK')).toBeLessThan(systemPrompt.indexOf('ANSWER FIRST:'))
  })
})

describe('every path reads the playbook', () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), 'utf8')
  it('the assistant loads it with its other prompt sources', () => {
    expect(read('src/lib/ai/customer-pipeline.ts')).toMatch(/playbookFor\(args\.accountId\)/)
  })
  it("the chatbot's AI step", () => {
    // It runs the assistant's turn (rebuild phase 1): the playbook comes
    // with that turn's prompt sources, and what is still unknown from memory.
    const engine = read('src/lib/flows/engine.ts')
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(engine).toMatch(/await runCustomerTurn\(\{[\s\S]{0,1200}\bmemory,/)
    expect(pipeline).toMatch(/stable\.push\(playbookPromptBlock\(playbook\)\)/)
    expect(pipeline).toMatch(/playbookTurnBlock\(playbook, args\.memory\)/)
  })
  it('the memory notes use its keys', () => {
    expect(read('src/lib/ai/conversation-memory-update.ts')).toMatch(/buildMemoryPrompt\(previous, lines, playbookKeys\(playbook\)\)/)
  })
})
