import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Step 7a: win back lost leads with the owner's offer — drafts only, the offer word for word, every stop respected. */
const h = vi.hoisted(() => ({
  sql: [] as string[],
  queryRows: [] as unknown[],
  contact: { name: 'Anu Mohan' } as { name: string } | null,
  template: null as { body_text: string } | null,
  budgetOver: false,
  aiReply: 'We would love to have you back.' as string | null,
  aiCalls: 0,
  offers: [] as unknown[],
  claims: [] as Array<Record<string, unknown>>,
  finishes: [] as unknown[][],
}))

const joinSql = (q: { strings?: readonly string[]; sql?: string }) => (q.sql ?? (q.strings ?? []).join('?')).replace(/\s+/g, ' ')
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: (q: { strings?: readonly string[]; sql?: string; values?: unknown[] }) => { h.sql.push(joinSql(q)); return Promise.resolve(h.queryRows.shift() ?? []) },
    $executeRaw: (q: { strings?: readonly string[]; sql?: string }) => { h.sql.push(joinSql(q)); return Promise.resolve(2) },
    contact: { findFirst: () => Promise.resolve(h.contact) },
    messageTemplate: { findFirst: () => Promise.resolve(h.template) },
    aiConfig: { findUnique: () => Promise.resolve({ temperature: 0.7, max_tokens: 500 }) },
    leadAgentOffer: {
      findMany: (a: { where: { ends_at?: { lte?: Date } } }) => Promise.resolve(a.where.ends_at?.lte ? [] : h.offers),
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    lead: { findFirst: () => Promise.resolve({ id: 'l1', account_id: 'acc', contact_id: 'ct1' }) },
  },
}))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: h.budgetOver }) }))
vi.mock('@/lib/ai/lead-summary', () => ({ buildSummaryTranscript: () => ({ text: 'customer: too costly', used: 1 }) }))
vi.mock('@/lib/ai/providers/registry', () => ({
  generateAiReplyWithFallback: () => { h.aiCalls++; return Promise.resolve({ reply: h.aiReply, usedProvider: 'x', usage: {} }) },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => Promise.resolve() }))
vi.mock('./store', () => ({
  claimAction: (a: Record<string, unknown>) => { h.claims.push(a); return Promise.resolve(`row${h.claims.length}`) },
  finishAction: (...a: unknown[]) => { h.finishes.push(a); return Promise.resolve() },
}))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  firstNameOf: (n: string | null | undefined) => (n ? n.split(' ')[0] : null),
  gatherFacts: () => Promise.resolve({ facts: {}, chat: { conversationId: 'c1', channel: 'whatsapp', rows: [] } }),
  buildDeps: () => Promise.resolve({ sendFacts: () => Promise.resolve({ ...open }) }),
}))

import { clearOfferDrafts, planDraft, safeOpening, winBackCandidates, winBackRound, winBackText, type OfferRow } from './win-back'

const open = { mode: 'assist', optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'closed', leadLost: true, leadWon: false, inWorkingHours: true, windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'agent', humanActiveRecently: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50 }
const offer: OfferRow = { id: 'o1', offer_text: 'Rs 2,000 off the fee until 31 January.', reasons: ['Budget Issue'], template: 'winback_jan', template_language: 'en', ends_at: new Date('2027-01-31') }
const now = new Date('2026-12-27T10:00:00Z')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const plan = (facts: Record<string, unknown>, extra: Record<string, unknown> = {}) => planDraft({ accountId: 'acc', now, offer, reason: 'Budget Issue', facts: { ...open, ...facts } as any, channel: 'whatsapp', conversationId: 'c1', rows: [], contactId: 'ct1', ...extra } as any)

beforeEach(() => {
  h.sql = []; h.queryRows = []; h.contact = { name: 'Anu Mohan' }; h.template = null; h.budgetOver = false
  h.aiReply = 'We would love to have you back.'; h.aiCalls = 0; h.offers = []; h.claims = []; h.finishes = []
})

