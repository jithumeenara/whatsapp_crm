import { describe, expect, it, vi } from 'vitest'

// Step 6c: a draft written in the style of replies that won sales says so in its record.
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

describe('draft in the winning style', () => {
  it('the draft record carries how many won sales its style came from', async () => {
    const d = deps({ assess: vi.fn(async () => ({ score: 'warm' as const, reason: 'Asked about the course.', language: 'English', draft: 'Would a short visit suit you?', styleWon: 14 })) as never })
    await runLead('assist', facts(), d)
    expect(d.finish).toHaveBeenCalledWith('id-draft_message', 'draft', expect.any(String), expect.objectContaining({ text: 'Would a short visit suit you?', style_won: 14 }))
  })
  it('no learned style: no such field', async () => {
    const d = deps()
    await runLead('assist', facts(), d)
    const call = (d.finish as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) => c[0] === 'id-draft_message')
    expect(call?.[3]).not.toHaveProperty('style_won')
  })
})
