import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Conversation-intelligence plan, S1 — one set of rules for both AI paths.
 *
 * The chatbot's AI step (engine.ts) builds its own prompt; the assistant's
 * own replies use buildCustomerSystemPrompt (customer-pipeline.ts). A rule
 * added to one has twice not reached the other: the long-list rule
 * (Hospital, 2026-12-14) and, with it, today's date, "UPCOMING" items, the
 * already-handed-over rule, the team-member rule and the customer fence.
 *
 * So: every named rule block the assistant's prompt pushes must also be
 * pushed by the chatbot step. A new block added to one and not the other
 * turns this red.
 */
const root = process.cwd()
const pipeline = fs.readFileSync(path.join(root, 'src/lib/ai/customer-pipeline.ts'), 'utf8')
const engine = fs.readFileSync(path.join(root, 'src/lib/flows/engine.ts'), 'utf8')

const builder = pipeline.slice(pipeline.indexOf('export async function buildCustomerSystemPrompt'))
const body = builder.slice(0, builder.indexOf('\n}\n'))

// stable.push(GROUNDING_RULES) / parts.push(AWAITING_HUMAN_RULES) …
const named = [...body.matchAll(/\b(?:stable|parts)\.push\(\s*([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1])

describe("the chatbot's AI step uses the assistant's rule blocks", () => {
  it('finds the named rule blocks in the assistant prompt', () => {
    for (const name of ['GROUNDING_RULES', 'LONG_LIST_RULES', 'TEAM_MEMBER_RULE', 'WHATSAPP_REPLY_STYLE', 'UPCOMING_RULES', 'AWAITING_HUMAN_RULES', 'UNASKED_PROMISE_RULE']) {
      expect(named).toContain(name)
    }
  })

  it.each([...new Set(named)])('chatbot step pushes %s too', (name) => {
    expect(engine).toMatch(new RegExp(`promptParts\\.push\\([^;]*\\b${name}\\b`))
  })

  it('fences the customer details and states today in the business zone', () => {
    expect(engine).toMatch(/fenceCustomerContext\(customerContext\)/)
    expect(engine).toMatch(/businessNowBlock\(/)
  })

  it("tells the chatbot step when a thread is waiting for a person", () => {
    expect(engine).toMatch(/status === "pending"/)
  })
})