describe('safeOpening: the AI sentence never carries a price, a date or a link', () => {
  it('a plain warm sentence is kept', () => {
    expect(safeOpening('  "We would love to have you back, Anu."  ')).toBe('We would love to have you back, Anu.')
  })
  it.each([
    ['a number', 'Join now and save 2000!'],
    ['a Malayalam digit', 'ഇപ്പോൾ ൨ ദിവസം മാത്രം'],
    ['a rupee sign', 'Only ₹ off now'],
    ['Rs', 'Save Rs. big today'],
    ['a percent', 'Get % off'],
    ['a link', 'See https://x.y'],
    ['a template slot', 'Hi {{1}}'],
    ['nothing', '  '],
    ['a superscript', 'Only x² left'],
    ['another currency sign', 'Just ₨ now'],
    ['a bare domain', 'Look at mydeal.com today'],
    ['an offer word', 'Great news, a discount for you'],
    ['a number in words', 'Two thousand off for you'],
    ['an email', 'Write to a@b'],
  ])('%s: dropped', (_n, s) => expect(safeOpening(s)).toBeNull())
  it('a full stop between sentences is not a domain', () => expect(safeOpening('Hi Anu. We would love to see you again.')).toBe('Hi Anu. We would love to see you again.'))
  it('only the first line is ever used', () => expect(safeOpening('Good to hear from you.\nPrice: 500')).toBe('Good to hear from you.'))
})

describe('winBackText: the offer goes out exactly as the owner wrote it', () => {
  it('opening, a blank line, then the offer', () => {
    expect(winBackText({ opening: 'We miss you.', firstName: 'Anu', offerText: ' Rs 2,000 off. ' })).toBe('We miss you.\n\nRs 2,000 off.')
  })
  it('no opening: a plain greeting with the first name, or "there"', () => {
    expect(winBackText({ opening: null, firstName: 'Anu', offerText: 'X' })).toBe('Hi Anu,\n\nX')
    expect(winBackText({ opening: null, firstName: null, offerText: 'X' })).toBe('Hi there,\n\nX')
  })
})

describe('planDraft: who gets a draft, and which', () => {
  it.each([
    ['said stop', { optInStatus: 'opted_out' }, /opted_out/],
    ['do-not-disturb', { doNotDisturb: true }, /dnd/],
    ['said not interested', { notInterested: true }, /not_interested/],
    ['WhatsApp marketing opt-out', { metaStop: 'opted_out_marketing' }, /meta_opted_out/],
    ['number cannot get WhatsApp', { metaStop: 'unreachable' }, /meta_unreachable/],
  ])('%s: no draft at all, no AI call', async (_n, facts, code) => {
    const r = await plan(facts)
    expect('skip' in r && r.skip).toMatch(code)
    expect(h.aiCalls).toBe(0)
  })
  it('inside 24 hours: the AI opening, then the offer word for word', async () => {
    const r = await plan({})
    expect(r).toMatchObject({ payload: { kind: 'text', text: `We would love to have you back.\n\n${offer.offer_text}`, win_back_offer_id: 'o1', win_back_reason: 'Budget Issue', channel: 'whatsapp', conversation_id: 'c1' } })
  })
  it('the AI slips a price in: its sentence is thrown away, the plain greeting is used', async () => {
    h.aiReply = 'Now only 1500 for you!'
    const r = await plan({})
    expect('payload' in r && r.payload.text).toBe(`Hi Anu,\n\n${offer.offer_text}`)
  })
  it('AI budget used up: no AI call, the plain greeting', async () => {
    h.budgetOver = true
    const r = await plan({})
    expect(h.aiCalls).toBe(0)
    expect('payload' in r && r.payload.text).toBe(`Hi Anu,\n\n${offer.offer_text}`)
  })
  it('after 24 hours on WhatsApp: the offer\'s approved template, first name filled in, no AI', async () => {
    h.template = { body_text: 'Hi {{1}}, we have a new fee offer this month.' }
    const r = await plan({ windowOpen: false })
    expect(r).toMatchObject({ payload: { kind: 'template', template: 'winback_jan', params: ['Anu'], text: 'Hi Anu, we have a new fee offer this month.' } })
    expect(h.aiCalls).toBe(0)
  })
  it('after 24 hours and the offer has no template: skipped with the reason', async () => {
    const r = await plan({ windowOpen: false }, { offer: { ...offer, template: null } })
    expect('skip' in r && r.skip).toMatch(/no WhatsApp template/)
  })
  it('a template with two variables: skipped', async () => {
    h.template = { body_text: 'Hi {{1}}, {{2}}' }
    expect('skip' in (await plan({ windowOpen: false }))).toBe(true)
  })
  it('after 24 hours on Instagram: nothing can be sent, skipped', async () => {
    const r = await plan({ windowOpen: false, channel: 'instagram' }, { channel: 'instagram' })
    expect('skip' in r && r.skip).toMatch(/24 hours/)
  })
  it('website chat the customer never wrote on: skipped', async () => {
    const r = await plan({ customerStarted: false, channel: 'website' }, { channel: 'website' })
    expect('skip' in r && r.skip).toMatch(/not written/)
  })
  it('no chat at all: skipped', async () => {
    expect('skip' in (await plan({}, { conversationId: null }))).toBe(true)
  })
})

