import { describe, expect, it } from 'vitest'
import {
  greetingBlock,
  isNewSession,
  parseStyleSettings,
  partOfDay,
  styleCorrection,
  styleIssues,
} from './reply-style'

// Conversation-intelligence plan, S3 (with human-like plan part 2). Replies
// that read like a person: answer first, at most one question, the
// customer's own script, and a greeting only when a conversation (or a
// day) begins — in the business's time zone, never the server's.

const KOLKATA = 'Asia/Kolkata'
// 2026-12-19 is a Saturday. 14:50 UTC = 20:20 in Kolkata.
const at = (iso: string) => new Date(iso)

describe('parseStyleSettings', () => {
  it('checks are off unless a known mode is set', () => {
    expect(parseStyleSettings(null).checks).toBe('off')
    expect(parseStyleSettings({ checks: 'act' }).checks).toBe('act')
    expect(parseStyleSettings({ checks: 'observe' }).checks).toBe('observe')
    expect(parseStyleSettings({ checks: 'yes' }).checks).toBe('off')
  })
})

describe('partOfDay — in the business zone', () => {
  it.each([
    ['2026-12-19T02:00:00Z', 'morning'], // 07:30 IST
    ['2026-12-19T08:00:00Z', 'afternoon'], // 13:30 IST
    ['2026-12-19T14:50:00Z', 'evening'], // 20:20 IST
    ['2026-12-19T18:00:00Z', 'night'], // 23:30 IST
  ])('%s is %s in Kolkata', (iso, part) => {
    expect(partOfDay(at(iso), KOLKATA)).toBe(part)
  })

  it('the same moment is morning in New York', () => {
    expect(partOfDay(at('2026-12-19T14:50:00Z'), 'America/New_York')).toBe('morning')
  })
})

describe('isNewSession', () => {
  const now = at('2026-12-19T14:50:00Z')
  it('the first message of a conversation starts one', () => {
    expect(isNewSession(null, now, KOLKATA)).toBe(true)
  })
  it('ten minutes later does not', () => {
    expect(isNewSession(at('2026-12-19T14:40:00Z'), now, KOLKATA)).toBe(false)
  })
  it('six hours of silence does', () => {
    expect(isNewSession(at('2026-12-19T08:30:00Z'), now, KOLKATA)).toBe(true)
  })
  it('a new day in the business zone does, even after a short gap', () => {
    // 23:50 IST on the 18th, then 00:20 IST on the 19th.
    expect(isNewSession(at('2026-12-18T18:20:00Z'), at('2026-12-18T18:50:00Z'), KOLKATA)).toBe(true)
  })
})

describe('greetingBlock', () => {
  it('a new session greets once, for the time of day, in their language', () => {
    const b = greetingBlock({ newSession: true, part: 'evening' })
    expect(b).toMatch(/evening/)
    expect(b).toMatch(/their language/i)
  })
  it('late at night it does not say good morning or good night', () => {
    expect(greetingBlock({ newSession: true, part: 'night' })).toMatch(/not .*good night/i)
  })
  it('mid-conversation it says not to greet again', () => {
    expect(greetingBlock({ newSession: false, part: 'evening' })).toMatch(/do not greet/i)
  })
})

describe('styleIssues — checked in code after the reply is written', () => {
  const base = { customerMessage: 'What are the timings?', newSession: false }

  it('a reply with one question is fine', () => {
    expect(styleIssues('We are open 9 to 5. Would you like to book?', base)).toEqual([])
  })

  it('two questions in one reply', () => {
    expect(styleIssues('What is your name? And which day suits you?', base)).toContain('many_questions')
  })

  it('a reply in English to a customer who wrote Malayalam script', () => {
    const issues = styleIssues('General Medicine is the right department. Would you like to book?', {
      customerMessage: 'എനിക്ക് നല്ല തലവേദന ഉണ്ട്',
      newSession: false,
    })
    expect(issues).toContain('wrong_script')
  })

  it('Malayalam with an English department name is still Malayalam', () => {
    const issues = styleIssues('ജനറൽ മെഡിസിൻ (General Medicine) വിഭാഗത്തിലെ ഡോക്ടറെ കാണുന്നതാണ് നല്ലത്.', {
      customerMessage: 'എനിക്ക് നല്ല തലവേദന ഉണ്ട്',
      newSession: false,
    })
    expect(issues).not.toContain('wrong_script')
  })

  it('a Manglish customer may get Manglish (Latin letters)', () => {
    expect(styleIssues('Sheri, naale 10 manikku varamo?', { customerMessage: 'ente peru Anu, naale varan pattumo', newSession: false })).toEqual([])
  })

  it.each(['Hello! We are open 9 to 5.', 'നമസ്കാരം! ഞങ്ങൾ 9 മുതൽ 5 വരെ തുറന്നിരിക്കും.', 'Good evening, the fee is 500.'])(
    'greeting again mid-conversation: %s',
    (reply) => {
      expect(styleIssues(reply, base)).toContain('greeted_again')
    },
  )

  it('a greeting in a new session is right', () => {
    expect(styleIssues('Good evening! We are open 9 to 5.', { ...base, newSession: true })).toEqual([])
  })

  it('the correction names each problem', () => {
    const c = styleCorrection(['many_questions', 'wrong_script', 'greeted_again'])
    expect(c).toMatch(/one question/i)
    expect(c).toMatch(/script/i)
    expect(c).toMatch(/greet/i)
  })
})
