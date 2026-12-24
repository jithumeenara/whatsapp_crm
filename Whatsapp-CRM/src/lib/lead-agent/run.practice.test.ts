/**
 * Step 4 (owner decision 2026-12-24): Suggest is the full rehearsal. It records
 * what Assist / Autopilot would have done — assign, follow-up, nudge, and the
 * exact message it would have sent — and does none of it: no assign, no score,
 * no follow-up, no nudge, no alert, no send. The practice rows are claimed like
 * every other row (once per lead, action and day), stay out of `logged` (that
 * list is what really happened) and are refused by Apply / Reject.
 */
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

type Claim = { action: string; status: string; reason: string; payload?: Record<string, unknown> }

function deps(over: Partial<RunDeps> = {}, seen = new Set<string>()) {
  const d = {
    channel: 'whatsapp',
    conversationId: 'conv-1',
    alert: vi.fn(async () => {}),
    claim: vi.fn(async (a: Claim) => (seen.has(a.action) ? null : (seen.add(a.action), `id-${a.action}`))),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'hot' as const, reason: 'Asked for the fee and a visit.', language: 'English', draft: 'Hi Anu, just checking in on your enquiry.' })),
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
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: ['Anu'], text: 'Hi Anu, we are still here to help with your enquiry.' })),
    onWaiting: vi.fn(async () => true),
    ...over,
  }
  return d as unknown as RunDeps & Record<string, ReturnType<typeof vi.fn>>
}

const WRITES = ['assign', 'setScore', 'createFollowUp', 'nudge', 'timeline', 'send', 'claimDraft', 'heldDraft', 'alert', 'onWaiting'] as const
const spy = (x: unknown) => x as ReturnType<typeof vi.fn>
const claims = (d: ReturnType<typeof deps>): Claim[] => spy(d.claim).mock.calls.map((c: unknown[]) => c[0] as Claim)
const claimOf = (d: ReturnType<typeof deps>, action: string) => claims(d).find((c) => c.action === action)
/** The practice message as recorded: the payload the row was finished with. */
const draftOf = (d: ReturnType<typeof deps>) =>
  (spy(d.finish).mock.calls as unknown[][]).find((c) => c[0] === 'id-practice_draft')?.[3] as Record<string, unknown> | undefined

describe('Suggest is the full rehearsal', () => {
  it('records what Assist / Autopilot would do, and does none of it', async () => {
    const d = deps()
    const r = await runLead('suggest', facts(), d)
    const practised = claims(d).filter((c) => c.action.startsWith('practice_')).map((c) => c.action).sort()
    expect(practised).toEqual(['practice_assign', 'practice_draft', 'practice_follow_up', 'practice_nudge'])
    for (const c of claims(d).filter((c) => c.action.startsWith('practice_'))) {
      expect(c.status).toBe('suggested')
      expect(c.payload).toMatchObject({ practice: true })
    }
    for (const k of WRITES) expect(d[k], k).not.toHaveBeenCalled()
    // `logged` stays what really happened in Suggest: the card and the rating.
    expect(r.logged.map((l) => l.action).sort()).toEqual(['next_action', 'qualify'])
    expect((r.practiced ?? []).map((l) => l.action).sort()).toEqual(['practice_assign', 'practice_draft', 'practice_follow_up', 'practice_nudge'])
  })

  it('the practice message is the exact text Assist would have drafted, for this chat, and says whether Autopilot would send it', async () => {
    const d = deps()
    await runLead('suggest', facts(), d)
    expect(draftOf(d)).toMatchObject({
      practice: true, kind: 'text', text: 'Hi Anu, just checking in on your enquiry.', language: 'English',
      channel: 'whatsapp', conversation_id: 'conv-1', would_send: true,
    })
  })

  it('one AI call serves the rating and the message (asked with a draft only when a text could go out)', async () => {
    const d = deps()
    await runLead('suggest', facts(), d)
    expect(d.assess).toHaveBeenCalledTimes(1)
    expect(d.assess).toHaveBeenCalledWith(true)
    expect(claimOf(d, 'qualify')).toMatchObject({ status: 'suggested', payload: { score: 'hot' } })
  })

  it('no draft step: the rating call asks for no message, as before', async () => {
    const d = deps()
    await runLead('suggest', facts({ hoursSinceLastMessage: 1 }), d)
    expect(d.assess).toHaveBeenCalledTimes(1)
    expect(d.assess).toHaveBeenCalledWith(false)
    expect(claimOf(d, 'practice_draft')).toBeUndefined()
  })

  it('outside 24 hours the practice message is the follow-up template (no AI text written)', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, windowOpen: false })) })
    await runLead('suggest', facts(), d)
    expect(d.assess).toHaveBeenCalledWith(false)
    expect(draftOf(d)).toMatchObject({
      practice: true, kind: 'template', template: 'follow_up', text: 'Hi Anu, we are still here to help with your enquiry.',
    })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('Autopilot would have held it: the practice says so, with the reason code', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, sentToLeadLast24h: 1 })) })
    await runLead('suggest', facts(), d)
    const p = draftOf(d)
    expect(p).toMatchObject({ practice: true, would_send: false })
    expect(typeof p?.held).toBe('string')
  })

  it('a customer who said no gets no practice message either; the row says why', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, notInterested: true })) })
    await runLead('suggest', facts(), d)
    expect(d.assess).toHaveBeenCalledTimes(1) // one call, shared with the rating; its draft is not used
    // As in Assist, a stopped customer is not even drafted for: skipped, with the reason, and no text kept.
    expect(d.finish).toHaveBeenCalledWith('id-practice_draft', 'skipped', expect.stringContaining('(not_interested)'), expect.objectContaining({ practice: true }))
    expect(draftOf(d)).not.toHaveProperty('text')
    expect(draftOf(d)).not.toHaveProperty('would_send')
    expect(d.send).not.toHaveBeenCalled()
  })

  it('a waiting customer: the would-be nudge is recorded, and nobody is pushed or alerted', async () => {
    const d = deps()
    await runLead('suggest', facts({ lastSender: 'customer', hoursSinceLastMessage: 5, assignedTo: 'u1', hasPendingFollowUp: true }), d)
    expect(claimOf(d, 'practice_nudge')).toMatchObject({ status: 'suggested', payload: { practice: true, topic: 'waiting' } })
    expect(d.nudge).not.toHaveBeenCalled()
    expect(d.alert).not.toHaveBeenCalled()
    expect(d.onWaiting).not.toHaveBeenCalled()
  })

  it('team off: nudge and message practice wait for working hours, like the real thing', async () => {
    const d = deps({ outwardOpen: vi.fn(async () => false) })
    await runLead('suggest', facts({ lastSender: 'customer', hoursSinceLastMessage: 5 }), d)
    expect(claimOf(d, 'practice_nudge')).toBeUndefined()
    expect(claimOf(d, 'practice_draft')).toBeUndefined()
  })

  it('a second sweep the same day practises nothing again', async () => {
    const seen = new Set<string>()
    await runLead('suggest', facts(), deps({}, seen))
    const second = deps({}, seen)
    const r = await runLead('suggest', facts(), second)
    expect(r.practiced ?? []).toEqual([])
    expect(claims(second).filter((c) => c.action.startsWith('practice_')).length).toBe(4) // tried, all taken
  })

  it('AI budget used up: no practice message, no alert (Suggest alerts nobody)', async () => {
    const d = deps({ assess: vi.fn(async () => 'budget' as const) })
    await runLead('suggest', facts(), d)
    expect(d.finish).toHaveBeenCalledWith('id-practice_draft', 'skipped', 'The monthly AI budget is used up.', expect.objectContaining({ practice: true }))
    expect(d.alert).not.toHaveBeenCalled()
  })

  it('writing the practice message throws: the row is closed with a reason, never left blank, and the run goes on', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, windowOpen: false })), followUpTemplate: vi.fn(async () => { throw new Error('db hiccup') }) })
    const r = await runLead('suggest', facts(), d)
    expect(d.finish).toHaveBeenCalledWith('id-practice_draft', 'skipped', 'The message could not be prepared.', expect.objectContaining({ practice: true }))
    expect(r.practiced).toContainEqual({ action: 'practice_draft', status: 'skipped' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('Assist and Autopilot practise nothing: they do the real thing', async () => {
    for (const mode of ['assist', 'autopilot'] as const) {
      const d = deps()
      const r = await runLead(mode, facts(), d)
      expect(claims(d).some((c) => c.action.startsWith('practice_')), mode).toBe(false)
      expect(r.practiced ?? []).toEqual([])
    }
  })
})

