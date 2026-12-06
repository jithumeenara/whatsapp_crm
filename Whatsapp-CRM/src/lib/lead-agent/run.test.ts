import { describe, expect, it, vi } from 'vitest'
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
    ...over,
  }
  return d as never
}

const WRITES = ['assign', 'setScore', 'createFollowUp', 'nudge', 'timeline', 'send'] as const

describe('lead agent modes', () => {
  it('off: nothing happens at all', async () => {
    const d = deps()
    const r = await runLead('off', facts(), d)
    expect(r.logged).toEqual([])
    for (const k of Object.keys(d)) expect(d[k]).not.toHaveBeenCalled()
  })

  it('suggest: only its own log; never writes or messages', async () => {
    const d = deps()
    const r = await runLead('suggest', facts(), d)
    expect(r.logged.map((l) => l.action).sort()).toEqual(['next_action', 'qualify'])
    expect(r.logged.every((l) => l.status === 'suggested')).toBe(true)
    for (const k of WRITES) expect(d[k], k).not.toHaveBeenCalled()
  })

  it('assist: does internal work, drafts a message, never sends to the customer', async () => {
    const d = deps()
    const r = await runLead('assist', facts(), d)
    expect(d.assign).toHaveBeenCalled()
    expect(d.setScore).toHaveBeenCalledWith('hot')
    expect(d.createFollowUp).toHaveBeenCalled()
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'draft' })
    expect(d.send).not.toHaveBeenCalled()
    expect(d.sendFacts).toHaveBeenCalledTimes(1) // only to pick text vs template for the draft
    expect((d.timeline as unknown as ReturnType<typeof vi.fn>).mock.calls.every((c: unknown[]) => String(c[1]).startsWith('Why:') || String(c[1]).includes('Why:'))).toBe(true)
  })

  it('autopilot sends only when every limit passes', async () => {
    const d = deps()
    const r = await runLead('autopilot', facts(), d)
    expect(d.send).toHaveBeenCalledWith('text', 'Hi Anu, just checking in on your enquiry.')
    expect(r.logged).toContainEqual({ action: 'send_message', status: 'sent' })
  })

  it.each([
    ['opted out', { optInStatus: 'opted_out' }],
    ['outside hours', { inWorkingHours: false }],
    ['customer wrote last', { lastSender: 'customer' as const }],
    ['daily cap', { sentTodayInWorkspace: 50 }],
    ['already messaged today', { sentToLeadLast24h: 1 }],
    ['lead lost', { leadLost: true }],
  ])('autopilot keeps a draft instead of sending: %s', async (_n, over) => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, ...over })) as never })
    const r = await runLead('autopilot', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'draft' })
  })

  it('a double sweep acts once: the second run finds every claim taken', async () => {
    const seen = new Set<string>()
    const first = deps({}, seen)
    const a = await runLead('autopilot', facts(), first)
    const second = deps({}, seen)
    const b = await runLead('autopilot', facts(), second)
    expect(a.logged.length).toBeGreaterThan(0)
    expect(b.logged).toEqual([])
    for (const k of WRITES) expect(second[k], k).not.toHaveBeenCalled()
  })

  it('AI budget used up: nothing is rated or drafted, and it says why', async () => {
    const d = deps({ assess: vi.fn(async () => 'budget' as const) as never })
    const r = await runLead('autopilot', facts(), d)
    expect(d.setScore).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
    expect(r.logged).toContainEqual({ action: 'qualify', status: 'skipped' })
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
  })

  it('a send that fails is recorded as skipped, not as sent', async () => {
    const d = deps({ send: vi.fn(async () => { throw new Error('Meta said no') }) as never })
    const r = await runLead('autopilot', facts(), d)
    expect(r.logged.find((l) => l.action === 'send_message')).toBeUndefined()
    expect(d.finish).toHaveBeenCalledWith('id-send_message', 'skipped', expect.any(String), expect.any(Object))
  })

  it('won / lost / closed leads are left alone in every mode', async () => {
    for (const mode of ['suggest', 'assist', 'autopilot'] as const) {
      const d = deps()
      expect((await runLead(mode, facts({ lost: true }), d)).logged).toEqual([])
      expect((await runLead(mode, facts({ status: 'closed' }), d)).logged).toEqual([])
    }
  })
})
