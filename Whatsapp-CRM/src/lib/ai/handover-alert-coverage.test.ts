import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

/**
 * Owner rule: whenever a customer is told a colleague / the team will be in
 * touch — any channel, the assistant or a chatbot — the team is alerted on
 * the WhatsApp alert numbers and/or Telegram. No silent path.
 *
 * Every place that hands a conversation over or tells the customer a
 * person will follow up, and how each one alerts:
 *
 *  handOver()              src/lib/ai/auto-reply.ts       alerts itself (alertHandover)
 *    ← auto-reply: budget used up, turn limit, could not write a reply,
 *      low confidence / unsupported details / safety, model asked for a person
 *    ← registration-draft toTeam, webchat "Talk to a person"
 *  executeHandoff()        src/lib/flows/engine.ts        alerts itself
 *    ← chatbot handoff node, ai_reply low confidence / unsupported /
 *      safety / budget / action token / generation failed, "agent" escape
 *  fallback handoff        src/lib/flows/engine.ts        alerts (fallback_exhausted)
 *  answerConsent "Yes"     src/lib/ai/handover-consent.ts sendHandoffAlert
 *  askForCallbackTime()    src/lib/agents/ask-callback.ts alerts (callback_promised)
 *  any reply that promises a colleague (promise-person.ts):
 *    auto-reply afterReply, chatbot ai_reply                alertHandover(promised_contact)
 *
 * tellHandover() (team-hours.ts) only words the line; every caller hands
 * over right after it. A new caller of any of these must be added here,
 * after checking it alerts.
 */

const ROOT = join(__dirname, '..', '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

/** The text of a top-level function, from its declaration to the next one. */
function body(src: string, signature: string): string {
  const start = src.indexOf(signature)
  if (start < 0) throw new Error(`not found: ${signature}`)
  const next = src.slice(start + signature.length).search(/\n(?:export )?(?:async )?function /)
  return next < 0 ? src.slice(start) : src.slice(start, start + signature.length + next)
}

/** Files (outside tests) with a line calling `call` that is not a comment. */
function callers(call: string): string[] {
  const out = execFileSync('git', ['grep', '-n', '-F', call, '--', 'src/lib', 'src/app', ':!*.test.ts', ':!*.test.tsx'], { cwd: ROOT, encoding: 'utf8' })
  const files = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const m = /^([^:]+):\d+:(.*)$/.exec(line)
    if (!m || /^\s*(?:\/\/|\*)/.test(m[2])) continue
    files.add(m[1])
  }
  return [...files].sort()
}

describe('every handover alerts the team', () => {
  it('handOver() alerts', () => {
    expect(body(read('src/lib/ai/auto-reply.ts'), 'export async function handOver(')).toContain('alertHandover(')
  })

  it("the chatbot engine's executeHandoff() and fallback handoff alert", () => {
    const engine = read('src/lib/flows/engine.ts')
    expect(body(engine, 'async function executeHandoff(')).toContain('alertHandover(')
    const fallback = engine.slice(engine.indexOf('if (action.type === "handoff")'))
    expect(fallback.slice(0, 900)).toContain('reason: "fallback_exhausted" })')
    expect(fallback.slice(0, 900)).toContain('alertHandover(')
  })

  it('a "Yes" to "shall I connect you?" alerts', () => {
    expect(body(read('src/lib/ai/handover-consent.ts'), 'export async function answerConsent(')).toContain('sendHandoffAlert(')
  })

  it('offering a call back alerts', () => {
    expect(body(read('src/lib/agents/ask-callback.ts'), 'export async function askForCallbackTime(')).toContain('alertHandover(')
  })

  it('a reply promising a colleague alerts, in auto-reply and the chatbot', () => {
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/promisesPerson\(reply\)[\s\S]{0,200}alertHandover\(/)
    expect(read('src/lib/flows/engine.ts')).toMatch(/promisesPerson\(reply\)[\s\S]{0,300}alertHandover\(/)
  })

  it('no handover path exists that is not listed above', { timeout: 60_000 }, () => {
    const allowed: Record<string, string[]> = {
      'handOver(': ['src/lib/ai/auto-reply.ts', 'src/lib/ai/registration-draft.ts', 'src/lib/webchat/inbound.ts'],
      'executeHandoff(': ['src/lib/flows/engine.ts'],
      'tellHandover(': ['src/lib/ai/auto-reply.ts', 'src/lib/ai/team-hours.ts', 'src/lib/flows/engine.ts', 'src/lib/webchat/inbound.ts'],
      'askForCallbackTime(': ['src/lib/agents/ask-callback.ts', 'src/lib/agents/advance-offers.ts', 'src/lib/ai/handover-consent.ts', 'src/lib/ai/team-hours.ts'],
    }
    for (const call of Object.keys(allowed)) {
      expect(callers(call), call).toEqual([...allowed[call]].sort())
    }
  })
})
