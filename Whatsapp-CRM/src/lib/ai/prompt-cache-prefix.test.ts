import { describe, expect, it } from 'vitest'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'

/**
 * Implicit caching (rag-upgrade-plan phase C): the provider reuses work only
 * on an opening that is byte-identical to a recent request. Two gaps kept the
 * shared opening short:
 *
 *  - a rule added to the business part only when knowledge was found, so a
 *    message with knowledge and one without parted ways in the middle;
 *  - the business's tool rules (forms, chatbots, its searchable tables) - the
 *    same for every customer - sat after the time and the customer.
 *
 * A per-customer addition to the tool rules (the WhatsApp link with a
 * one-time code for this contact) must stay after the shared part.
 */

const aiConfig = {
  ai_auto_reply_enabled: true,
  active_provider: 'gemini',
  system_prompt: 'You are the assistant for Example Clinic.',
  reply_language: null,
  fallback_answer: 'I will check with the team.',
} as unknown as CustomerAiConfig

const sources = (now: string, customer: string, reach = '') => ({
  companyBlock: 'COMPANY: Example Clinic, Kochi.',
  customerContext: customer,
  toolInstruction: 'TOOLS: you can register for First Aid. BUSINESS TABLES YOU CAN SEARCH: "Programmes".',
  toolReach: reach,
  nowBlock: now,
  timezone: 'Asia/Kolkata',
  accuracyRules: undefined,
  preferredLanguage: null,
}) as never

const build = (args: { now: string; customer: string; message: string; knowledge: string | null; reach?: string }) =>
  buildCustomerSystemPrompt({
    aiConfig,
    accountId: 'acc-1',
    contactId: 'c1',
    customerMessage: args.message,
    selected: {
      qaPairs: [],
      documentChunks: args.knowledge ? [{ title: 'Doc', text: args.knowledge, sourceId: 'd1' }] : [],
      confidence: args.knowledge ? 0.9 : 0,
    },
    toolsAvailable: true,
    sources: sources(args.now, args.customer, args.reach),
  })

function sharedOpening(a: string, b: string): string {
  let n = 0
  while (n < a.length && a[n] === b[n]) n++
  return a.slice(0, n)
}

describe('the shared opening of the prompt (implicit caching)', () => {
  it('a message with knowledge and one without share every business rule', async () => {
    const withKnowledge = (await build({ now: 'NOW: 10:00', customer: 'CUSTOMER: Anu', message: 'Hours?', knowledge: 'Open 9 to 5.' })).systemPrompt
    const without = (await build({ now: 'NOW: 10:00', customer: 'CUSTOMER: Anu', message: 'hello', knowledge: null })).systemPrompt
    const shared = sharedOpening(withKnowledge, without)
    expect(shared).toContain('I will check with the team.')
    expect(shared).toContain('TOOLS: you can register for First Aid.')
  })

  it("the business's tool rules are inside the opening two customers share; the time and the customer are not", async () => {
    const a = (await build({ now: 'NOW: 10:00', customer: 'CUSTOMER: Anu', message: 'Hours?', knowledge: 'Open 9 to 5.' })).systemPrompt
    const b = (await build({ now: 'Later: 10:07', customer: 'Someone: Ravi', message: 'Fee?', knowledge: 'Fee 500.' })).systemPrompt
    const shared = sharedOpening(a, b)
    expect(shared).toContain('BUSINESS TABLES YOU CAN SEARCH')
    expect(shared).not.toContain('NOW: 10:00')
    expect(shared).not.toContain('CUSTOMER: Anu')
  })

  it("a contact's own reach line (one-time link) stays after the shared opening, and is still in the prompt", async () => {
    const a = (await build({ now: 'NOW', customer: 'C', message: 'hi', knowledge: null, reach: 'REACH: wa.me/1?text=code-AAA' })).systemPrompt
    const b = (await build({ now: 'NOW', customer: 'C', message: 'hi', knowledge: null, reach: 'REACH: wa.me/1?text=code-BBB' })).systemPrompt
    const shared = sharedOpening(a, b)
    expect(shared).toContain('TOOLS: you can register for First Aid.')
    expect(a).toContain('REACH: wa.me/1?text=code-AAA')
    expect(a.indexOf('REACH:')).toBeGreaterThan(a.indexOf('TOOLS:'))
  })

  // The registration override says it beats "any earlier instruction to hand
  // registrations over". Before the move the tool rules came after every
  // business rule; an escalation topic such as "registration" placed after
  // them would no longer be "earlier", and a customer asking to register
  // would be handed to a person instead.
  it('the tool rules still come after the escalation topics and the fallback answer', async () => {
    const withTopics = { ...aiConfig, escalation_topics: ['registration', 'refunds'] } as unknown as CustomerAiConfig
    const p = (
      await buildCustomerSystemPrompt({
        aiConfig: withTopics,
        accountId: 'acc-1',
        contactId: 'c1',
        customerMessage: 'I want to register',
        selected: { qaPairs: [], documentChunks: [], confidence: 0 },
        toolsAvailable: true,
        sources: sources('NOW', 'C'),
      })
    ).systemPrompt
    const tools = p.indexOf('TOOLS:')
    expect(tools).toBeGreaterThan(p.indexOf('registration, refunds'))
    expect(tools).toBeGreaterThan(p.indexOf('I will check with the team.'))
    expect(p.indexOf('registration, refunds')).toBeGreaterThan(-1)
  })
})
