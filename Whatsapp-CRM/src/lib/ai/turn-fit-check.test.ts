/**
 * SP Fort, 2026-12-27: a diabetic with a wound that will not heal was given
 * three departments in turn, then "book Neurology" was booked without a
 * word, and the assistant apologised again and again and said the customer
 * was "testing us". For every business:
 *  A. a request that does not fit what they said earlier is checked once;
 *  B. stay with the one option already suggested;
 *  C. apologise at most once, never remark on being tested.
 */
import { describe, expect, it } from 'vitest'
import { normalizeUnderstanding, type Understanding } from './turn-understand'
import { decideReply, PLAN_LABEL } from './turn-decide'
import { planBreaches, planCorrection, planPromptBlock } from './turn-act'
import { readStoredPlan, type StoredPlan } from './turn-practice'

const read = (over: Partial<Understanding> = {}): Understanding => ({
  want: 'book neurology', intent: 'wants_action', emotion: 'calm', redFlag: false, wantsPerson: false, tables: [], lookFor: '', ...over,
})
const ctx = { emergencyByCode: false, awaitingHuman: false, nextStep: null }
const stored = (over: Partial<StoredPlan>): StoredPlan => ({
  mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null, intent: 'question', emotion: 'calm',
  red_flag: false, wants_person: false, tables: [], want: '', ms: 1, ...over,
})

describe('A. understand notices a request that does not fit', () => {
  it('keeps the flag and a short note of what they said earlier', () => {
    expect(normalizeUnderstanding({ doesnt_fit: true, fit_note: 'diabetes and a wound that will not heal' }, [])).toMatchObject({
      doesntFit: true,
      fitNote: 'diabetes and a wound that will not heal',
    })
  })

  it('adds nothing when it fits, so older readings look the same', () => {
    const u = normalizeUnderstanding({ doesnt_fit: false, fit_note: 'x' }, [])
    expect(u).not.toHaveProperty('doesntFit')
    expect(u).not.toHaveProperty('fitNote')
  })
})

describe('A. decide checks it once', () => {
  it('a request that does not fit gets a check, carrying what they said', () => {
    const plan = decideReply(read({ doesntFit: true, fitNote: 'diabetes and a wound' }), ctx)
    expect(plan).toMatchObject({ action: 'check_fit', rule: 'doesnt_fit', ask: 'diabetes and a wound' })
    expect(PLAN_LABEL.check_fit).toBeTruthy()
  })

  it('never over an emergency, a waiting person, a request for a person, anger or goodbye', () => {
    const u = read({ doesntFit: true, fitNote: 'n' })
    expect(decideReply({ ...u, redFlag: true }, ctx).action).toBe('emergency')
    expect(decideReply(u, { ...ctx, awaitingHuman: true }).action).toBe('answer')
    expect(decideReply({ ...u, wantsPerson: true }, ctx).action).toBe('offer_person')
    expect(decideReply({ ...u, emotion: 'angry' }, ctx).action).toBe('calm_and_offer_person')
    expect(decideReply({ ...u, intent: 'thanks_or_bye' }, ctx).action).toBe('close')
  })
})

describe('A. the reply asks, and does not book yet', () => {
  it('tells the model to ask once and not to book', () => {
    const block = planPromptBlock(stored({ action: 'check_fit', rule: 'doesnt_fit', ask: 'diabetes and a wound' }))
    expect(block).toContain('"diabetes and a wound"')
    expect(block).toMatch(/do not book/i)
  })

  it('a check that asks nothing is written again', () => {
    const plan = stored({ action: 'check_fit', rule: 'doesnt_fit', ask: 'n' })
    expect(planBreaches('Booked with Neurology for tomorrow.', plan)).toEqual(['no_fit_question'])
    expect(planBreaches('Is Neurology for something else? For the wound, Diabetology fits better.', plan)).toEqual([])
    expect(planCorrection(['no_fit_question'])).toMatch(/question/i)
  })

  it('is read back from what was stored', () => {
    expect(readStoredPlan(stored({ action: 'check_fit', rule: 'doesnt_fit' }))).toMatchObject({ action: 'check_fit', rule: 'doesnt_fit' })
  })
})

