import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Rebuild phase 2, Practice wiring: started beside every live reply, kept in
// ai_meta by both AI paths, and never put into the prompt (the reply does
// not change, and the cached prompt opening stays the same).

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8').replace(/\r\n/g, '\n')
const pipeline = read('customer-pipeline.ts')

describe('Practice wiring', () => {
  it('runCustomerTurn starts it on live chats only and returns the plan', () => {
    expect(pipeline).toMatch(/const practice = startPractice\(/)
    expect(pipeline).toMatch(/live: Boolean\(args\.conversationId\) && !args\.noSideEffects/)
    expect(pipeline).toMatch(/const plan = await practiceWithin\(practice, PRACTICE_GRACE_MS\)/)
    expect(pipeline).toMatch(/\.\.\.\(plan \? \{ plan \} : \{\}\)/)
  })
  it('it starts before the reply is generated, so it runs beside it', () => {
    expect(pipeline.indexOf('const practice = startPractice(')).toBeLessThan(pipeline.indexOf('generated = await generateCustomerReply('))
  })
  it('the prompt builder never sees it', () => {
    const start = pipeline.indexOf('export async function buildCustomerSystemPrompt')
    const end = pipeline.indexOf('\n}\n', start)
    expect(start).toBeGreaterThan(-1)
    expect(pipeline.slice(start, end)).not.toMatch(/practice|StoredPlan|understandTurn|turn\.plan/i)
  })
  it('auto-reply and the chatbot AI step keep it in ai_meta', () => {
    expect(read('auto-reply.ts')).toMatch(/plan: turn\.plan,/)
    expect(read('../flows/engine.ts')).toMatch(/plan: turn\.plan,/)
    expect(read('reply-sources.ts')).toMatch(/\.\.\.\(args\.plan \? \{ plan: args\.plan \} : \{\}\)/)
  })
})
