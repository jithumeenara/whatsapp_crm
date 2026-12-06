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
    // added with the template-draft / claim-before-send / working-hours fixes
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: ['Anu'], text: 'Hi Anu, we are still here to help with your enquiry.' })),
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

/**
 * Review 2026-12-06. (1) Outside 24 hours only a template can be sent, but the
 * agent wrote an AI text, showed that, and sent the template instead; (5)
 * Autopilot sent while the draft was still 'draft', so a staff Approve at the
 * same moment could send it twice; (2) nudges/drafts went out at any hour.
 */
const closedWindow = { ...sendOk, windowOpen: false }
describe('outside the 24-hour window the draft IS the template', () => {
  it('asks the AI for no draft, and stages the template with its name and filled text', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...closedWindow })) as never })
    await runLead('assist', facts(), d)
    for (const call of (d.assess as unknown as ReturnType<typeof vi.fn>).mock.calls) expect(call[0]).toBe(false)
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'draft', expect.any(String), expect.objectContaining({
      kind: 'template', template: 'follow_up', text: 'Hi Anu, we are still here to help with your enquiry.',
    }))
    expect(d.send).not.toHaveBeenCalled()
  })

  it('no template chosen: skipped with a plain reason, no AI draft, nothing sent', async () => {
    const reason = 'Outside 24 hours only an approved template can be sent — choose a follow-up template in Settings → AI Agents'
    const d = deps({
      sendFacts: vi.fn(async () => ({ ...closedWindow })) as never,
      followUpTemplate: vi.fn(async () => ({ ok: false as const, reason })) as never,
    })
    const r = await runLead('autopilot', facts(), d)
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'skipped', reason)
    for (const call of (d.assess as unknown as ReturnType<typeof vi.fn>).mock.calls) expect(call[0]).toBe(false)
    expect(d.send).not.toHaveBeenCalled()
  })

  it('autopilot sends exactly the template text staff would have seen, never an AI text', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...closedWindow })) as never })
    await runLead('autopilot', facts(), d)
    expect(d.send).toHaveBeenCalledTimes(1)
    expect(d.send).toHaveBeenCalledWith('template', 'Hi Anu, we are still here to help with your enquiry.', expect.objectContaining({ name: 'follow_up' }))
  })

  it('window open: an AI text draft is used, as before', async () => {
    const d = deps()
    await runLead('assist', facts(), d)
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'draft', expect.any(String), expect.objectContaining({ kind: 'text', text: 'Hi Anu, just checking in on your enquiry.' }))
  })
})

describe('autopilot claims the draft before it sends', () => {
  it('a staff Approve got there first: nothing is sent', async () => {
    const d = deps({ claimDraft: vi.fn(async () => false) as never })
    await runLead('autopilot', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
  })
  it('the claim happens before the send', async () => {
    const order: string[] = []
    const d = deps({
      claimDraft: vi.fn(async () => { order.push('claim'); return true }) as never,
      send: vi.fn(async () => { order.push('send') }) as never,
    })
    await runLead('autopilot', facts(), d)
    expect(order).toEqual(['claim', 'send'])
  })
  it('a failed send hands the draft back to staff', async () => {
    const d = deps({ send: vi.fn(async () => { throw new Error('no') }) as never })
    await runLead('autopilot', facts(), d)
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'draft', expect.any(String), expect.any(Object))
  })
})

describe('outward work waits for the team working hours', () => {
  it('hours closed: no nudge, no draft, no send — but internal steps still happen', async () => {
    const d = deps({ outwardOpen: vi.fn(async () => false) as never })
    const r = await runLead('autopilot', facts({ lastSender: 'customer', hoursSinceLastMessage: 5 }), d)
    expect(d.nudge).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
    expect(r.logged.map((l) => l.action)).not.toContain('nudge')
    expect(r.logged.map((l) => l.action)).not.toContain('draft_message')
    expect(d.createFollowUp).toHaveBeenCalled()
    // nothing was claimed for the skipped steps, so they run when hours open
    expect(d.claim).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'nudge' }))
    expect(d.claim).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'draft_message' }))
  })
  it('a draft held for outside_hours is sent on a later run without another AI call', async () => {
    const seen = new Set<string>(['draft_message'])
    const d = deps({
      heldDraft: vi.fn(async () => ({ id: 'held-1', payload: { kind: 'template', template: 'follow_up', template_language: 'en', params: ['Anu'], text: 'Hi Anu, held text', held: 'outside_hours' } })) as never,
      sendFacts: vi.fn(async () => ({ ...closedWindow })) as never,
    }, seen)
    await runLead('autopilot', facts(), d)
    expect(d.assess).not.toHaveBeenCalledWith(true)
    expect(d.send).toHaveBeenCalledWith('template', 'Hi Anu, held text', expect.objectContaining({ name: 'follow_up' }))
    expect(d.claimDraft).toHaveBeenCalledWith('held-1')
  })
  it('a held draft is not sent by Assist', async () => {
    const seen = new Set<string>(['draft_message'])
    const d = deps({ heldDraft: vi.fn(async () => ({ id: 'held-1', payload: { text: 'x', held: 'outside_hours' } })) as never }, seen)
    await runLead('assist', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
  })
})