describe('B. stay with the one option already suggested', () => {
  it('is said for every answering plan', () => {
    for (const action of ['answer', 'answer_and_ask', 'offer_step'] as const) {
      expect(planPromptBlock(stored({ action })), action).toMatch(/stay with it/i)
    }
  })
})

describe('C. apologise once, never remark on being tested', () => {
  const plan = stored({})
  it('an apology when an earlier reply already apologised is written again', () => {
    expect(planBreaches('ക്ഷമിക്കണം, Diabetology ആണ് നല്ലത്.', plan, ['ക്ഷമിക്കണം, ഞാൻ തെറ്റിച്ചു.'])).toEqual(['repeat_apology'])
    expect(planBreaches('Sorry, the clinic opens at 9.', plan, ['Sorry for the wait.'])).toEqual(['repeat_apology'])
  })

  it('the first apology is fine', () => {
    expect(planBreaches('ക്ഷമിക്കണം, Diabetology ആണ് നല്ലത്.', plan, ['Hello! How can I help?'])).toEqual([])
    expect(planBreaches('Sorry, the clinic opens at 9.', plan)).toEqual([])
  })

  it('remarking that they are testing is written again', () => {
    expect(planBreaches('താങ്കൾ ഞങ്ങളെ പരീക്ഷിച്ചതാണെന്ന് മനസ്സിലായി.', plan)).toEqual(['mentions_test'])
    expect(planBreaches('I see you were testing us.', plan)).toEqual(['mentions_test'])
  })

  it('ordinary words about tests and exams are not that', () => {
    expect(planBreaches('ടെസ്റ്റ് ചെയ്തതിന്റെ ഫലം നാളെ കിട്ടും.', plan)).toEqual([])
    expect(planBreaches('The blood test takes one day. The exam is in May.', plan)).toEqual([])
    expect(planBreaches('ഇത് പരീക്ഷിച്ചു നോക്കാം.', plan)).toEqual([])
  })

  it('the corrections say what to change', () => {
    expect(planCorrection(['repeat_apology'])).toMatch(/apolog/i)
    expect(planCorrection(['mentions_test'])).toMatch(/test/i)
  })

  it('the prompt says it for every plan but an emergency', () => {
    expect(planPromptBlock(stored({ action: 'answer' }))).toMatch(/apologise at most once/i)
    expect(planPromptBlock(stored({ action: 'emergency' }))).not.toMatch(/apologise at most once/i)
  })
})

describe('wiring', () => {
  it('every plan check in the pipeline sees the earlier replies', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8')
    // The plan check and its retry use planBreaches; the claim rewrite uses noNewBreach.
    const calls = [...(src.match(/planBreaches\([^)]*\)/g) ?? []), ...(src.match(/noNewBreach\([^)]*\)/g) ?? [])]
    expect(calls.length).toBeGreaterThanOrEqual(3)
    for (const c of calls) expect(c, c).toContain('earlierReplies')
  })
})

