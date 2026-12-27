/**
 * Bug (live test, SP Fort, 27 Dec 2026, 4:57 pm, after ae8318c7): the
 * reply promised "our representative will contact you" with no "when?".
 * The plan check caught it and wrote the reply again, but the second
 * draft was kept only if it had no breach at all. A second draft that
 * fixed some breaches and added none was thrown away and the worse first
 * one was sent. The style check already keeps a draft with fewer issues;
 * the plan check now does the same. Nothing records why a rewrite was
 * dropped, so a log line says so (no customer words).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { betterRewrite } from './turn-act'
import type { StoredPlan } from './turn-practice'

const plan = { mode: 'act', action: 'answer', rule: 'default', ask: null, step: null, first: null } as unknown as StoredPlan
const earlier = ['Sorry for the wait, the OP is at 9.']

// Breaches: repeat_apology, too_many_questions, no_time_question.
const FIRST = 'Sorry, our team will contact you about the price. Would you like to book? Shall I send the list?'

describe('a rewrite with fewer plan breaches is kept', () => {
  it('keeps a second draft that fixed some breaches and added none', () => {
    const second = 'Our team will contact you about the price. When is a good time to call you? Shall I send the list?'
    expect(betterRewrite(second, FIRST, plan, earlier)).toBe(true)
  })

  it('drops a second draft that brings a new breach', () => {
    const second = 'Our team will contact you. You are testing us, I think. When is a good time to call you?'
    expect(betterRewrite(second, FIRST, plan, earlier)).toBe(false)
  })

  it('drops a second draft that is no better', () => {
    expect(betterRewrite(FIRST, FIRST, plan, earlier)).toBe(false)
  })

  // Review: noNewBreach compared only the first breach, so a kept draft with
  // one breach let a claim rewrite add a second one.
  it('the claim rewrite may not add a second breach behind the first', async () => {
    const { noNewBreach } = await import('./turn-act')
    const kept = 'It is at 9. Would you like to book? Shall I send the list?'
    const worse = 'You are testing us. It is at 9. Would you like to book? Shall I send the list?'
    expect(noNewBreach(worse, kept, plan, [])).toBe(false)
  })

  it('the plan rewrite may not bring back a style problem the style check removed', () => {
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/styleIssues\(second, styleCtx\)\.length <= styleIssues\(reply, styleCtx\)\.length/)
  })

  it('the pipeline uses it, and says why a rewrite was not kept', () => {
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/betterRewrite\(second, reply, turnPlan, earlierReplies\)/)
    expect(src).toMatch(/\[turn-act\] rewrite not kept/)
  })
})
