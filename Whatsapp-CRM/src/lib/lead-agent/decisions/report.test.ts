import { describe, expect, it } from 'vitest'
import { summariseDecisions, tookRecommendation, type DecisionReportRow } from './report'

// 1b extra: the decisions report. Counts and staff names only; owners and admins read it.
const t0 = new Date('2026-12-20T10:00:00Z')
const at = (min: number) => new Date(t0.getTime() + min * 60_000)
const row = (r: Partial<DecisionReportRow>): DecisionReportRow => ({
  kind: 'assign', status: 'answered', created_at: t0, decided_at: at(10), decided_by: 'u1', decided_via: 'telegram',
  option: 'agent:u2', picked_user: 'u2', rec_user: 'u2', rec_verdict: null, closed_note: null, ...r,
})

describe('did the person take the AI recommendation?', () => {
  it('assign and stuck lead: the person picked is the one recommended', () => {
    expect(tookRecommendation(row({}))).toBe(true)
    expect(tookRecommendation(row({ option: 'agent:u3', picked_user: 'u3' }))).toBe(false)
    expect(tookRecommendation(row({ option: 'pool', picked_user: null }))).toBe(false)
    expect(tookRecommendation(row({ kind: 'stuck_lead' }))).toBe(true)
    expect(tookRecommendation(row({ rec_user: null }))).toBeNull()
  })

  it('make lead: yes/no verdict against make / not a lead; unsure or a typed reply counts for nothing', () => {
    expect(tookRecommendation(row({ kind: 'make_lead', rec_user: null, rec_verdict: 'yes', option: 'make_lead' }))).toBe(true)
    expect(tookRecommendation(row({ kind: 'make_lead', rec_user: null, rec_verdict: 'no', option: 'make_lead' }))).toBe(false)
    expect(tookRecommendation(row({ kind: 'make_lead', rec_user: null, rec_verdict: 'unsure', option: 'make_lead' }))).toBeNull()
    expect(tookRecommendation(row({ kind: 'make_lead', rec_user: null, rec_verdict: 'yes', option: 'write_reply' }))).toBeNull()
  })

  it('not answered by a person: nothing to count', () => {
    expect(tookRecommendation(row({ status: 'defaulted' }))).toBeNull()
  })
})

describe('the report', () => {
  const names = new Map([['u1', 'Anitha'], ['u9', 'Biju 9876543210']])

  it('counts each kind by outcome, in a fixed order, and leaves AI-only make-lead rows out of the questions', () => {
    const r = summariseDecisions([
      row({ kind: 'unknown_answer', option: 'send_reply', rec_user: null }),
      row({}), row({ status: 'defaulted', decided_by: null, decided_via: 'default' }),
      row({ status: 'pending', decided_at: null, decided_by: null, decided_via: null }),
      row({ status: 'snoozed', decided_at: null, decided_by: null, decided_via: null }),
      row({ status: 'expired', decided_by: null, decided_via: null }),
      row({ kind: 'make_lead', status: 'cancelled', closed_note: 'auto_created', decided_by: null }),
      row({ kind: 'make_lead', status: 'cancelled', closed_note: 'skipped', decided_by: null }),
      row({ kind: 'make_lead', status: 'cancelled', closed_note: null, decided_by: null }),
    ], names)
    expect(r.byKind.map((k) => k.kind)).toEqual(['make_lead', 'assign', 'unknown_answer'])
    // Expired (went unanswered too long) counts as no answer in time, like the safe default.
    expect(r.byKind[1]).toMatchObject({ asked: 5, answered: 1, defaulted: 2, open: 2, closed: 0 })
    expect(r.byKind[0]).toMatchObject({ asked: 1, closed: 1 })
    expect(r.aiDecided).toEqual({ madeLead: 1, notAsked: 1 })
    expect(r).toMatchObject({ asked: 7, answered: 2, defaulted: 2, closed: 1 })
  })

  it('median answer time, recommendation taken, channels and people (masked names, removed members anonymous)', () => {
    const r = summariseDecisions([
      row({ decided_at: at(4) }),
      row({ decided_at: at(10), option: 'agent:u3', picked_user: 'u3' }),
      row({ decided_at: at(30), decided_by: 'u9', decided_via: 'whatsapp' }),
      row({ decided_at: at(60), decided_by: 'gone', decided_via: 'app' }),
    ], names)
    expect(r.medianMinutes).toBe(20)
    expect(r.followed).toEqual({ took: 3, of: 4 })
    expect(r.via).toEqual({ telegram: 2, whatsapp: 1, app: 1 })
    expect(r.byPerson[0]).toEqual({ name: 'Anitha', answered: 2, medianMinutes: 7 })
    expect(r.byPerson.map((p) => p.name)).toContain('Former member')
    expect(JSON.stringify(r.byPerson)).not.toMatch(/9876543210/)
  })

  it('answer time counts from when people were asked, not from a wait for team hours', () => {
    const r = summariseDecisions([row({ notified_at: at(50), decided_at: at(60) })], names)
    expect(r.medianMinutes).toBe(10)
    // A notified time after the answer is ignored.
    expect(summariseDecisions([row({ notified_at: at(90), decided_at: at(60) })], names).medianMinutes).toBe(60)
  })

  it('the AI-only make-lead counts from the loader are added, not mixed into the questions', () => {
    const r = summariseDecisions([row({})], names, false, { madeLead: 40, notAsked: 300 })
    expect(r.aiDecided).toEqual({ madeLead: 40, notAsked: 300 })
    expect(r.asked).toBe(1)
  })

  it('an empty month is all zeros, never a crash', () => {
    const r = summariseDecisions([], names)
    expect(r).toMatchObject({ asked: 0, answered: 0, medianMinutes: null, followed: { took: 0, of: 0 }, byKind: [], byPerson: [] })
  })

  it('a bad decided time (before it was asked) is not counted as an answer time', () => {
    const r = summariseDecisions([row({ decided_at: new Date(t0.getTime() - 60_000) })], names)
    expect(r.medianMinutes).toBeNull()
    expect(r.answered).toBe(1)
  })
})
