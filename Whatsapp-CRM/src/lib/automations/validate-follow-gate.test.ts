import { describe, expect, it } from 'vitest'
import { validateStepsForActivation, validateTriggerForActivation } from './validate'

/**
 * Activation rules for the follow gate and per-post comment triggers: a
 * broken gate must be refused at save time with a plain message, not fail
 * on a customer's comment later.
 */

const gate = (over: Record<string, unknown> = {}) => ({
  step_type: 'follow_gate',
  step_config: {
    card_text: 'Thanks! Tap below to get the brochure.',
    content: { kind: 'link', url: 'https://example.com/b.pdf' },
    require_follow: true,
    expire_hours: 72,
    ...over,
  },
})
const comment = { triggerType: 'comment_keyword_match' }

describe('follow_gate step', () => {
  it('a complete gate on a comment trigger is accepted', () => {
    expect(validateStepsForActivation([gate()], comment)).toEqual([])
    expect(validateStepsForActivation([gate({ content: { kind: 'text', text: 'Code WELCOME10' } })], comment)).toEqual([])
    expect(validateStepsForActivation([gate({ content: { kind: 'file', file_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } })], comment)).toEqual([])
  })
  it('works only with a comment trigger', () => {
    const issues = validateStepsForActivation([gate()], { triggerType: 'keyword_match' })
    expect(issues.map((i) => i.message).join(' ')).toMatch(/comment/i)
  })
  it('needs card text and deliverable content', () => {
    expect(validateStepsForActivation([gate({ card_text: '' })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ content: { kind: 'link', url: 'http://x.example' } })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ content: { kind: 'link', url: 'javascript:alert(1)' } })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ content: { kind: 'file', file_id: '../x' } })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ content: { kind: 'video' } })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ content: null })], comment).length).toBeGreaterThan(0)
  })
  it('checks lengths and expiry range', () => {
    expect(validateStepsForActivation([gate({ card_text: 'x'.repeat(641) })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ button_label: 'x'.repeat(21) })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ expire_hours: 0 })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ expire_hours: 721 })], comment).length).toBeGreaterThan(0)
    expect(validateStepsForActivation([gate({ require_follow: 'yes' })], comment).length).toBeGreaterThan(0)
  })
  it('one gate per automation, and never beside a Send message (both use the one private reply)', () => {
    expect(validateStepsForActivation([gate(), gate()], comment).length).toBeGreaterThan(0)
    const withSend = validateStepsForActivation([{ step_type: 'send_message', step_config: { text: 'hi' } }, gate()], comment)
    expect(withSend.map((i) => i.message).join(' ')).toMatch(/private reply/i)
    const inBranch = validateStepsForActivation([
      { step_type: 'condition', step_config: { subject: 'message_content', operand: 'x' }, branches: { yes: [gate()], no: [{ step_type: 'send_message', step_config: { text: 'hi' } }] } },
    ], comment)
    expect(inBranch.length).toBeGreaterThan(0)
  })
  it('older callers without a trigger keep working for other steps', () => {
    expect(validateStepsForActivation([{ step_type: 'send_message', step_config: { text: 'hi' } }])).toEqual([])
  })
})

describe('comment trigger: chosen posts', () => {
  const base = { keywords: ['link'], match_type: 'contains' }
  it('no posts = every post', () => expect(validateTriggerForActivation('comment_keyword_match', base)).toEqual([]))
  it('accepts Instagram and Facebook post ids', () => {
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_ids: ['17912345678901234', '1029_5566'] })).toEqual([])
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_id: '17912345678901234' })).toEqual([])
  })
  it('refuses junk ids and over-long lists', () => {
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_ids: ['abc'] }).length).toBeGreaterThan(0)
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_ids: 'notalist' }).length).toBeGreaterThan(0)
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_ids: Array.from({ length: 51 }, (_, i) => String(i + 1)) }).length).toBeGreaterThan(0)
    expect(validateTriggerForActivation('comment_keyword_match', { ...base, media_id: '../x' }).length).toBeGreaterThan(0)
  })
})
