import { describe, expect, it } from 'vitest'
import { buildHandoffNote } from './handoff-context'
import { knownFromSources } from './handoff-known'
import { EMPTY_MEMORY } from './conversation-memory'

// S7a: the person picking up a handover reads what the conversation has
// already established — so the customer is not asked again.

const memory = {
  ...EMPTY_MEMORY,
  want: 'two-wheeler licence course',
  facts: [
    { key: 'learner_name', value: 'Rahul', evidence: 'Ente peru Rahul' },
    { key: 'class_time', value: 'evenings', evidence: 'vaikunneram mathi' },
  ],
  shown: ['Two-wheeler course fee', 'Batch timings'],
  objections: ['Fee is high'],
}

describe('handover note — what is known', () => {
  it('lists the requirement, facts, what was shown, concerns, temperature and next step', () => {
    const known = knownFromSources({ memory, stageLabel: 'Hot', nextStepText: 'Offer: Join the course (opens Monday 9:00 AM)' })
    const note = buildHandoffNote({ reason: 'customer_requested', customerMessage: 'call me', known })
    expect(note).toContain('What we already know (do not ask again):')
    expect(note).toContain('Wants: two-wheeler licence course')
    expect(note).toContain('Learner name: Rahul')
    expect(note).toContain('Class time: evenings')
    expect(note).toContain('Already shown: Two-wheeler course fee; Batch timings')
    expect(note).toContain('Concerns: Fee is high')
    expect(note).toContain('Temperature: Hot')
    expect(note).toContain('Suggested next step: Offer: Join the course (opens Monday 9:00 AM)')
    // The reason stays on top; what is known comes right after the question.
    expect(note.indexOf('The customer asked to speak to someone')).toBe(0)
    expect(note.indexOf('They asked')).toBeLessThan(note.indexOf('What we already know'))
  })

  it('nothing known: the note is exactly as before', () => {
    const before = buildHandoffNote({ reason: 'low_confidence', customerMessage: 'fees?' })
    expect(buildHandoffNote({ reason: 'low_confidence', customerMessage: 'fees?', known: knownFromSources({}) })).toBe(before)
    expect(knownFromSources({ memory: EMPTY_MEMORY })).toBeNull()
  })

  it('long values are cut and lists are capped', () => {
    const many = { ...EMPTY_MEMORY, facts: Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, value: 'x'.repeat(300), evidence: 'x' })) }
    const note = buildHandoffNote({ reason: 'low_confidence', customerMessage: 'q', known: knownFromSources({ memory: many }) })
    expect(note.match(/^ {2}K\d+:/gm)).toHaveLength(10)
    expect(note).toMatch(/x{10,}…/)
  })
})

describe('handover note wiring', () => {
  it('every handover note on both AI paths carries what is known', async () => {
    const fs = await import('node:fs')
    for (const [file, call] of [
      ['src/lib/ai/auto-reply.ts', 'handoffKnownFor(args.accountId, args.conversationId)'],
      ['src/lib/flows/engine.ts', 'handoffKnownFor(run.account_id, run.conversation_id)'],
    ] as const) {
      const src = fs.readFileSync(file, 'utf8')
      const notes = src.match(/buildHandoffNote\(\{/g) ?? []
      expect(notes.length).toBeGreaterThan(0)
      expect(src.split(`buildHandoffNote({ known: await ${call},`).length - 1).toBe(notes.length)
    }
  })
})
