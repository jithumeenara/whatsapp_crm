import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'

// Plan 2b wiring: today's festival greeting reaches the prompt only in the
// first reply of the day, and both AI paths (auto-reply and the chatbot AI
// step) pass it on from replyStyleFor.

const aiConfig = { active_provider: 'gemini', system_prompt: 'You are the assistant.', reply_language: null } as unknown as CustomerAiConfig
const sources = { companyBlock: 'COMPANY', customerContext: '', toolInstruction: '', nowBlock: 'NOW', timezone: 'Asia/Kolkata', accuracyRules: undefined, preferredLanguage: null } as never
const build = (newSession: boolean | undefined, festival: string | null) =>
  buildCustomerSystemPrompt({ aiConfig, accountId: 'a1', contactId: 'c1', customerMessage: 'hi', selected: { qaPairs: [], documentChunks: [], confidence: 0 }, toolsAvailable: false, sources, newSession, festival })

describe('the festival greeting in the prompt', () => {
  it('first reply of the day: wished once', async () => {
    expect((await build(true, 'Happy Onam')).systemPrompt).toContain('Happy Onam')
  })
  it('mid-conversation: not wished again', async () => {
    expect((await build(false, 'Happy Onam')).systemPrompt).not.toContain('Happy Onam')
  })
  it('no festival today: nothing added', async () => {
    expect((await build(true, null)).systemPrompt).not.toMatch(/FESTIVAL/i)
  })
})

describe('both AI paths pass the greeting on', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8')
  it('auto-reply', () => expect(read('auto-reply.ts')).toMatch(/festival: style\?\.festival/))
  it('chatbot AI step', () => expect(read('../flows/engine.ts')).toMatch(/festival: style\?\.festival/))
})
