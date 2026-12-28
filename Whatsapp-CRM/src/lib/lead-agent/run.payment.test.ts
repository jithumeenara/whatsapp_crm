import { describe, expect, it, vi } from 'vitest'

// Step 7d-2: a waiting customer who wants to pay gets a payment-link CARD for staff. The amount comes
// from the business's catalog or knowledge (code, never the model); unsure = no card. Never sent by the agent.
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

const waiting = (p: Partial<LeadFacts> = {}): LeadFacts => ({
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 3, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 2, lastSender: 'customer', hoursSinceLastMessage: 3, qualifiedRecently: true, ...p,
})
const sendOk: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'customer', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}
const PAY = { score: 'hot' as const, reason: 'Asked how to pay the GNM fee.', language: 'English', draft: 'Sure, here is the link.', wants: 'payment' as const, item: 'GNM nursing fee' }
const FOUND = { amount: 85000, label: 'Fees', source: 'knowledge' as const }

function deps(over: Partial<RunDeps> = {}, seen = new Set<string>()): RunDeps & Record<string, ReturnType<typeof vi.fn>> {
  const d = {
    claim: vi.fn(async (a: { action: string; dedupe?: string }) => {
      const k = `${a.action}|${a.dedupe ?? ''}`
      return seen.has(k) ? null : (seen.add(k), `id-${a.action}`)
    }),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => PAY),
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
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: ['Anu'], text: 'Hi Anu.' })),
    lastCustomerKey: vi.fn(() => 'm1'),
    paymentOn: vi.fn(async () => true),
    paymentAmount: vi.fn(async () => FOUND),
    closeOldPaymentCards: vi.fn(async () => {}),
    conversationId: 'c1',
    channel: 'whatsapp',
    ...over,
  }
  return d as never
}

const calls = (d: ReturnType<typeof deps>, fn: 'finish' | 'claim') => (d[fn] as unknown as ReturnType<typeof vi.fn>).mock.calls
const cardFinish = (d: ReturnType<typeof deps>) => calls(d, 'finish').find((c: unknown[]) => c[0] === 'id-payment_link' && c[1] === 'draft')

describe('payment link card for a waiting customer', () => {
  it('wants to pay and the amount is known: a payment card with amount, source and chat', async () => {
    const d = deps()
    await runLead('assist', waiting(), d)
    expect(d.assess).toHaveBeenCalledWith(true, false, true)
    expect(d.paymentAmount).toHaveBeenCalledWith('GNM nursing fee')
    expect(cardFinish(d)?.[3]).toMatchObject({
      amount: 85000, currency: 'INR', description: 'GNM nursing fee',
      source: { type: 'knowledge', label: 'Fees' }, conversation_id: 'c1', channel: 'whatsapp',
    })
    expect(d.closeOldPaymentCards).toHaveBeenCalledTimes(1)
  })

  it('the amount is not certain: no card', async () => {
    const d = deps({ paymentAmount: vi.fn(async () => null) as never })
    await runLead('assist', waiting(), d)
    expect(cardFinish(d)).toBeUndefined()
    expect(d.closeOldPaymentCards).not.toHaveBeenCalled()
  })

  it('Autopilot never sends it', async () => {
    const d = deps()
    await runLead('autopilot', waiting(), d)
    expect(cardFinish(d)).toBeTruthy()
    expect(d.send).not.toHaveBeenCalled()
    expect(d.claimDraft).not.toHaveBeenCalled()
  })

  it('Suggest writes no card and looks up no amount', async () => {
    const d = deps()
    await runLead('suggest', waiting(), d)
    expect(d.paymentAmount).not.toHaveBeenCalled()
    expect(cardFinish(d)).toBeUndefined()
  })

  it('no gateway on this number: payment is not asked of the AI', async () => {
    const d = deps({ paymentOn: vi.fn(async () => false) as never })
    await runLead('assist', waiting(), d)
    expect(d.assess).not.toHaveBeenCalled()
    expect(cardFinish(d)).toBeUndefined()
  })

  it('did not ask to pay: no card, no amount lookup', async () => {
    const d = deps({ assess: vi.fn(async () => ({ ...PAY, wants: undefined, item: undefined })) as never })
    await runLead('assist', waiting(), d)
    expect(d.paymentAmount).not.toHaveBeenCalled()
    expect(cardFinish(d)).toBeUndefined()
  })

  it('with calendar booking on too: one AI question for both', async () => {
    const d = deps({ bookingOn: vi.fn(async () => true) as never, bookingSlots: vi.fn(async () => []) as never })
    await runLead('assist', waiting(), d)
    expect(d.assess).toHaveBeenCalledTimes(1)
    expect(d.assess).toHaveBeenCalledWith(true, true, true)
    expect(cardFinish(d)).toBeTruthy()
  })

  it('the same customer message is read once', async () => {
    const seen = new Set<string>()
    await runLead('assist', waiting(), deps({}, seen))
    const d2 = deps({}, seen)
    await runLead('assist', waiting(), d2)
    expect(d2.assess).not.toHaveBeenCalled()
  })

  it('a customer who asked to stop messages, or outside the window: nothing', async () => {
    for (const f of [{ optInStatus: 'opted_out' as const }, { windowOpen: false }]) {
      const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, ...f })) as never })
      await runLead('assist', waiting(), d)
      expect(cardFinish(d)).toBeUndefined()
      expect(d.paymentAmount).not.toHaveBeenCalled()
    }
  })

  it('the same customer message read again on a later day: the card made for it stands, no second one', async () => {
    const d = deps({ paymentCardMade: vi.fn(async () => true) as never })
    await runLead('assist', waiting(), d)
    expect(d.paymentCardMade).toHaveBeenCalledWith('m1')
    expect(cardFinish(d)).toBeUndefined()
    expect(d.closeOldPaymentCards).not.toHaveBeenCalled()
  })

  it('a catalog product: its own name is the description, not the words from the chat', async () => {
    const d = deps({ paymentAmount: vi.fn(async () => ({ amount: 600, label: 'Lab coat (white)', source: 'catalog' as const })) as never })
    await runLead('assist', waiting(), d)
    expect(cardFinish(d)?.[3]).toMatchObject({ description: 'Lab coat (white)', source: { type: 'catalog', label: 'Lab coat (white)' } })
  })
})
