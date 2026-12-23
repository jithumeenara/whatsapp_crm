import { describe, expect, it } from 'vitest'
import { historyTurns, LEFT_OUT_MARKER, withoutHistoryMarkers, withoutLeftOutMarker } from './history'
import { clarifyUserMessage, cleanClarify } from './clarify'

// Bug (SP Fort live chat, 2026-12-23): every reply answered the previous
// question again — the CT scan reply repeated the AB-negative answer, and
// the AB-negative reply repeated the drinking-water answer. The previous
// reply's lines had been found in no source, so historyTurns dropped
// them, and when every line went the whole turn vanished. The model then
// saw the earlier question with no answer after it, and answered it.

const WATER_Q = 'What type of mineral water is providing in that hospital?'
const WATER_VOICE = 'We provide standard packaged drinking water/mineral water in the hospital for patients and visitors. I\'ve sent the details as a message.'
const WATER_TEXT = [
  'We provide standard packaged drinking water/mineral water in the hospital for patients and visitors.',
  '',
  'If you are inquiring for a patient with specific dietary or medical recommendations regarding water, please let us know so we can guide you accordingly.',
].join('\n')
const UNSUPPORTED = [
  'We provide standard packaged drinking water/mineral water in the hospital for patients and visitors.',
  'If you are inquiring for a patient with specific dietary or medical recommendations regarding water, please let us know so we can guide you accordingly.',
]

describe('a reply whose lines were all found in no source', () => {
  const turns = historyTurns([
    { sender_type: 'customer', content_text: WATER_Q },
    { sender_type: 'bot', bot_source: 'ai_auto_reply', content_text: WATER_VOICE, ai_meta: { unsupported: UNSUPPORTED } },
    { sender_type: 'bot', bot_source: 'ai_auto_reply', content_text: WATER_TEXT, ai_meta: { unsupported: UNSUPPORTED } },
  ])

  it('still leaves a turn after the question, so it does not look unanswered', () => {
    const last = turns[turns.length - 1]
    expect(last.role).toBe('model')
    expect(last.byAssistant).toBe(true)
    expect(last.text).toMatch(/already answered/i)
  })

  it('does not show the unsupported words again', () => {
    for (const t of turns.slice(1)) expect(t.text).not.toContain('packaged drinking water')
  })
})

describe('the marker never reaches the customer', () => {
  it('is taken out of a reply that copied it', () => {
    const out = withoutHistoryMarkers(`CT scans are done in the radiology unit.\n${LEFT_OUT_MARKER}`)
    expect(out).toBe('CT scans are done in the radiology unit.')
  })
  it('is taken out when copied in bold or with a curly apostrophe', () => {
    const copied = `Our CT unit is in radiology.\n**${LEFT_OUT_MARKER.replace("'", '’')}**`
    expect(withoutHistoryMarkers(copied)).toBe('Our CT unit is in radiology.')
  })
  it('is not in the clarifying question or the team\'s handover note', () => {
    const recent = [{ role: 'model' as const, text: LEFT_OUT_MARKER }, { role: 'user' as const, text: 'ok' }]
    expect(clarifyUserMessage('which one?', recent)).not.toMatch(/earlier reply/i)
    expect(cleanClarify(`Which test do you mean? ${LEFT_OUT_MARKER}`)).toBe('Which test do you mean?')
    expect(withoutLeftOutMarker(LEFT_OUT_MARKER)).toBe('')
  })
  it('leaves the other lines of a reply exactly as they were', () => {
    const reply = `Book here: https://x.com/a__b\n**Radiology** is on floor 2.\n${LEFT_OUT_MARKER}`
    expect(withoutHistoryMarkers(reply)).toBe('Book here: https://x.com/a__b\n**Radiology** is on floor 2.')
  })
  it('drops a reworded copy without brackets too', () => {
    const reply = 'CT is in radiology.\nPart of this earlier reply is not shown because it was not found.'
    expect(withoutHistoryMarkers(reply)).toBe('CT is in radiology.')
  })
  it('stays fast on a long line of unclosed markers', () => {
    const hostile = '[part of this earlier reply '.repeat(40_000)
    const started = Date.now()
    withoutHistoryMarkers(hostile)
    expect(Date.now() - started).toBeLessThan(500)
  })
  it('leaves an ordinary reply untouched', () => {
    expect(withoutHistoryMarkers('Hello [name]!')).toBe('Hello [name]!')
  })
})

describe('a reply with some lines left out', () => {
  it('says that part of it was left out', () => {
    const turns = historyTurns([
      { sender_type: 'customer', content_text: 'blood?' },
      {
        sender_type: 'bot',
        bot_source: 'ai_auto_reply',
        content_text: 'Blood bank stock for rare groups changes continuously and donors are arranged at once.\nYou can reach our emergency department at 0471 2450540.',
        ai_meta: { unsupported: ['Blood bank stock for rare groups changes continuously and donors are arranged at once.'] },
      },
    ])
    expect(turns[1].text).toContain('0471 2450540')
    expect(turns[1].text).not.toContain('donors are arranged')
    expect(turns[1].text).toMatch(/already answered/i)
  })
})
