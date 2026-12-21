import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { asksForNumberIn, shareButtonWanted, telegramReachInstruction } from './reach-instruction'

/**
 * Human-like AI plan, 1b item 3 (owner, 2026-12-13): Telegram asks too.
 * A Telegram customer has no phone number until they share it, so a good
 * lead could never be called. When they show real interest, the AI asks
 * once (trust first, as on Instagram) and the reply carries Telegram's own
 * "Share my number" button, which shares a number Telegram has verified.
 * Registrations are not withheld on Telegram: only the ask is added.
 */

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')

describe('the Telegram note', () => {
  it('asks once, with the button, when the ask is allowed', () => {
    const note = telegramReachInstruction({ ask: true })
    expect(note).toMatch(/Share my number/)
    expect(note).toMatch(/at most once/i)
  })

  it('says not to ask when it is not', () => {
    expect(telegramReachInstruction({ ask: false })).toMatch(/Do not ask for their phone number in this reply/)
    expect(telegramReachInstruction({ ask: false })).not.toMatch(/Share my number/)
  })
})

describe('the button goes with a reply that asks', () => {
  it.each([
    'Could you share your phone number? Just tap the button below.',
    'നിങ്ങളുടെ നമ്പർ തരാമോ? താഴെയുള്ള ബട്ടൺ അമർത്തൂ.',
  ])('asks: %s', (reply) => {
    expect(asksForNumberIn(reply)).toBe(true)
  })

  it('a reply that only mentions a number does not', () => {
    expect(asksForNumberIn('Our office number is 0484 2345678.')).toBe(false)
  })

  it('only on Telegram, only without a number, only when the ask was allowed', () => {
    const reply = 'Could you share your phone number? Tap the button below.'
    expect(shareButtonWanted({ channel: 'telegram', noNumber: true, numberAsk: true, reply })).toBe(true)
    expect(shareButtonWanted({ channel: 'whatsapp', noNumber: true, numberAsk: true, reply })).toBe(false)
    expect(shareButtonWanted({ channel: 'telegram', noNumber: false, numberAsk: true, reply })).toBe(false)
    expect(shareButtonWanted({ channel: 'telegram', noNumber: true, numberAsk: false, reply })).toBe(false)
    expect(shareButtonWanted({ channel: 'telegram', noNumber: true, numberAsk: true, reply: 'The fee is Rs 5000.' })).toBe(false)
  })
})

describe('wiring', () => {
  it('the turn adds the note for a Telegram contact with no number and says when the button is wanted', () => {
    const pipeline = read('src/lib/ai/customer-pipeline.ts')
    expect(pipeline).toMatch(/telegramReachInstruction\(\{ ask: args\.numberAsk \?\? true \}\)/)
    expect(pipeline).toMatch(/offerShareNumber: shareButtonWanted\(/)
  })

  it('auto-reply and the chatbot AI step send it, and the Telegram send attaches the button', () => {
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/askForNumber: turn\.offerShareNumber/)
    expect(read('src/lib/flows/engine.ts')).toMatch(/askForNumber: turn\.offerShareNumber/)
    expect(read('src/lib/flows/meta-send.ts')).toMatch(/telegramSend\(args, \{ text: args\.text, askForNumber: args\.askForNumber \}\)/)
  })
})