describe('winBackCandidates: who an offer may go to', () => {
  it('lost (not won) for the offer\'s reasons in 180 days, one per person, never twice, nobody with an open lead or a win-back in 90 days', async () => {
    await winBackCandidates('acc', offer, now, 5)
    const q = h.sql[0]
    expect(q).toContain("l.status = 'closed'")
    expect(q).toContain('l.converted_at IS NULL')
    expect(q).toContain('l.lost_reason_key = ANY(?::text[])')
    expect(q).toContain('l.is_hidden = false')
    expect(q).toContain('DISTINCT ON (l.contact_id)')
    expect(q).toContain("o.status <> 'closed'")
    expect(q).toContain('w.converted_at > l.lost_at')
    expect(q).toContain('q.contact_id = l.contact_id AND a.day_key = ?')
    expect(q).toContain("a.payload->>'win_back_offer_id' IS NOT NULL")
    expect(q).toContain("a.status IN ('draft', 'approved', 'sent', 'rejected')")
    expect(q).toContain('l.account_id = ?::uuid')
  })
  it('no room left, or no reasons: no query', async () => {
    expect(await winBackCandidates('acc', offer, now, 0)).toEqual([])
    expect(await winBackCandidates('acc', { ...offer, reasons: [] }, now, 5)).toEqual([])
    expect(h.sql).toHaveLength(0)
  })
})

describe('clearOfferDrafts', () => {
  it('only unsent drafts of that offer, in this account', async () => {
    await clearOfferDrafts('acc', 'o1')
    expect(h.sql[0]).toContain("status = 'draft'")
    expect(h.sql[0]).toContain("payload->>'win_back_offer_id' = ?")
    expect(h.sql[0]).toContain('account_id = ?::uuid')
  })
})

describe('winBackRound: drafts only, 30 a day, 10 a round', () => {
  const settings = { mode: 'autopilot', dailyCap: 50, template: null, templateLanguage: null, assignMethod: 'round_robin', assignUserId: null } as const
  it('25 already today: room for 5; each lead claimed once per offer, then finished as a draft', async () => {
    h.offers = [offer]
    h.queryRows = [[{ n: 25 }], [{ id: 'l1', lost_reason_key: 'Budget Issue' }, { id: 'l2', lost_reason_key: 'Budget Issue' }]]
    const made = await winBackRound({ accountId: 'acc', settings, mode: 'autopilot', now, tz: 'Asia/Kolkata' })
    expect(made).toBe(2)
    expect(h.sql[1]).toContain('LIMIT ?')
    expect(h.claims[0]).toMatchObject({ leadId: 'l1', action: 'draft_message', status: 'skipped', dayKey: 'wb-o1' })
    // Even in Autopilot it stays a draft: nothing is sent here.
    expect(h.finishes.map((f) => f[2])).toEqual(['draft', 'draft'])
  })
  it('30 already today: nothing more', async () => {
    h.offers = [offer]
    h.queryRows = [[{ n: 30 }]]
    expect(await winBackRound({ accountId: 'acc', settings, mode: 'assist', now, tz: 'Asia/Kolkata' })).toBe(0)
    expect(h.claims).toHaveLength(0)
  })
  it('Suggest: no win-back drafts, no AI, no reads past ending finished offers', async () => {
    h.offers = [offer]
    h.queryRows = [[{ n: 0 }], [{ id: 'l1', lost_reason_key: 'Budget Issue' }]]
    expect(await winBackRound({ accountId: 'acc', settings, mode: 'suggest', now, tz: 'Asia/Kolkata' })).toBe(0)
    expect(h.claims).toHaveLength(0)
    expect(h.sql).toHaveLength(0)
    expect(h.aiCalls).toBe(0)
  })
  it('no running offer: nothing read', async () => {
    expect(await winBackRound({ accountId: 'acc', settings, mode: 'assist', now, tz: 'Asia/Kolkata' })).toBe(0)
    expect(h.sql).toHaveLength(0)
  })
})
