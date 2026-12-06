import { describe, expect, it, vi } from 'vitest'
import { NO_TEMPLATE_REASON } from './channels'
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

/** What the Lead AI agent tells the team (stuck / needs_advice / error), and that a failed alert never stops the run. */
const quiet: LeadFacts = {
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 5, slaWarnHours: 24, slaBreachHours: 72,
  hasPendingFollowUp: true, customerMessages: 1, lastSender: 'agent', hoursSinceLastMessage: 5, qualifiedRecently: true,
}
const waiting: LeadFacts = { ...quiet, lastSender: 'customer', hoursSinceLastMessage: 5 }
const overdue: LeadFacts = { ...quiet, hoursUntouched: 100 }
const cold: LeadFacts = { ...quiet, hoursUntouched: 30 }
const draftDue: LeadFacts = { ...quiet, hoursSinceLastMessage: 30 }
const rateDue: LeadFacts = { ...quiet, customerMessages: 3, qualifiedRecently: false }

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

describe('stuck', () => {
  it('a customer waiting for a reply: one stuck alert, with the time they started waiting', async () => {
    const d = deps()
    await runLead('assist', waiting, d)
    expect(d.alert).toHaveBeenCalledTimes(1)
    const a = (d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(a).toMatchObject({ kind: 'stuck', sinceCustomer: true })
    expect(a.actions.length).toBeGreaterThanOrEqual(1)
    expect(a.actions.length).toBeLessThanOrEqual(2)
    expect(a.why).toMatch(/waiting/i)
  })
  it('a lead past the overdue limit: one stuck alert', async () => {
    const d = deps()
    await runLead('assist', overdue, d)
    expect(d.alert).toHaveBeenCalledTimes(1)
    expect((d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ kind: 'stuck' })
  })
  it('only "going cold" is not worth an alert', async () => {
    const d = deps()
    await runLead('assist', cold, d)
    expect(d.nudge).toHaveBeenCalled()
    expect(d.alert).not.toHaveBeenCalled()
  })
  it('the nudge was already sent today (claim taken): no second alert', async () => {
    const d = deps({ claim: vi.fn(async () => null) })
    await runLead('assist', waiting, d)
    expect(d.alert).not.toHaveBeenCalled()
  })
  it('team hours closed: no nudge, so no alert', async () => {
    const d = deps({ outwardOpen: vi.fn(async () => false) })
    await runLead('assist', waiting, d)
    expect(d.alert).not.toHaveBeenCalled()
  })
  it('Suggest mode writes nothing and alerts nobody', async () => {
    const d = deps()
    await runLead('suggest', waiting, d)
    expect(d.alert).not.toHaveBeenCalled()
  })
})

describe('needs_advice: a send that cannot go out', () => {
  const closedWindow = { ...base, windowOpen: false }
  for (const code of ['outside_window', 'template_whatsapp_only', 'no_template'] as const) {
    it(`a draft skipped for "${code}": one needs_advice alert`, async () => {
      const d = deps({
        sendFacts: vi.fn(async () => closedWindow),
        followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: `reason ${code}`, code })),
      })
      const r = await runLead('assist', draftDue, d)
      expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
      expect(d.alert).toHaveBeenCalledTimes(1)
      const a = (d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expect(a).toMatchObject({ kind: 'needs_advice', why: `reason ${code}` })
      expect(a.actions.length).toBeGreaterThanOrEqual(1)
      expect(a.actions.length).toBeLessThanOrEqual(2)
    })
  }
  it('the "no template chosen" reason is recognised even from callers that send no code', async () => {
    const d = deps({
      sendFacts: vi.fn(async () => closedWindow),
      followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: NO_TEMPLATE_REASON })),
    })
    await runLead('assist', draftDue, d)
    expect(d.alert).toHaveBeenCalledTimes(1)
  })
  it('any other reason (a template that is not approved, no safe text) is not advice', async () => {
    const d = deps({
      sendFacts: vi.fn(async () => closedWindow),
      followUpTemplate: vi.fn(async () => ({ ok: false as const, reason: 'bad' })),
    })
    await runLead('assist', draftDue, d)
    expect(d.alert).not.toHaveBeenCalled()
  })
  it('a held Autopilot send blocked by the channel window: needs_advice', async () => {
    const d = deps({ sendFacts: vi.fn(async () => ({ ...base, channel: 'instagram', windowOpen: false, kind: 'template', hasApprovedTemplate: false })), assess: vi.fn(async () => ({ score: 'warm', reason: 'ok', language: 'English', draft: 'Hi' })) })
    // A draft held earlier is re-delivered; claim() says the draft exists already.
    ;(d.claim as ReturnType<typeof vi.fn>).mockImplementation(async (a: { action: string }) => (a.action === 'draft_message' ? null : 'x'))
    ;(d.heldDraft as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'd1', payload: { text: 'Hi', kind: 'text', held: 'outside_hours' } })
    ;(d.sendFacts as ReturnType<typeof vi.fn>).mockResolvedValue({ ...base, channel: 'instagram', windowOpen: false })
    await runLead('autopilot', draftDue, d)
    expect(d.send).not.toHaveBeenCalled()
    expect(d.alert).toHaveBeenCalledTimes(1)
    expect((d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ kind: 'needs_advice' })
  })
})