describe('review fixes', () => {
  it('HIGH: a turn that already booked, saved or scheduled is never rewritten into a question', async () => {
    const { changedSomething } = await import('./turn-act')
    expect(changedSomething(['book_appointment'])).toBe(true)
    expect(changedSomething(['search_records', 'submit_registration'])).toBe(true)
    expect(changedSomething(['some_new_tool'])).toBe(true) // unknown counts as a change, to be safe
    expect(changedSomething(['search_records', 'check_availability', 'my_appointments'])).toBe(false)
    expect(changedSomething([])).toBe(false)
  })

  it('HIGH: the pipeline skips the plan rewrite when something was changed', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(src).toMatch(/const planFound =[^\n]*!changedSomething\(generated\.toolsUsed\)/)
  })

  it('MEDIUM: once a check was asked with On, it is not asked again in this chat', () => {
    const u = read({ doesntFit: true, fitNote: 'n' })
    expect(decideReply(u, { ...ctx, fitChecked: true }).action).not.toBe('check_fit')
  })

  it('MEDIUM: history marks the reply that asked the check (On only)', async () => {
    const { historyTurns } = await import('./history')
    const meta = (mode: string) => ({ plan: { mode, understood: true, action: 'check_fit', rule: 'doesnt_fit' } })
    const turns = historyTurns([
      { sender_type: 'customer', content_text: 'book neurology' },
      { sender_type: 'bot', bot_source: 'ai_auto_reply', content_text: 'Is it for the wound?', ai_meta: meta('act') },
      { sender_type: 'bot', bot_source: 'ai_auto_reply', content_text: 'Practice only', ai_meta: meta('observe') },
    ])
    expect(turns[1]).toMatchObject({ checkedFit: true })
    expect(turns[2]).not.toHaveProperty('checkedFit')
    expect(turns[0]).not.toHaveProperty('checkedFit')
  })

  it('MEDIUM: Hinglish "test me" (= in the test) and ordinary test talk are not remarks about testing', () => {
    const plan = stored({})
    for (const t of ['Aapke blood test me sugar high hai', 'Test me kitna time lagega?', 'Testing me 2 din lagte hain', 'You can test us with a free trial', 'The lab tested us last week']) {
      expect(planBreaches(t, plan), t).not.toContain('mentions_test')
    }
    expect(planBreaches('You are testing us, I see.', plan)).toEqual(['mentions_test'])
  })

  it('MEDIUM: a claim rewrite is kept when it adds no new plan breach', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(src).toMatch(/noNewBreach\(second, reply, turnPlan, earlierReplies\)/)
    const { noNewBreach } = await import('./turn-act')
    const plan = stored({})
    expect(noNewBreach('Sorry, it is at 9.', 'Sorry, it is at 9 and parking is free.', plan, ['Sorry for the wait.'])).toBe(true)
    expect(noNewBreach('Is it 9? Or 10?', 'It is at 9.', plan, [])).toBe(false)
  })

  it('LOW: only the assistant\'s own earlier replies count for the one apology', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(src).toMatch(/earlierReplies = history\.filter\(\(t\) => t\.role === 'model' && \(t as HistoryTurn\)\.byAssistant\)/)
  })

  it('LOW: sympathy is not an apology', () => {
    expect(planBreaches('I am sorry to hear about the pain. General OP is at 9.', stored({}), ['Sorry for the wait.'])).toEqual([])
  })
})

describe('second review', () => {
  const pipeline = async () => (await import('node:fs')).readFileSync(new URL('./customer-pipeline.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

  it('MEDIUM: the style and claim rewrites also never run after a booking, save or call-back', async () => {
    const src = await pipeline()
    expect(src).toMatch(/\} else if \(styleFound\.length > 0 && !changedSomething\(generated\.toolsUsed\)\) \{/)
    expect(src).toMatch(/if \(claimMode === 'act' && [^\n]*!changedSomething\(generated\.toolsUsed\)/)
  })

  it('LOW: every customer tool is either a no-change tool or a side-effect tool, never both', async () => {
    const { NO_CHANGE_TOOLS } = await import('./turn-act')
    const { CUSTOMER_TOOL_NAMES, SIDE_EFFECT_TOOLS } = await import('./customer-tools')
    for (const name of CUSTOMER_TOOL_NAMES) {
      expect(NO_CHANGE_TOOLS.has(name) !== SIDE_EFFECT_TOOLS.has(name), name).toBe(true)
    }
  }, 30_000)

  it('LOW: a phone keyboard\'s curly apostrophe is caught too', () => {
    expect(planBreaches('I think you’re testing us.', stored({}))).toEqual(['mentions_test'])
  })
})
