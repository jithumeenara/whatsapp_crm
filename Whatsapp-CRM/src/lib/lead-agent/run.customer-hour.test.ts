import { describe, expect, it, vi } from 'vitest'
// Step 6e: Autopilot waits for the hour this customer usually writes.
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

const facts = (p: Partial<LeadFacts> = {}): LeadFacts => ({
  status: 'new', assignedTo: null, lost: false, won: false, score: 'warm', hoursUntouched: 30, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: false, customerMessages: 3, lastSender: 'agent', hoursSinceLastMessage: 30, qualifiedRecently: false, ...p,
})
const sendOk: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'agent', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}

function deps(over: Partial<RunDeps> = {}, seen = new Set<string>()): RunDeps & Record<string, ReturnType<typeof vi.fn>> {
  const d = {
    claim: vi.fn(async (a: { action: string }) => (seen.has(a.action) ? null : (seen.add(a.action), `id-${a.action}`))),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'hot' as const, reason: 'Asked for the fee and a visit.', language: 'English', draft: 'Hi Anu, just checking in on your enquiry.' })),
    assign: vi.fn(async () => ({ userId: 'u1', name: 'Ravi', reason: 'Ravi, next in turn' })),
    setScore: vi.fn(async () => {}),
    createFollowUp: vi.fn(async () => ({ dueText: 'Mon 10:30' })),
    nudge: vi.fn(async () => {}),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => ({ ...sendOk })),
    send: vi.fn(async () => {}),
    // added with the template-draft / claim-before-send / working-hours fixes
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: ['Anu'], text: 'Hi Anu, we are still here to help with your enquiry.' })),
    ...over,
  }
  return d as never
}

describe('Autopilot and the customer\'s usual hour', () => {
  const hold = { until: new Date('2026-12-06T13:30:00Z'), text: 'Waiting until 7:00 pm, when this customer usually writes.' }
  it('their hour is still to come today: the draft is kept, marked, and nothing is sent', async () => {
    const d = deps({ customerHourHold: vi.fn(async () => hold) as never, holdDraft: vi.fn(async () => true) as never })
    const r = await runLead('autopilot', facts(), d)
    expect(r.recheckAt).toEqual(new Date('2026-12-06T13:00:00Z')) // half an hour before 7 pm
    expect(d.send).not.toHaveBeenCalled()
    expect(d.claimDraft).not.toHaveBeenCalled()
    expect(d.holdDraft).toHaveBeenCalledWith('id-draft_message', hold.text, expect.objectContaining({ held: 'customer_hour', text: 'Hi Anu, just checking in on your enquiry.' }))
    expect(d.customerHourHold).toHaveBeenCalledWith('text')
  })
  it('at their hour (no hold any more): the held draft goes out without another AI call', async () => {
    const seen = new Set<string>(['draft_message'])
    const d = deps({
      customerHourHold: vi.fn(async () => null) as never,
      heldDraft: vi.fn(async () => ({ id: 'held-1', payload: { kind: 'text', text: 'Hi Anu, held text', held: 'customer_hour' } })) as never,
    }, seen)
    await runLead('autopilot', facts({ qualifiedRecently: true }), d)
    expect(d.assess).not.toHaveBeenCalled()
    expect(d.send).toHaveBeenCalledWith('text', 'Hi Anu, held text')
  })
  it('the limits come first: outside hours it is held for the hours, not for the customer', async () => {
    const d = deps({ customerHourHold: vi.fn(async () => hold) as never, holdDraft: vi.fn(async () => true) as never, sendFacts: vi.fn(async () => ({ ...sendOk, inWorkingHours: false })) as never })
    await runLead('autopilot', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
    expect(d.customerHourHold).not.toHaveBeenCalled()
  })
  it('a person approved the draft meanwhile: the hold is not written, nothing sent, no recheck', async () => {
    const d = deps({ customerHourHold: vi.fn(async () => hold) as never, holdDraft: vi.fn(async () => false) as never })
    const r = await runLead('autopilot', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
    expect(d.claimDraft).not.toHaveBeenCalled()
    expect(r.recheckAt).toBeUndefined()
  })
  it('the hold cannot be worked out: send as before', async () => {
    const d = deps({ customerHourHold: vi.fn(async () => { throw new Error('db') }) as never })
    await runLead('autopilot', facts(), d)
    expect(d.send).toHaveBeenCalled()
  })
  it('Assist never asks: it never sends anyway', async () => {
    const d = deps({ customerHourHold: vi.fn(async () => hold) as never, holdDraft: vi.fn(async () => true) as never })
    await runLead('assist', facts(), d)
    expect(d.customerHourHold).not.toHaveBeenCalled()
  })
})
