import { describe, expect, it, vi } from 'vitest'
import { runLead, type RunDeps } from './run'
import type { LeadFacts } from './plan'
import type { SendFacts } from './limits'

// S8 on the agent's run: no draft (and no AI call) for a customer who said
// no or a number WhatsApp stopped; a third template after two unanswered
// ones stays a draft.

const facts = (p: Partial<LeadFacts> = {}): LeadFacts => ({
  status: 'new', assignedTo: 'u1', lost: false, won: false, score: 'warm', hoursUntouched: 1, slaWarnHours: 0, slaBreachHours: 0,
  hasPendingFollowUp: true, customerMessages: 3, lastSender: 'agent', hoursSinceLastMessage: 30, qualifiedRecently: true, ...p,
})
const sendOk: Omit<SendFacts, 'mode'> = {
  optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
  windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'agent', humanActiveRecently: false,
  customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
}

function deps(send: Partial<SendFacts>): RunDeps & Record<string, ReturnType<typeof vi.fn>> {
  const seen = new Set<string>()
  return {
    claim: vi.fn(async (a: { action: string }) => (seen.has(a.action) ? null : (seen.add(a.action), `id-${a.action}`))),
    finish: vi.fn(async () => {}),
    assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'r', language: 'English', draft: 'Hi, any questions about the course?' })),
    assign: vi.fn(async () => null),
    setScore: vi.fn(async () => {}),
    createFollowUp: vi.fn(async () => ({ dueText: 'x' })),
    nudge: vi.fn(async () => {}),
    timeline: vi.fn(async () => {}),
    sendFacts: vi.fn(async () => ({ ...sendOk, ...send })),
    send: vi.fn(async () => {}),
    outwardOpen: vi.fn(async () => true),
    heldDraft: vi.fn(async () => null),
    claimDraft: vi.fn(async () => true),
    followUpTemplate: vi.fn(async () => ({ ok: true as const, name: 'follow_up', language: 'en', params: [], text: 'Still here to help.' })),
  } as never
}

describe('S8 on the Lead AI run', () => {
  it.each([
    ['said not interested', { notInterested: true }, 'not_interested'],
    ['opted out of marketing on WhatsApp', { metaStop: 'opted_out_marketing' as const }, 'meta_opted_out'],
    ['number cannot receive messages', { metaStop: 'unreachable' as const }, 'meta_unreachable'],
  ])('%s: no draft, no AI call, nothing sent', async (_n, over, code) => {
    for (const mode of ['assist', 'autopilot'] as const) {
      const d = deps(over)
      const r = await runLead(mode, facts(), d)
      expect(d.assess).not.toHaveBeenCalled()
      expect(d.send).not.toHaveBeenCalled()
      expect(r.logged).not.toContainEqual({ action: 'draft_message', status: 'draft' })
      const finished = (d.finish as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) => c[0] === 'id-draft_message')
      expect(String(finished?.[2])).toContain(`(${code})`)
    }
  })

  it('outside 24 hours, a third template after two unanswered stays a draft', async () => {
    const d = deps({ windowOpen: false, templatesSinceCustomer: 2, hoursSinceLastTemplate: 100 })
    const r = await runLead('autopilot', facts(), d)
    expect(d.send).not.toHaveBeenCalled()
    expect(r.logged).toContainEqual({ action: 'draft_message', status: 'draft' })
  })

  it('a clean case still sends', async () => {
    const d = deps({ templatesSinceCustomer: 0, notInterested: false, metaStop: null })
    await runLead('autopilot', facts(), d)
    expect(d.send).toHaveBeenCalledWith('text', 'Hi, any questions about the course?')
  })
})
