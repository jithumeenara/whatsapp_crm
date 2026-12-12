import { describe, expect, it } from 'vitest'
import { autoReplyLogLine } from './auto-reply-log'

/**
 * Human-like AI plan, part 1 (2026-12-12): Instagram and Messenger threw away
 * the reason the assistant did not reply, so "why no answer on Instagram?"
 * had no answer. Every channel logs the same line, with the channel named
 * and the same plain hint WhatsApp gives.
 */
describe('autoReplyLogLine', () => {
  it('a reply is logged as info, with the channel', () => {
    expect(autoReplyLogLine('instagram', 'c1', 'replied')).toEqual({ level: 'log', text: '[ai-auto-reply] instagram: replied on c1' })
  })

  it('a skip is a warning with its plain reason', () => {
    const out = autoReplyLogLine('facebook', 'c2', 'skipped_channel')
    expect(out.level).toBe('warn')
    expect(out.text).toContain('[ai-auto-reply] facebook: no reply sent on c2: skipped_channel')
    expect(out.text).toMatch(/not in the auto-reply channel list/)
  })

  it('handed over and asked-to-confirm count as answered', () => {
    expect(autoReplyLogLine('telegram', 'c3', 'handed_off').level).toBe('log')
    expect(autoReplyLogLine('whatsapp', 'c3', 'asked_to_confirm').level).toBe('log')
  })

  it('an unknown outcome is still logged, without a hint', () => {
    expect(autoReplyLogLine('website', 'c4', 'skipped_something_new')).toEqual({
      level: 'warn',
      text: '[ai-auto-reply] website: no reply sent on c4: skipped_something_new',
    })
  })
})
