import { describe, it, expect } from 'vitest'
import { DEFAULT_REPLY_FORMAT, parseReplyFormat, replyFormatBlock } from './reply-format'

describe('parseReplyFormat', () => {
  it('gives defaults for empty or broken input', () => {
    expect(parseReplyFormat(null)).toEqual(DEFAULT_REPLY_FORMAT)
    expect(parseReplyFormat('x')).toEqual(DEFAULT_REPLY_FORMAT)
    expect(parseReplyFormat([])).toEqual(DEFAULT_REPLY_FORMAT)
    expect(parseReplyFormat({ length: 'huge', tone: 1, emoji: {} })).toEqual(DEFAULT_REPLY_FORMAT)
  })

  it('keeps allowed values and ignores other keys in the shared column', () => {
    expect(parseReplyFormat({ length: 'detailed', tone: 'formal', emoji: 'none', checks: 'act' })).toEqual({
      length: 'detailed',
      tone: 'formal',
      emoji: 'none',
    })
  })
})

describe('replyFormatBlock', () => {
  it('adds nothing when nothing is chosen, so replies do not change', () => {
    expect(replyFormatBlock(DEFAULT_REPLY_FORMAT)).toBeNull()
  })

  it('short asks for one or two sentences, and says it wins over the general rule', () => {
    const b = replyFormatBlock({ ...DEFAULT_REPLY_FORMAT, length: 'short' })!
    expect(b).toMatch(/over the general length rule/)
    expect(b).toMatch(/one or two sentences/i)
  })

  it('detailed allows a fuller answer but still a chat message', () => {
    expect(replyFormatBlock({ ...DEFAULT_REPLY_FORMAT, length: 'detailed' })).toMatch(/fuller answer/i)
  })

  it('formal tone and no emoji add their lines only', () => {
    const b = replyFormatBlock({ length: 'normal', tone: 'formal', emoji: 'none' })!
    expect(b).toMatch(/respectful/i)
    expect(b).toMatch(/no emoji/i)
    expect(b).not.toMatch(/Length:/)
  })

  it('friendly tone and few emoji add their lines', () => {
    const b = replyFormatBlock({ length: 'normal', tone: 'friendly', emoji: 'few' })!
    expect(b).toMatch(/warm/i)
    expect(b).toMatch(/at most one per message/i)
  })
})
