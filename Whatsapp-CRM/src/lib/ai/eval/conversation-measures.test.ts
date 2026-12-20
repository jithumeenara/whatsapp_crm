import { describe, expect, it } from 'vitest'
import { conversationMeasures } from './conversation-measures'
import { readReplyChecks, replyChecksFor } from '../reply-checks'
import { REASON_HEADLINES_LIST } from '../handoff-context'

const headline = REASON_HEADLINES_LIST[0]

describe('replyChecksFor', () => {
  it('records nothing when neither check ran', () => {
    expect(replyChecksFor({ memoryUsed: false, askedAgain: [], stillAsked: false, styleFound: [], styleLeft: false })).toBeUndefined()
  })
  it('records what was caught and what was left', () => {
    expect(replyChecksFor({ memoryUsed: true, askedAgain: ['name'], stillAsked: false, styleFound: ['many_questions'], styleLeft: true })).toEqual({
      memory: true,
      asked_again: ['name'],
      still_asked: false,
      style: ['many_questions'],
      style_left: true,
    })
  })
  it('reads back only well-formed values', () => {
    expect(readReplyChecks('x')).toBeNull()
    expect(readReplyChecks({ memory: 'yes', asked_again: [1, 'phone'] })).toEqual({
      memory: false,
      asked_again: ['phone'],
      still_asked: false,
      style: [],
      style_left: false,
    })
  })
})

describe('conversationMeasures', () => {
  it('counts the repeat rate over replies that had memory', () => {
    const m = conversationMeasures({
      metas: [
        { checks: { memory: true, asked_again: ['name'], still_asked: false, style: [], style_left: false } },
        { checks: { memory: true, asked_again: ['name', 'phone'], still_asked: true, style: [], style_left: false } },
        { checks: { memory: true, asked_again: [], still_asked: false, style: ['many_questions'], style_left: false } },
        { checks: { memory: true, asked_again: [], still_asked: false, style: [], style_left: false } },
        { checks: { memory: false, asked_again: [], still_asked: false, style: ['wrong_script'], style_left: true } },
        { retrieval: 'none' }, // older reply, no checks
        null,
      ],
      notes: [],
      stages: [],
    })
    expect(m.memory_replies).toBe(4)
    expect(m.asked_again).toBe(2)
    expect(m.still_asked).toBe(1)
    expect(m.repeat_rate).toBe(25)
    expect(m.style_checked).toBe(5)
    expect(m.style_found).toBe(2)
    expect(m.style_left).toBe(1)
    expect(m.asked_again_items[0]).toEqual({ text: 'name', count: 2 })
  })

  it('no data gives nulls, not zero percent', () => {
    const m = conversationMeasures({ metas: [], notes: [], stages: [] })
    expect(m.repeat_rate).toBeNull()
    expect(m.handover_complete).toBeNull()
    expect(m.stages.every((s) => s.count === 0)).toBe(true)
  })

  it('counts hand-over notes that carried what was known; other system messages ignored', () => {
    const m = conversationMeasures({
      metas: [],
      notes: [`${headline}\nThey asked: x\n\nWhat we already know (do not ask again):\n- Name: A`, `${headline}\nThey asked: y`, 'Conversation assigned to Ravi', null],
      stages: [],
    })
    expect(m.handover_notes).toBe(2)
    expect(m.handover_with_known).toBe(1)
    expect(m.handover_complete).toBe(50)
  })

  it('counts stages, skipping bad rows', () => {
    const m = conversationMeasures({
      metas: [],
      notes: [],
      stages: [{ stage: 'hot' }, { stage: 'hot' }, { stage: 'enquiry' }, { stage: 'boiling' }, 'x'],
    })
    expect(m.stages.find((s) => s.stage === 'hot')?.count).toBe(2)
    expect(m.stages.find((s) => s.stage === 'enquiry')?.count).toBe(1)
    expect(m.stages.reduce((n, s) => n + s.count, 0)).toBe(3)
  })
})
