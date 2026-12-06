import { describe, expect, it, vi } from 'vitest'
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

/** Final review of the Lead AI work: advice alerts per workspace, held drafts on their own chat, no draft before the customer wrote. */
const quiet: LeadFacts = {
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 5, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 1, lastSender: 'agent', hoursSinceLastMessage: 5, qualifiedRecently: true,
}
const draftDue: LeadFacts = { ...quiet, hoursSinceLastMessage: 30 }
const base: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: false, lastSender: 'agent', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}
function deps(over: Record<string, unknown> = {}) {
  return {
    channel: 'whatsapp',
    claim: vi.fn(async (a: { action: string }) => `id-${a.action}`),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'ok', language: 'English', draft: 'Hi, checking in.' })),
    assign: vi.fn(), setScore: vi.fn(), createFollowUp: vi.fn(), nudge: vi.fn(async () => {}),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => base),
    send: vi.fn(async () => {}),
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: 'no' })),
    alert: vi.fn(async () => {}),
    ...over,
  } as unknown as RunDeps & Record<string, ReturnType<typeof vi.fn>>
}
const alerts = (d: ReturnType<typeof deps>) => (d.alert as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])

describe('advice alerts are per workspace and reason', () => {
  it('a template failure is workspace-wide and keyed by its reason code', async () => {
    const d = deps({
      sendFacts: vi.fn(async () => ({ ...base, windowOpen: false })),
      followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: 'none chosen', code: 'no_template' })),
    })
    await runLead('assist', draftDue, d)
    expect(alerts(d)).toHaveLength(1)
    expect(alerts(d)[0]).toMatchObject({ kind: 'needs_advice', workspaceWide: true, dedupeKey: 'no_template' })
  })
  it('stuck alerts stay per lead', async () => {
    const d = deps()
    await runLead('assist', { ...quiet, lastSender: 'customer' }, d)
    expect(alerts(d)[0].workspaceWide).toBeUndefined()
  })
})

describe('a held draft goes out only on the chat it was written for', () => {
  const held = (payload: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const d = deps({ conversationId: 'cv-now', ...over })
    ;(d.claim as ReturnType<typeof vi.fn>).mockImplementation(async (a: { action: string }) => (a.action === 'draft_message' ? null : 'x'))
    ;(d.heldDraft as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'd1', payload: { text: 'Hi', kind: 'text', held: 'outside_hours', ...payload } })
    return d
  }
  it('another chat now: nothing is sent, the draft is kept with a reason and its chat reference is untouched', async () => {
    const d = held({ channel: 'whatsapp', conversation_id: 'cv-old' })
    await runLead('autopilot', draftDue, d)
    expect(d.send).not.toHaveBeenCalled()
    expect(d.claimDraft).not.toHaveBeenCalled()
    const call = (d.finish as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0] === 'd1')!
    expect(call[1]).toBe('draft')
    expect(String(call[2])).toMatch(/chat/i)
    expect(call[3]).toMatchObject({ conversation_id: 'cv-old', channel: 'whatsapp' })
  })
  it('the chat it was written for is gone: nothing is sent', async () => {
    const d = held({ channel: 'whatsapp', conversation_id: 'cv-old' }, { conversationId: null })
    await runLead('autopilot', draftDue, d)
    expect(d.send).not.toHaveBeenCalled()
  })
  it('the same chat: sent, and the recorded reference stays', async () => {
    const d = held({ channel: 'whatsapp', conversation_id: 'cv-now' })
    await runLead('autopilot', draftDue, d)
    expect(d.send).toHaveBeenCalledTimes(1)
  })
  it('a legacy draft with no chat id keeps today\'s behaviour (sent on the current chat)', async () => {
    const d = held({})
    await runLead('autopilot', draftDue, d)
    expect(d.send).toHaveBeenCalledTimes(1)
  })
})

describe('no draft before the customer has written on telegram, website or email', () => {
  for (const channel of ['telegram', 'website', 'email'] as const) {
    for (const mode of ['assist', 'autopilot'] as const) {
      it(`${mode} on ${channel}: skipped with a reason, nothing drafted or sent`, async () => {
        const d = deps({ channel, sendFacts: vi.fn(async () => ({ ...base, channel, customerStarted: false, hasEmail: true })) })
        const r = await runLead(mode, draftDue, d)
        expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
        expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'skipped', expect.stringMatching(/customer/i))
        expect(d.assess).not.toHaveBeenCalled()
        expect(d.send).not.toHaveBeenCalled()
      })
    }
  }
})