/**
 * Owner 2026-12-24 ("fix all"): the rehearsal must not cost more AI than
 * Suggest did before. Suggest made one AI call only when a lead was due a
 * rating; the practice message rides on that same call and never adds one.
 * And a customer who said no is never asked a message for, in any mode.
 */
describe('the rehearsal adds no AI cost', () => {
  it('no rating due: no AI call at all; the practice message is recorded as not written, with whether it would go', async () => {
    const d = deps()
    await runLead('suggest', facts({ qualifiedRecently: true }), d)
    expect(d.assess).not.toHaveBeenCalled()
    const p = draftOf(d)
    expect(p).toMatchObject({ practice: true, kind: 'text', not_written: true, would_send: true })
    expect(p).not.toHaveProperty('text')
  })
  it('no rating due, outside 24 hours: the template is still the practice message (it costs nothing)', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, windowOpen: false })) })
    await runLead('suggest', facts({ qualifiedRecently: true }), d)
    expect(d.assess).not.toHaveBeenCalled()
    expect(draftOf(d)).toMatchObject({ practice: true, kind: 'template', text: 'Hi Anu, we are still here to help with your enquiry.' })
  })
  for (const mode of ['suggest', 'assist', 'autopilot'] as const) {
    it(`${mode}: a customer who said no - the rating call asks for no message`, async () => {
      const d = deps({ sendFacts: vi.fn(async () => ({ ...sendOk, notInterested: true })) })
      await runLead(mode, facts(), d)
      expect(d.assess).toHaveBeenCalledTimes(1)
      expect(d.assess).toHaveBeenCalledWith(false)
    })
  }
})

describe('no message is asked of the model when none could be written', () => {
  it('email lead with no address: the rating call asks for no message', async () => {
    const d = deps({ channel: 'email', sendFacts: vi.fn(async () => ({ ...sendOk, hasEmail: false, customerStarted: true })) })
    await runLead('assist', facts(), d)
    expect(d.assess).toHaveBeenCalledWith(false)
  })
  it('a chat the customer has not started (Telegram): the rating call asks for no message', async () => {
    const d = deps({ channel: 'telegram', sendFacts: vi.fn(async () => ({ ...sendOk, customerStarted: false })) })
    await runLead('assist', facts(), d)
    expect(d.assess).toHaveBeenCalledWith(false)
  })
})
