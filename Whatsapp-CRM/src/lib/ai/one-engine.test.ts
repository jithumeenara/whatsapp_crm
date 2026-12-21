import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { turnInstructions, turnToolContext } from './customer-pipeline'
import { customerToolDeclarations } from './customer-tools'

/**
 * Customer AI engine rebuild, phase 1 (owner OK 2026-12-21): one engine
 * for every path. The chatbot's AI step (flows/engine.ts) built its own
 * copy of the prompt, so every rule had to be written twice and the
 * chatbot kept missing the newer ones (small talk, query rewrite, rerank,
 * customers with no number). It now calls runCustomerTurn like auto-reply,
 * Test AI and the eval suite, and keeps only sending, logging and handover.
 */

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')
const engine = read('src/lib/flows/engine.ts')
const aiStep = engine.slice(engine.indexOf('if (node.node_type === "ai_reply")'), engine.indexOf('} catch (err) {', engine.indexOf('if (node.node_type === "ai_reply")')))

const flowAudit = { kind: 'chatbot' as const, flowOrBotId: 'f1', correlationId: 'flow-run:r1', conversationId: 'conv1', source: 'ai' as const }

describe('a chatbot AI step runs on the same engine', () => {
  it('calls runCustomerTurn and builds no prompt of its own', () => {
    expect(aiStep).toMatch(/await runCustomerTurn\(\{/)
    expect(aiStep).not.toMatch(/generateCustomerReply\(/)
    expect(aiStep).not.toMatch(/promptParts/)
    expect(aiStep).not.toMatch(/selectRelevantContext\(/)
    expect(aiStep).not.toMatch(/buildLanguageBlock\(/)
  })

  it("passes the step's own settings: instruction, tokens, history, customer details, the flow's identity", () => {
    expect(aiStep).toMatch(/stepInstruction: cfg\.system_prompt/)
    expect(aiStep).toMatch(/max_tokens: cfg\.max_tokens \?\? aiConfig\.max_tokens/)
    expect(aiStep).toMatch(/customer_context_enabled: cfg\.use_customer_context \?\? aiConfig\.customer_context_enabled/)
    expect(aiStep).toMatch(/conversationHistory,/)
    expect(aiStep).toMatch(/flowAudit: runAgent\(run\)/)
  })

  it('passes what this chat already established, the style checks and the waiting-for-a-person state', () => {
    expect(aiStep).toMatch(/memory,/)
    expect(aiStep).toMatch(/nextStep,/)
    expect(aiStep).toMatch(/newSession: style\?\.newSession/)
    expect(aiStep).toMatch(/styleChecks: style\?\.checks/)
    expect(aiStep).toMatch(/awaitingHuman,/)
  })
})

describe("the flow's tool context", () => {
  it('writes as the flow, knows the conversation, and cannot start another chatbot', () => {
    const ctx = turnToolContext({ accountId: 'a1', contactId: 'c1', conversationId: 'conv1', userId: 'u1', startedAt: 1, model: 'gemini', anonymous: false, flowAudit })
    expect(ctx).toMatchObject({ accountId: 'a1', contactId: 'c1', conversationId: 'conv1', audit: flowAudit })
    expect(ctx?.userId).toBeUndefined()
    const names = customerToolDeclarations(ctx!).map((d) => d.name)
    expect(names).not.toContain('start_chatbot')
  })

  it('auto-reply is unchanged: the assistant identity and start_chatbot offered', () => {
    const ctx = turnToolContext({ accountId: 'a1', contactId: 'c1', conversationId: 'conv1', userId: 'u1', startedAt: 7, model: 'gemini', anonymous: false })
    expect(ctx).toMatchObject({ conversationId: 'conv1', userId: 'u1', audit: { kind: 'ai_reply', correlationId: 'ai-turn:conv1:7' } })
    expect(customerToolDeclarations(ctx!).map((d) => d.name)).toContain('start_chatbot')
  })

  it('no contact: read-only tools for the accuracy tests, otherwise none', () => {
    expect(turnToolContext({ accountId: 'a1', contactId: null, startedAt: 1, model: 'g', anonymous: false, readOnlyTools: true })).toEqual({ accountId: 'a1', contactId: '', readOnly: true })
    expect(turnToolContext({ accountId: 'a1', contactId: null, startedAt: 1, model: 'g', anonymous: false })).toBeNull()
  })
})

describe('phase 1 review fixes', () => {
  it("L1: a used-up budget never replaces a safety answer (not only an emergency's)", () => {
    expect(engine).toMatch(/if \(!emergencyNow && !checkSafetyGuard\(lastUserMessage\) && \(await aiBudgetState\(run\.account_id\)\)\.over\)/)
  })

  it('L2: usage is booked to the provider and model that answered, also on a fallback', () => {
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(pipeline).toMatch(/usedProvider: generated\.usedProvider/)
    expect(pipeline).toMatch(/usedModel: generated\.usedModel/)
    expect(aiStep).toMatch(/provider: turn\.usedProvider \?\? aiConfig\.active_provider/)
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/provider: turn\.usedProvider \?\? aiConfig\.active_provider/)
  })

  it("L4: a failed reply's note says it in plain words, never the raw provider error", () => {
    const fail = engine.slice(engine.indexOf('reason: "ai_reply_failed"'), engine.indexOf('"ai_reply_generation_failed"'))
    expect(fail).toMatch(/reason: "generation_failed"/)
    expect(fail).toMatch(/error: detail/)
    expect(fail).not.toMatch(/could not generate a reply: \$\{detail\}/)
  })
})

describe("a step's own instruction counts as the business's words", () => {
  it('is a source for the list check and the Inbox "Sources", as it was in the chatbot step', () => {
    expect(turnInstructions('You are the clinic assistant.', 'Offer the Saturday camp.')).toBe('You are the clinic assistant.\nOffer the Saturday camp.')
    expect(turnInstructions('You are the clinic assistant.', null)).toBe('You are the clinic assistant.')
    expect(turnInstructions(null, null)).toBe('')
  })
})
