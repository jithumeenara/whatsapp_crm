import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: { leadAgentSettings: { findUnique: () => Promise.reject(new Error('relation missing')) } } }))

import { DECISION_DEFAULTS, decisionSettingsFromRow, parseDecisionPatch, readDecisionSettings } from './settings'

describe('decision settings', () => {
  it('everything is off or safe until the owner turns it on', () => {
    expect(decisionSettingsFromRow(null)).toEqual(DECISION_DEFAULTS)
    expect(DECISION_DEFAULTS.enabled).toBe(false)
    expect(DECISION_DEFAULTS.askNewChatLeads).toBe('off')
  })

  it('unreadable values fall back to the defaults and numbers are clamped', () => {
    const s = decisionSettingsFromRow({ decisions_enabled: 'yes', ask_new_chat_leads: 'bogus', escalate_after_minutes: 99999, default_after_minutes: -4, batch_minutes: 'x' })
    expect(s.enabled).toBe(false)
    expect(s.askNewChatLeads).toBe('off')
    expect(s.escalateAfterMinutes).toBe(240)
    expect(s.defaultAfterMinutes).toBe(15)
    expect(s.batchMinutes).toBe(30)
  })

  it('a database that is not migrated yet reads as off, not as a crash', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readDecisionSettings('acc')).toEqual(DECISION_DEFAULTS)
    spy.mockRestore()
  })
})

describe('parseDecisionPatch', () => {
  const cur = DECISION_DEFAULTS
  it('copies only the allowed fields, one by one', () => {
    const r = parseDecisionPatch({ decisions_enabled: true, ask_new_chat_leads: 'ask', account_id: 'other', role: 'owner', mode: 'autopilot' }, cur)
    expect(r).toEqual({ ok: true, data: { decisions_enabled: true, ask_new_chat_leads: 'ask' } })
  })
  it('rejects wrong types and values', () => {
    expect(parseDecisionPatch({ decisions_enabled: 'true' }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ ask_new_chat_leads: 'always' }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ escalate_after_minutes: 4 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ escalate_after_minutes: 10.5 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ default_after_minutes: 1441 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ batch_minutes: -1 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ batch_minutes: '30' }, cur).ok).toBe(false)
  })
  it('"give up after" must be longer than "ask supervisors after", also against the saved value', () => {
    expect(parseDecisionPatch({ escalate_after_minutes: 60, default_after_minutes: 60 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ escalate_after_minutes: 130 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ default_after_minutes: 10 }, cur).ok).toBe(false)
    expect(parseDecisionPatch({ escalate_after_minutes: 30, default_after_minutes: 240, batch_minutes: 0 }, cur)).toEqual({ ok: true, data: { escalate_after_minutes: 30, default_after_minutes: 240, batch_minutes: 0 } })
  })
  it('an empty body changes nothing', () => {
    expect(parseDecisionPatch({}, cur)).toEqual({ ok: true, data: {} })
  })
})