describe('needs_advice: the AI budget', () => {
  it('over budget: ONE workspace-wide alert, even when two steps need the assessment', async () => {
    const d = deps({ assess: vi.fn(async () => 'budget') })
    const f: LeadFacts = { ...draftDue, customerMessages: 3, qualifiedRecently: false }
    await runLead('assist', f, d)
    expect(d.assess).toHaveBeenCalledTimes(1)
    expect(d.alert).toHaveBeenCalledTimes(1)
    expect((d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ kind: 'needs_advice', workspaceWide: true })
  })
  it('Suggest mode: no alert', async () => {
    const d = deps({ assess: vi.fn(async () => 'budget') })
    await runLead('suggest', rateDue, d)
    expect(d.alert).not.toHaveBeenCalled()
  })
})

describe('error', () => {
  it('a send that throws: one error alert with no raw error text, and the draft is kept', async () => {
    const d = deps({ send: vi.fn(async () => { throw new Error('Meta 131047 at graph.facebook.com token=abc') }) })
    await runLead('autopilot', draftDue, d)
    expect(d.alert).toHaveBeenCalledTimes(1)
    const a = (d.alert as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(a).toMatchObject({ kind: 'error' })
    expect(JSON.stringify(a)).not.toMatch(/graph\.facebook|token|131047/)
  })
})

describe('an alert can never break the run', () => {
  it('alert throws: the nudge still counts and the run finishes', async () => {
    const d = deps({ alert: vi.fn(async () => { throw new Error('telegram down') }) })
    const r = await runLead('assist', waiting, d)
    expect(r.logged).toContainEqual({ action: 'nudge', status: 'done' })
  })
  it('no alert dependency (older callers): nothing happens', async () => {
    const d = deps()
    delete (d as { alert?: unknown }).alert
    const r = await runLead('assist', waiting, d)
    expect(r.logged).toContainEqual({ action: 'nudge', status: 'done' })
  })
})

describe('email without an address', () => {
  it('the draft is skipped with a plain reason: no AI call, no send, no throw', async () => {
    const d = deps({ channel: 'email', sendFacts: vi.fn(async () => ({ ...base, channel: 'email', customerStarted: true, hasEmail: false })) })
    const r = await runLead('autopilot', draftDue, d)
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'skipped' })
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'skipped', expect.stringMatching(/no email address/i))
    expect(d.assess).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('the pool setting', () => {
  it('assign() answering "left in the pool by setting" skips the step with that reason and assigns nobody', async () => {
    const f: LeadFacts = { ...quiet, assignedTo: null }
    const d = deps({ assign: vi.fn(async () => ({ userId: null, reason: 'Left in the pool by setting.' })) })
    const r = await runLead('assist', f, d)
    expect(r.logged).toContainEqual({ action: 'assign', status: 'skipped' })
    expect(d.finish).toHaveBeenCalledWith('id-assign', 'skipped', 'Left in the pool by setting.')
    expect(d.timeline).not.toHaveBeenCalledWith('Agent assigned this lead', expect.anything())
  })
})

describe('the draft records its chat', () => {
  it('conversation_id and channel go into the draft so Approve sends on that chat', async () => {
    const d = deps({ conversationId: 'cv9', channel: 'telegram', sendFacts: vi.fn(async () => ({ ...base, channel: 'telegram', customerStarted: true })) })
    await runLead('assist', draftDue, d)
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'draft', expect.any(String), expect.objectContaining({ channel: 'telegram', conversation_id: 'cv9' }))
  })
})
