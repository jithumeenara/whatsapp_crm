import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'

// S3 wiring: the greeting rule reaches the prompt only when the caller knows
// whether this message starts a session, and both AI paths load it, run the
// style checks and redo a draft only in "act".

const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const sources = { companyBlock: 'COMPANY', customerContext: '', toolInstruction: '', nowBlock: 'NOW', timezone: 'Asia/Kolkata', accuracyRules: undefined, preferredLanguage: null } as never
const build = (newSession: boolean | undefined) =>
  buildCustomerSystemPrompt({ aiConfig, accountId: 'a1', contactId: 'c1', customerMessage: 'hi', selected: { qaPairs: [], documentChunks: [], confidence: 0 }, toolsAvailable: false, sources, newSession })

describe('the greeting rule in the prompt', () => {
  it('a new session: greet once', async () => {
    expect((await build(true)).systemPrompt).toMatch(/GREETING: this is the start of the conversation/)
  })
  it('mid-conversation: do not greet again', async () => {
    expect((await build(false)).systemPrompt).toMatch(/Do not greet again/)
  })
  it('unknown: nothing said about greeting', async () => {
    expect((await build(undefined)).systemPrompt).not.toMatch(/GREETING:/)
  })
  it('answer first is always there', async () => {
    expect((await build(undefined)).systemPrompt).toContain('ANSWER FIRST:')
  })
})

describe('both AI paths use the style rules', () => {
  const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), 'utf8')
  it('the assistant', () => {
    const autoReply = read('src/lib/ai/auto-reply.ts')
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(autoReply).toMatch(/replyStyleFor\(args\.accountId, args\.conversationId\)/)
    expect(autoReply).toMatch(/newSession: style\?\.newSession/)
    expect(pipeline).toMatch(/styleIssues\(reply, styleCtx\)/)
    expect(pipeline).toMatch(/args\.styleChecks === 'observe'/)
  })
  it("the chatbot's AI step", () => {
    // It runs the assistant's turn (rebuild phase 1) with the same style
    // settings, so greeting and the style checks are the assistant's.
    const engine = read('src/lib/flows/engine.ts')
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(engine).toMatch(/replyStyleFor\(run\.account_id, run\.conversation_id\)/)
    expect(engine).toMatch(/newSession: style\?\.newSession/)
    expect(engine).toMatch(/styleChecks: style\?\.checks/)
    expect(pipeline).toMatch(/greetingBlock\(\{ newSession: args\.newSession/)
    expect(pipeline).toMatch(/styleIssues\(reply, styleCtx\)/)
  })
})
