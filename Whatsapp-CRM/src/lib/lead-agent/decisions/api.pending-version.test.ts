import { describe, expect, it } from 'vitest'
import { decisionView, parsePendingVersion } from './api'
import type { DecisionRow } from './store'
import { decisionRow } from './testkit'

const view = (over: Record<string, unknown>) => decisionView(decisionRow(over) as unknown as DecisionRow, 'owner')

describe('the dashboard sends the typed reply\'s version back', () => {
  it('the view carries pending_v of the typed reply', () => {
    const row = decisionRow({ kind: 'unknown_answer', answer: { pending_reply: 'x', pending_by: 'u', pending_v: 4 } })
    expect(decisionView(row as unknown as DecisionRow, 'owner').pending_v).toBe(4)
  })
  it('is null when there is no typed reply', () => {
    expect(view({}).pending_v).toBeNull()
  })
  it('parsePendingVersion takes a small whole number only', () => {
    expect(parsePendingVersion(4)).toBe(4)
    expect(parsePendingVersion(0)).toBeUndefined()
    expect(parsePendingVersion(-1)).toBeUndefined()
    expect(parsePendingVersion(1.5)).toBeUndefined()
    expect(parsePendingVersion('3')).toBeUndefined()
    expect(parsePendingVersion(1000)).toBeUndefined()
  })
})
