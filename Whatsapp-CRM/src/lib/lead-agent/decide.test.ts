import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  lead: null as Record<string, unknown> | null,
  claimCount: 1,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  findFirstWheres: [] as Array<Record<string, unknown>>,
  send: vi.fn(async () => {}),
  sendFacts: { windowOpen: true, optInStatus: 'opted_in' } as Record<string, unknown>,
  template: null as string | null,
  timelineFails: false,
  otherConversation: false,
  conversationWheres: [] as Array<Record<string, unknown>>,
  buildDepsArgs: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: (a: { where: Record<string, unknown> }) => { h.findFirstWheres.push(a.where); return Promise.resolve(h.action && a.where.account_id === h.action.account_id ? h.action : null) },
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        h.updates.push(a)
        const claiming = a.where.status === 'draft' || (Array.isArray((a.where.status as { in?: unknown })?.in))
        return Promise.resolve({ count: claiming ? h.claimCount : 1 })
      },
    },
    lead: { findFirst: (a: { where: Record<string, unknown> }) => { h.findFirstWheres.push(a.where); return Promise.resolve(h.lead && a.where.account_id === h.lead.account_id ? h.lead : null) } },
    // the customer's chats: is one of them another agent's? (added with the who-can-see fix)
    conversation: { findFirst: (a: { where: Record<string, unknown> }) => { h.conversationWheres.push(a.where); return Promise.resolve(h.otherConversation ? { id: 'c-other' } : null) } },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: h.template, templateLanguage: null }) }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: {} }),
  buildDeps: (args: Record<string, unknown>) => { h.buildDepsArgs.push(args); return Promise.resolve({
    sendFacts: () => Promise.resolve(h.sendFacts),
    send: h.send,
    timeline: () => (h.timelineFails ? Promise.reject(new Error('db hiccup')) : Promise.resolve()),
    setScore: () => Promise.resolve(),
  }) },
}))

import { applySuggestion, approveDraft, DecideError, rejectAction } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
const sup = { userId: 'boss', role: 'supervisor' as const }

beforeEach(() => {
  h.updates = []; h.findFirstWheres = []; h.claimCount = 1; h.send.mockClear(); h.template = null; h.timelineFails = false; h.otherConversation = false; h.conversationWheres = []; h.buildDepsArgs = []
  h.sendFacts = { windowOpen: true, optInStatus: 'opted_in' }
  h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'quiet', payload: { text: 'Hi Anu' } }
  h.lead = { id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x' }
})

describe('approving a draft', () => {
  it('sends the text once and marks it sent', async () => {
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledWith('text', 'Hi Anu')
    expect(h.updates.at(-1)?.data.status).toBe('sent')
  })
  it('sends the edited text, not the draft', async () => {
    await approveDraft('acc', 'a1', agent, '  Hello Anu, any questions?  ')
    expect(h.send).toHaveBeenCalledWith('text', 'Hello Anu, any questions?')
  })
  it('another workspace cannot reach it (loaded with its own account id)', async () => {
    await expect(approveDraft('other-acc', 'a1', sup)).rejects.toMatchObject({ status: 404 })
    expect(h.send).not.toHaveBeenCalled()
  })
  it('an agent cannot approve a draft on a colleague\'s lead; a supervisor can', async () => {
    h.lead = { ...h.lead!, assigned_to: 'someone-else' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 403 })
    await approveDraft('acc', 'a1', sup)
    expect(h.send).toHaveBeenCalledTimes(1)
  })
  it('a second click sends nothing (409)', async () => {
    h.claimCount = 0
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 409 })
    expect(h.send).not.toHaveBeenCalled()
  })
  it('outside 24 hours without a chosen template it stays a draft', async () => {
    h.sendFacts = { windowOpen: false, optInStatus: 'opted_in' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toBeInstanceOf(DecideError)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates.at(-1)?.data.status).toBe('draft')
  })
  it('a template is never sent to an opted-out contact', async () => {
    h.template = 't'
    h.sendFacts = { windowOpen: false, optInStatus: 'opted_out' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 409 })
    expect(h.send).not.toHaveBeenCalled()
  })
  it('a failed send goes back to draft with a plain message', async () => {
    h.send.mockRejectedValueOnce(new Error('Meta 131047 at graph.facebook.com'))
    const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
    expect(err.status).toBe(502)
    expect(err.message).not.toContain('graph.facebook.com')
    expect(h.updates.at(-1)?.data.status).toBe('draft')
  })
  it('refuses an empty or over-long message', async () => {
    await expect(approveDraft('acc', 'a1', agent, '   ')).rejects.toMatchObject({ status: 400 })
    await expect(approveDraft('acc', 'a1', agent, 'x'.repeat(1001))).rejects.toMatchObject({ status: 400 })
  })
  it('only message drafts can be approved', async () => {
    h.action = { ...h.action!, action: 'qualify' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 400 })
  })
})

describe('rejecting', () => {
  it('claims with a conditional update, scoped to the account', async () => {
    await rejectAction('acc', 'a1', agent)
    expect(h.updates[0].where).toMatchObject({ id: 'a1', account_id: 'acc' })
    expect(h.updates[0].data.status).toBe('rejected')
  })
})

/**
 * Bugs found in review (2026-12-06): (1) a hiccup AFTER the message went out
 * (timeline note, status write) put the draft back to "draft", so a second
 * Approve sent the customer the same message twice; (2) a person who wrote
 * STOP inside the 24-hour window could still be sent a plain text.
 */
