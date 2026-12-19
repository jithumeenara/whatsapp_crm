import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Bug that came back a second time (Hospital, live, 2026-12-14): "ഓർത്തോ
 * ഡോക്ടർമാർ ആരൊക്കെ" answered by a chatbot's AI step listed ten doctors and
 * never asked "would you like the timings, or more about one of them?".
 * e24f9a5 gave the long-list rule to the assistant's own prompt only
 * (customer-pipeline.ts); the chatbot flow's ai_reply step builds its own
 * prompt and was left without it. Same rule, any business.
 */
const engine = fs.readFileSync(path.join(process.cwd(), 'src/lib/flows/engine.ts'), 'utf8')

describe("the chatbot's AI step gets the long-list rule", () => {
  it('imports LONG_LIST_RULES from list-grounding', () => {
    expect(engine).toMatch(/import \{[^}]*\bLONG_LIST_RULES\b[^}]*\} from "@\/lib\/ai\/list-grounding"/)
  })

  it('adds it to the prompt when knowledge was found, beside the grounding rules', () => {
    const at = engine.indexOf('promptParts.push(GROUNDING_RULES)')
    expect(at).toBeGreaterThan(-1)
    const near = engine.slice(at, at + 400)
    expect(near).toMatch(/if \(knowledgeBlock\) promptParts\.push\(LONG_LIST_RULES\)/)
  })
})
