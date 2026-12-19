import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'

// S6 wiring: "closed for the rest of today" reaches the reply check on both
// AI paths, and both load the customer hours into the prompt.

const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const base = { companyBlock: 'COMPANY', customerContext: '', toolInstruction: '', nowBlock: 'NOW', timezone: 'Asia/Kolkata', accuracyRules: undefined, preferredLanguage: null }
const build = (closedUntil: string | null | undefined) =>
  buildCustomerSystemPrompt({
    aiConfig,
    accountId: 'a1',
    contactId: 'c1',
    customerMessage: 'can I come today?',
    selected: { qaPairs: [], documentChunks: [], confidence: 0 },
    toolsAvailable: false,
    sources: { ...base, closedUntil } as never,
  })

describe('closed for the rest of today', () => {
  it('is carried from the prompt sources to the reply check', async () => {
    expect((await build('Monday 9:00 AM')).closedUntil).toBe('Monday 9:00 AM')
    expect((await build(null)).closedUntil).toBeNull()
    expect((await build(undefined)).closedUntil).toBeNull()
  })
})

describe('both AI paths use the customer hours', () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), 'utf8')
  it('the assistant loads them and checks replies against them', () => {
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(pipeline).toMatch(/customerHoursFor\(args\.accountId\)/)
    expect(pipeline).toMatch(/customerHoursBlock\(hoursState\)/)
    expect(pipeline).toMatch(/closedUntil: assembly\.closedUntil/)
    expect(pipeline).toMatch(/styleCorrection\(styleFound, styleCtx\)/)
  })
  it("the chatbot's AI step", () => {
    const engine = read('src/lib/flows/engine.ts')
    expect(engine).toMatch(/customerHoursFor\(run\.account_id\)/)
    expect(engine).toMatch(/customerHoursBlock\(hoursState\)/)
    expect(engine).toMatch(/fixedLanguage: Boolean\(aiConfig\.reply_language\), closedUntil \}/)
    expect(engine).toMatch(/styleCorrection\(styleFound, styleCtx\)/)
  })
})
