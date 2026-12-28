import { describe, expect, it, vi } from 'vitest'

// Step 7d-1: a customer who asked to visit / book and is waiting for a person gets a reply
// DRAFT with free times from the business's Google Calendar (written by code, never by the
// model). It always waits for a staff Approve, in every mode.
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

// Waiting: the customer wrote last, 3 hours ago (inside the 24-hour window).
const waiting = (p: Partial<LeadFacts> = {}): LeadFacts => ({
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 3, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 2, lastSender: 'customer', hoursSinceLastMessage: 3, qualifiedRecently: true, ...p,
})
const sendOk: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'customer', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}
const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()
const SLOTS = [
  { start: inHours(26), label: 'Tue, 30 Dec, 10:00 am India Standard Time' },
  { start: inHours(50), label: 'Wed, 31 Dec, 10:00 am India Standard Time' },
  { start: inHours(74), label: 'Thu, 1 Jan, 10:00 am India Standard Time' },
]
const DRAFT = 'Hi Anu, happy to fix a visit for you.'

function deps(over: Partial<RunDeps> = {}, seen = new Set<string>()): RunDeps & Record<string, ReturnType<typeof vi.fn>> {
  const d = {
    // The real dedupe key: lead + action + day, plus the optional extra part.
    claim: vi.fn(async (a: { action: string; dedupe?: string }) => {
      const k = `${a.action}|${a.dedupe ?? ''}`
      return seen.has(k) ? null : (seen.add(k), `id-${a.action}`)
    }),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'hot' as const, reason: 'Asked to visit.', language: 'English', draft: DRAFT, wants: 'booking' as const })),
    assign: vi.fn(async () => ({ userId: 'u1', name: 'Ravi', reason: 'Ravi, next in turn' })),
    setScore: vi.fn(async () => {}),
    createFollowUp: vi.fn(async () => ({ dueText: 'Mon 10:30' })),
    nudge: vi.fn(async () => {}),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => ({ ...sendOk })),
    send: vi.fn(async () => {}),
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: ['Anu'], text: 'Hi Anu, we are still here to help.' })),
    bookingOn: vi.fn(async () => true),
    lastCustomerKey: vi.fn(() => 'm1'),
    bookingSlots: vi.fn(async () => SLOTS),
    closeOldBookingReplies: vi.fn(async () => {}),
    ...over,
  }
  return d as never
}

const calls = (d: ReturnType<typeof deps>, fn: 'finish' | 'claim') => (d[fn] as unknown as ReturnType<typeof vi.fn>).mock.calls
const draftFinish = (d: ReturnType<typeof deps>) => calls(d, 'finish').find((c: unknown[]) => c[0] === 'id-draft_message' && c[1] === 'draft')

