import { describe, it, expect } from 'vitest'
import { WHATSAPP_REPLY_STYLE } from '@/lib/whatsapp/markdown-to-whatsapp'
import { DEFAULT_REPLY_FORMAT, parseReplyFormat, replyFormatBlock } from './reply-format'

describe('parseReplyFormat', () => {
  it('gives defaults for empty or broken input', () => {
    expect(parseReplyFormat(null)).toEqual(DEFAULT_REPLY_FORMAT)
    expect(parseReplyFormat('x')).toEqual(DEFAULT_REPLY_FORMAT)
    expect(parseReplyFormat({ length: 'huge', tone: 1, emoji: {} })).toEqual(DEFAULT_REPLY_FORMAT)
  })

  it('keeps allowed values', () => {
    expect(parseReplyFormat({ length: 'detailed', tone: 'formal', emoji: 'none' })).toEqual({
      length: 'detailed',
      tone: 'formal',
      emoji: 'none',
    })
  })
})

describe('replyFormatBlock', () => {
  it('is exactly the old block when nothing is set, so replies do not change', () => {
    expect(replyFormatBlock(DEFAULT_REPLY_FORMAT)).toBe(WHATSAPP_REPLY_STYLE)
  })

  it('short asks for one or two sentences and drops the default length line', () => {
    const b = replyFormatBlock({ ...DEFAULT_REPLY_FORMAT, length: 'short' })
    expect(b).toMatch(/one or two sentences/i)
    expect(b).not.toMatch(/Two or three sentences is usually enough/)
  })

  it('detailed allows a fuller answer but still a chat message', () => {
    const b = replyFormatBlock({ ...DEFAULT_REPLY_FORMAT, length: 'detailed' })
    expect(b).toMatch(/fuller answer/i)
    expect(b).not.toMatch(/Two or three sentences is usually enough/)
  })

  it('formal tone and no emoji add their lines; other rules stay', () => {
    const b = replyFormatBlock({ length: 'normal', tone: 'formal', emoji: 'none' })
    expect(b).toMatch(/respectful/i)
    expect(b).toMatch(/no emoji/i)
    expect(b).toMatch(/at most one question per message/)
  })

  it('friendly tone and few emoji add their lines', () => {
    const b = replyFormatBlock({ length: 'normal', tone: 'friendly', emoji: 'few' })
    expect(b).toMatch(/warm/i)
    expect(b).toMatch(/one emoji/i)
  })
})
