import { describe, expect, it } from 'vitest'
import { buildRunMetrics, caseMetricFor, rankOf, supportedReply } from './retrieval-metrics'
import { retrievalHit } from './runner'
import { retrievedItems } from '../retrieved-items'
import { SAMPLE_CASES, SAMPLE_KNOWLEDGE, runRetrievalSample } from './retrieval-sample'

describe('faithfulness is about unsupported claims only', () => {
  it('a blocked phrase or a never-quote price is not an unsupported claim', () => {
    const rulesOnly = { ok: false, issues: [{ kind: 'blocked_phrase' as const, value: 'x', reason: '' }, { kind: 'price' as const, value: '5', reason: '' }] }
    expect(supportedReply(rulesOnly, true)).toBe(true)
  })

  it('an invented figure is unsupported', () => {
    expect(supportedReply({ ok: false, issues: [{ kind: 'money', value: '9,999', reason: '' }] }, true)).toBe(false)
  })

  it('a clean reply with the check on is supported (no validation object needed)', () => {
    expect(supportedReply(null, true)).toBe(true)
    expect(supportedReply({ ok: true, issues: [] }, true)).toBe(true)
  })

  it('with the support check switched off nothing is measured, even when a rule fired', () => {
    expect(supportedReply(null, false)).toBeNull()
    expect(supportedReply({ ok: false, issues: [{ kind: 'price', value: '5', reason: '' }] }, false)).toBeNull()
  })
})

describe('a case that failed still counts as a miss', () => {
  it('scored comes from the expected source, not from whether the run succeeded', () => {
    const failed = caseMetricFor('c1', 'Price list', null, null)
    expect(failed).toEqual({ case_id: 'c1', scored: true, rank: null, faithful: null })
    const m = buildRunMetrics([failed, caseMetricFor('c2', 'Hours', [{ kind: 'doc', title: 'Hours', rank: 1 }], true)])
    expect(m.retrieval.scored).toBe(2)
    expect(m.retrieval.recall.at_3).toBe(0.5)
    expect(m.cases).toBe(2)
  })
})

describe('matching is by whole title words', () => {
  it('"Price" does not match "Surprise"', () => {
    expect(rankOf('Price', ['Surprise offer'])).toBeNull()
    expect(retrievalHit('Price', ['Surprise offer'])).toBe(false)
  })

  it('still finds a title with an added year or note, ignoring case and spacing', () => {
    expect(rankOf('fee  list', ['Fee List 2026 (updated)'])).toBe(1)
  })

  it('works for Malayalam titles', () => {
    expect(rankOf('ഫീസ് വിവരങ്ങൾ', [{ kind: 'doc', title: 'ഫീസ് വിവരങ്ങൾ', rank: 1 }])).toBe(1)
  })

  it('retrievalHit and rankOf agree', () => {
    for (const [want, used] of [['a', ['a b']], ['ab', ['a b']], ['A  b', ['x', 'a b']]] as const) {
      expect(retrievalHit(want, [...used])).toBe(rankOf(want, [...used]) !== null)
    }
  })
})

describe('rank follows retrieval order within each kind', () => {
  it('Q&As are matched by their question and ranked among Q&As; documents among documents', () => {
    const items = retrievedItems({
      qaPairs: [{ question: 'What does it cost?', answer: 'a', id: 'q1' }, { question: 'Where are you?', answer: 'b', id: 'q2' }],
      documentChunks: [
        { title: 'Hours', text: '1', sourceId: 'd1' },
        { title: 'Hours', text: '2', sourceId: 'd1' },
        { title: 'Location', text: '3', sourceId: 'd2' },
      ],
      confidence: 1,
    })
    expect(items.filter((i) => i.kind === 'doc').map((i) => [i.title, i.rank])).toEqual([['Hours', 1], ['Location', 2]])
    expect(rankOf('Where are you', items)).toBe(2)
    expect(rankOf('Location', items)).toBe(2)
    expect(rankOf('Hours', items)).toBe(1)
  })
})

describe('voice-note questions', () => {
  it('the sample set has transcript-style voice cases in every language', () => {
    const voice = SAMPLE_CASES.filter((c) => c.voice)
    expect(new Set(voice.map((c) => c.language)).size).toBe(3)
    for (const c of voice) expect(c.question).not.toMatch(/[?.!]/)
  })

  it('every voice case points at an existing source and runs through the same search', async () => {
    for (const c of SAMPLE_CASES.filter((x) => x.voice)) expect(SAMPLE_KNOWLEDGE.some((d) => d.title === c.expected_source)).toBe(true)
    const r = await runRetrievalSample()
    expect(r.voice.scored).toBeGreaterThanOrEqual(3)
  })
})