describe('booking reply for a waiting customer', () => {
  it('asked to visit and waiting: a reply draft with the free times, marked as a booking reply', async () => {
    const d = deps()
    await runLead('assist', waiting(), d)
    // The booking instruction is asked for this assessment only.
    expect(d.assess).toHaveBeenCalledWith(true, true)
    expect(draftFinish(d)?.[3]).toMatchObject({
      text: `${DRAFT}\n\n1. ${SLOTS[0].label}\n2. ${SLOTS[1].label}\n3. ${SLOTS[2].label}`,
      kind: 'text', booking_reply: true, booking_slots: SLOTS,
    })
    // The "customer is waiting" nudge still goes.
    expect(d.nudge).toHaveBeenCalled()
  })

  it('an older booking reply still waiting is closed, so the customer never gets two lists', async () => {
    const d = deps()
    await runLead('assist', waiting(), d)
    expect(d.closeOldBookingReplies).toHaveBeenCalledTimes(1)
    const nothing = deps({ bookingSlots: vi.fn(async () => []) as never })
    await runLead('assist', waiting(), nothing)
    expect(nothing.closeOldBookingReplies).not.toHaveBeenCalled()
  })

  it('Autopilot never sends it: it waits for the team', async () => {
    const d = deps()
    await runLead('autopilot', waiting(), d)
    expect(draftFinish(d)).toBeTruthy()
    expect(d.send).not.toHaveBeenCalled()
    expect(d.claimDraft).not.toHaveBeenCalled()
  })

  it('Suggest writes nothing for it, and does not read the calendar', async () => {
    const d = deps()
    await runLead('suggest', waiting(), d)
    expect(d.bookingSlots).not.toHaveBeenCalled()
    expect(calls(d, 'claim').some((c: unknown[]) => (c[0] as { action: string }).action === 'draft_message')).toBe(false)
  })

  it('did not ask to book: no draft, and the calendar is not read', async () => {
    const d = deps({ assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'Asked about fees.', language: 'English', draft: DRAFT })) as never })
    await runLead('assist', waiting(), d)
    expect(draftFinish(d)).toBeUndefined()
    expect(d.bookingSlots).not.toHaveBeenCalled()
  })

  it('no free time, or the calendar fails: no draft (never a booking message without times)', async () => {
    for (const bookingSlots of [vi.fn(async () => []), vi.fn(async () => { throw new Error('google down') })]) {
      const d = deps({ bookingSlots: bookingSlots as never })
      await runLead('assist', waiting(), d)
      expect(draftFinish(d)).toBeUndefined()
    }
  })

  it('a follow-up drafted earlier today does not block the booking reply', async () => {
    const seen = new Set(['draft_message|'])
    const d = deps({}, seen)
    await runLead('assist', waiting(), d)
    expect(draftFinish(d)?.[3]).toMatchObject({ booking_reply: true })
  })

  it('a new customer message is read again; the same one is not', async () => {
    const seen = new Set<string>()
    const notBooking = { score: 'warm' as const, reason: 'Asked about fees.', language: 'English', draft: DRAFT }
    const d1 = deps({ assess: vi.fn(async () => notBooking) as never }, seen)
    await runLead('assist', waiting(), d1)
    const d2 = deps({ assess: vi.fn(async () => notBooking) as never }, seen)
    await runLead('assist', waiting(), d2)
    expect(d2.assess).not.toHaveBeenCalled()
    const d3 = deps({ lastCustomerKey: vi.fn(() => 'm2') as never }, seen)
    await runLead('assist', waiting(), d3)
    expect(d3.assess).toHaveBeenCalledWith(true, true)
    expect(draftFinish(d3)?.[3]).toMatchObject({ booking_reply: true })
  })

  it('a customer who asked to stop messages gets no booking reply (it could not be sent)', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, optInStatus: 'opted_out' })) as never })
    await runLead('assist', waiting(), d)
    expect(draftFinish(d)).toBeUndefined()
    expect(d.assess).not.toHaveBeenCalled()
  })

  it('read at most once a day: a second sweep the same day asks the AI nothing more', async () => {
    const seen = new Set<string>()
    const d1 = deps({ assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'Asked about fees.', language: 'English', draft: DRAFT })) as never }, seen)
    await runLead('assist', waiting(), d1)
    expect(d1.assess).toHaveBeenCalledTimes(1)
    const d2 = deps({}, seen)
    await runLead('assist', waiting(), d2)
    expect(d2.assess).not.toHaveBeenCalled()
  })

  it('calendar booking off: no booking check, and the AI is not asked for a message', async () => {
    const d = deps({ bookingOn: vi.fn(async () => false) as never })
    await runLead('assist', waiting(), d)
    expect(d.assess).not.toHaveBeenCalled()
    expect(draftFinish(d)).toBeUndefined()
  })

  it('outside the 24-hour window: nothing, and the daily check is not used up', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, windowOpen: false })) as never })
    await runLead('assist', waiting({ hoursSinceLastMessage: 30 }), d)
    expect(draftFinish(d)).toBeUndefined()
    expect(calls(d, 'claim').some((c: unknown[]) => (c[0] as { action: string }).action === 'booking_check')).toBe(false)
  })

  it('outside working hours: nothing, and the daily check is not used up', async () => {
    const d = deps({ outwardOpen: vi.fn(async () => false) as never })
    await runLead('assist', waiting(), d)
    expect(draftFinish(d)).toBeUndefined()
    expect(calls(d, 'claim').some((c: unknown[]) => (c[0] as { action: string }).action === 'booking_check')).toBe(false)
  })

  it('the 24-hour follow-up is unchanged: no times, and no booking instruction in its prompt', async () => {
    const d = deps()
    await runLead('assist', waiting({ lastSender: 'agent', hoursSinceLastMessage: 30 }), d)
    expect(d.assess).toHaveBeenCalledWith(true)
    expect(d.assess).not.toHaveBeenCalledWith(true, true)
    const f = draftFinish(d)
    expect(f?.[3]).not.toHaveProperty('booking_slots')
    expect(d.bookingSlots).not.toHaveBeenCalled()
  })
})