describe('approving never double-sends or ignores STOP', () => {
  it('a failure after the send does not put it back to draft', async () => {
    h.timelineFails = true
    await approveDraft('acc', 'a1', agent).catch(() => {})
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.updates.some((u) => u.data.status === 'draft')).toBe(false)
  })
  it('a text is never sent to an opted-out contact, even inside 24 hours', async () => {
    h.sendFacts = { windowOpen: true, optInStatus: 'opted_out' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 409 })
    expect(h.send).not.toHaveBeenCalled()
  })
})

/**
 * Review 2026-12-06. (1) A draft shown as text, approved after the 24-hour
 * window closed, sent the settings template while recording the text as sent;
 * an edited text on a template draft was also silently dropped.
 */
describe('approving tells the truth about what is sent', () => {
  const templateDraft = { kind: 'template', template: 'follow_up', template_language: 'en', params: ['Anu'], text: 'Hi Anu, we are still here to help.' }
  beforeEach(() => { h.action = { ...h.action!, payload: { ...templateDraft } } })

  it('a template draft sends exactly the shown template and records exactly that', async () => {
    h.sendFacts = { windowOpen: false, optInStatus: 'opted_in' }
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledWith('template', 'Hi Anu, we are still here to help.', expect.objectContaining({ name: 'follow_up', params: ['Anu'] }))
    expect(h.updates.at(-1)?.data).toMatchObject({ status: 'sent', payload: { kind: 'template', text: 'Hi Anu, we are still here to help.', edited: false } })
  })
  it('an edited text on a template draft is refused (400) and nothing is sent', async () => {
    h.sendFacts = { windowOpen: false, optInStatus: 'opted_in' }
    await expect(approveDraft('acc', 'a1', agent, 'Something completely different')).rejects.toMatchObject({ status: 400 })
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates.some((u) => u.data.status === 'sent')).toBe(false)
  })
  it('a template draft is still the template if the window opened since', async () => {
    h.sendFacts = { windowOpen: true, optInStatus: 'opted_in' }
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledWith('template', 'Hi Anu, we are still here to help.', expect.any(Object))
  })
  it('a text draft whose window closed since is NOT swapped for a template: refused, stays a draft', async () => {
    h.action = { ...h.action!, payload: { kind: 'text', text: 'Hi Anu, one more thing' } }
    h.template = 'follow_up'
    h.sendFacts = { windowOpen: false, optInStatus: 'opted_in' }
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 409 })
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates.some((u) => u.data.status === 'sent')).toBe(false)
    expect(h.updates.at(-1)?.data.status).toBe('draft')
  })
})

/**
 * Review 2026-12-06 (who-can-see): the Inbox shows an agent only the chats
 * assigned to them, but the agent could approve / reject / apply on a pool
 * lead whose chat belongs to a colleague.
 */
describe('an agent cannot act on a lead whose chat is a colleague\'s', () => {
  beforeEach(() => { h.lead = { ...h.lead!, assigned_to: null, contact_id: 'ct1' } })

  it('approve is refused (403) and nothing is sent', async () => {
    h.otherConversation = true
    await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 403 })
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates).toEqual([])
  })
  it('reject is refused too', async () => {
    h.otherConversation = true
    await expect(rejectAction('acc', 'a1', agent)).rejects.toMatchObject({ status: 403 })
    expect(h.updates).toEqual([])
  })
  it('apply is refused too', async () => {
    h.otherConversation = true
    h.action = { ...h.action!, action: 'qualify', status: 'suggested', payload: { score: 'hot' } }
    await expect(applySuggestion('acc', 'a1', agent)).rejects.toMatchObject({ status: 403 })
    expect(h.updates).toEqual([])
  })
  it('the check looks only for chats of this account and contact, assigned to somebody else', async () => {
    await approveDraft('acc', 'a1', agent)
    expect(h.conversationWheres[0]).toMatchObject({ account_id: 'acc', contact_id: 'ct1' })
    expect(JSON.stringify(h.conversationWheres[0])).toContain('me')
  })
  it('a pool lead with an unassigned chat, or the agent\'s own chat, is fine', async () => {
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledTimes(1)
  })
  it('a supervisor is not limited by chat assignment', async () => {
    h.otherConversation = true
    await approveDraft('acc', 'a1', sup)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.conversationWheres).toEqual([])
  })
})

describe('a human approval is sent as the approver', () => {
  it('buildDeps is told who approved', async () => {
    await approveDraft('acc', 'a1', agent)
    expect(h.buildDepsArgs[0]).toMatchObject({ actorUserId: 'me' })
  })
})

/**
 * Step 4: Suggest records what Assist / Autopilot would have done as practice_*
 * rows, the rehearsal the Practice report compares with the team. They are a
 * record, not a to-do: nobody may apply or reject one (that would also bend the
 * report), and nothing is claimed or written when it is tried.
 */
describe('practice rows (the Suggest rehearsal)', () => {
  for (const action of ['practice_assign', 'practice_follow_up', 'practice_nudge', 'practice_draft']) {
    it(`${action}: apply and reject are refused, nothing written`, async () => {
      h.action = { ...h.action!, action, status: 'suggested', payload: { practice: true, text: 'Hi Anu' } }
      await expect(applySuggestion('acc', 'a1', agent)).rejects.toMatchObject({ status: 400 })
      await expect(rejectAction('acc', 'a1', agent)).rejects.toMatchObject({ status: 400 })
      await expect(approveDraft('acc', 'a1', agent)).rejects.toMatchObject({ status: 400 })
      expect(h.updates).toEqual([])
      expect(h.send).not.toHaveBeenCalled()
    })
  }
})
