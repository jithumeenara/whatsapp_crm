import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The business's reply length / tone / emoji (reply-format.ts) must reach
 * the chatbot's AI step as well as the assistant's own replies, right
 * after the usual format block, and must never break the step when the
 * setting cannot be read.
 */
const engine = fs.readFileSync(path.join(process.cwd(), 'src/lib/flows/engine.ts'), 'utf8')

// Since the rebuild's phase 1 the chatbot step builds no prompt of its own:
// it runs the assistant's turn (runCustomerTurn), whose prompt is checked here.
const pipeline = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/customer-pipeline.ts'), 'utf8')

describe("the chatbot's AI step uses the business's reply format", () => {
  it('pushes the chosen format right after WHATSAPP_REPLY_STYLE', () => {
    expect(engine).toMatch(/await runCustomerTurn\(\{/)
    const style = pipeline.indexOf('stable.push(WHATSAPP_REPLY_STYLE)')
    const chosen = pipeline.indexOf('replyFormatBlock(', style)
    expect(style).toBeGreaterThan(0)
    expect(chosen).toBeGreaterThan(style)
    expect(chosen - style).toBeLessThan(400)
  })

  it('reads the setting with a fallback, so a failed read changes nothing', () => {
    expect(pipeline).toMatch(/replyFormatFor\(args\.accountId\)\.catch\(\(\) => DEFAULT_REPLY_FORMAT\)/)
  })
})
