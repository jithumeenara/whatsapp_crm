import { describe, expect, it, vi } from 'vitest'
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

/** The onWaiting hook ("ask the owner when stuck") and the plain "customer is waiting" alert. */
const waiting: LeadFacts = {
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 5, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 1, lastSender: 'customer', hoursSinceLastMessage: 5, qualifiedRecently: true,
}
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
    assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'ok', language: 'English', draft: 'Hi' })),
    assign: vi.fn(), setScore: vi.fn(), createFollowUp: vi.fn(), nudge: vi.fn(async () => {}),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => base), send: vi.fn(async () => {}),
    outwardOpen: vi.fn(async () => true), heldDraft: vi.fn(async () => null), claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: 'no' })),
    alert: vi.fn(async () => {}),
    ...over,
  } as unknown as RunDeps & Record<string, ReturnType<typeof vi.fn>>
}

describe('onWaiting', () => {
  it('without the hook nothing changes: the plain alert goes out', async () => {
    const d = deps()
    await runLead('assist', waiting, d)
    expect(d.alert).toHaveBeenCalledTimes(1)
  })
  it('when it asked, the plain "customer is waiting" alert is not sent as well', async () => {
    const onWaiting = vi.fn(async () => true)
    const d = deps({ onWaiting })
    await runLead('assist', waiting, d)
    expect(onWaiting).toHaveBeenCalledTimes(1)
    expect(d.alert).not.toHaveBeenCalled()
    expect(d.nudge).toHaveBeenCalledTimes(1)
  })
  it('when it did not ask (false or nothing), the plain alert still goes out', async () => {
    for (const ret of [false, undefined]) {
      const d = deps({ onWaiting: vi.fn(async () => ret) })
      await runLead('assist', waiting, d)
      expect(d.alert).toHaveBeenCalledTimes(1)
    }
  })
  it('a hook that throws never stops the run or the alert', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const d = deps({ onWaiting: vi.fn(async () => { throw new Error('boom') }) })
    await expect(runLead('assist', waiting, d)).resolves.toBeDefined()
    expect(d.alert).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})
