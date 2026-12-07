import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  convs: [] as Array<{ id: string; contact_id: string; channel: string }>,
  customerMessages: 3,
  classified: [] as string[],
}))

vi.mock('@/lib/db', async () => {
  const k = await import('./testkit')
  return {
    prisma: {
      ...k.fakePrisma,
      conversation: {
        findMany: () => Promise.resolve(h.convs),
        findFirst: () => Promise.resolve({ channel: 'whatsapp' }),
      },
      message: {
        findMany: () => Promise.resolve(Array.from({ length: h.customerMessages }, (_, i) => ({ sender_type: 'customer', content_text: `msg ${i}`, created_at: new Date() }))),
      },
      contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', user_id: 'owner-of-record' }) },
    },
  }
})
vi.mock('@/lib/socket', () => ({ emitToAccount: vi.fn() }))
vi.mock('@/lib/leads/origin', () => ({ leadOrigin: () => Promise.resolve({ whatsapp_config_id: null, ad_id: null }) }))
vi.mock('../deps', () => ({ firstNameOf: (n: string | null | undefined) => (n ?? '').trim().split(/\s+/)[0] || null }))
vi.mock('./ai-calls', () => ({ classifyEnquiry: vi.fn() }))

import { db, rawCalls, resetDb } from './testkit'
import { createLeadFromChat, likelihood, makeLeadAction, scanNewChats, SCAN_PER_RUN, type ScanDeps } from './make-lead'
import { DECISION_DEFAULTS, type DecisionSettings } from './settings'

describe('thresholds', () => {
  it('likelihood: yes is its confidence, no is the rest, unsure always sits between ask and auto', () => {
    expect(likelihood({ isEnquiry: 'yes', confidence: 90 })).toBe(90)
    expect(likelihood({ isEnquiry: 'no', confidence: 90 })).toBe(10)
    expect(likelihood({ isEnquiry: 'unsure', confidence: 5 })).toBe(30)
    expect(likelihood({ isEnquiry: 'unsure', confidence: 99 })).toBe(74)
  })

  it.each([
    ['off', 'assist', 'yes', 99, 'skip'],
    ['ask', 'assist', 'yes', 99, 'ask'],
    ['ask', 'assist', 'yes', 29, 'skip'],
    ['ask', 'assist', 'yes', 30, 'ask'],
    ['ask', 'assist', 'unsure', 50, 'ask'],
    ['ask', 'assist', 'no', 95, 'skip'],
    ['ask', 'assist', 'no', 30, 'ask'],
    ['auto_confident', 'assist', 'yes', 75, 'auto'],
    ['auto_confident', 'autopilot', 'yes', 90, 'auto'],
    ['auto_confident', 'assist', 'yes', 74, 'ask'],
    ['auto_confident', 'assist', 'unsure', 99, 'ask'],
    ['auto_confident', 'assist', 'yes', 29, 'skip'],
    // Suggest never writes a lead: it asks instead.
    ['auto_confident', 'suggest', 'yes', 99, 'ask'],
  ] as const)('%s / %s / %s %i -> %s', (setting, mode, is, confidence, expected) => {
    expect(makeLeadAction(setting, mode, { isEnquiry: is, confidence })).toBe(expected)
  })
})

describe('scanNewChats', () => {
  const now = new Date('2026-12-07T10:00:00Z')
  const settings = (over: Partial<DecisionSettings> = {}): DecisionSettings => ({ ...DECISION_DEFAULTS, enabled: true, askNewChatLeads: 'ask', ...over })
  let verdict: { isEnquiry: 'yes' | 'no' | 'unsure'; confidence: number; why: string }
  let outcome: { ok: true; value: typeof verdict } | { ok: false; reason: 'budget' | 'no_ai' | 'empty' | 'failed' }
  const deps: ScanDeps = {
    classify: ((a: { conversationId: string }) => { h.classified.push(a.conversationId); return Promise.resolve(outcome) }) as unknown as ScanDeps['classify'],
    ownerUserId: () => Promise.resolve('owner1'),
  }
  const scan = (mode: 'suggest' | 'assist' | 'autopilot' | 'off' = 'assist', s = settings()) => scanNewChats({ accountId: 'acc', mode, settings: s, now }, deps)

  beforeEach(() => {
    resetDb(); h.classified = []; h.customerMessages = 3
    h.convs = [{ id: 'cv1', contact_id: 'ct1', channel: 'whatsapp' }]
    verdict = { isEnquiry: 'yes', confidence: 85, why: 'asked about course fees' }
    outcome = { ok: true, value: verdict }
  })

  it('asks (not urgent) when the AI says yes, with the lead option recommended; the question holds no phone number', async () => {
    expect(await scan()).toBe(1)
    const r = db.leadAgentDecision.rows[0]
    expect(r).toMatchObject({ account_id: 'acc', kind: 'make_lead', status: 'pending', urgent: false, conversation_id: 'cv1', contact_id: 'ct1', lead_id: null, dedupe_key: 'make_lead:cv1' })
    const q = r.question as { options: Array<{ key: string; recommended?: boolean }>; fields: Array<{ value: string }> }
    expect(q.options.find((o) => o.key === 'make_lead')?.recommended).toBe(true)
    expect(q.options.map((o) => o.key)).toEqual(['make_lead', 'not_lead', 'write_reply', 'snooze_30', 'snooze_60'])
    expect(JSON.stringify(q)).not.toMatch(/\d{7,}/)
  })

  it('classifies a conversation only once, ever — even when the answer was no', async () => {
    outcome = { ok: true, value: { isEnquiry: 'no', confidence: 95, why: 'a vendor' } }
    await scan()
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'cancelled' })
    await scan(); await scan()
    expect(h.classified).toEqual(['cv1'])
    expect(db.leadAgentDecision.rows).toHaveLength(1)
  })

  it('unsure is asked without a recommendation', async () => {
    outcome = { ok: true, value: { isEnquiry: 'unsure', confidence: 50, why: '' } }
    await scan()
    const q = db.leadAgentDecision.rows[0].question as { options: Array<{ recommended?: boolean }> }
    expect(q.options.some((o) => o.recommended)).toBe(false)
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })

  it('auto_confident in Assist makes the lead itself when sure, and leaves a record that it did', async () => {
    outcome = { ok: true, value: { isEnquiry: 'yes', confidence: 92, why: 'wants to enrol' } }
    expect(await scan('assist', settings({ askNewChatLeads: 'auto_confident' }))).toBe(1)
    expect(db.lead.rows).toHaveLength(1)
    expect(db.lead.rows[0]).toMatchObject({ account_id: 'acc', contact_id: 'ct1', source: 'whatsapp', status: 'new', user_id: 'owner-of-record' })
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'cancelled' })
  })

  it('auto_confident in Suggest only asks', async () => {
    outcome = { ok: true, value: { isEnquiry: 'yes', confidence: 92, why: '' } }
    await scan('suggest', settings({ askNewChatLeads: 'auto_confident' }))
    expect(db.lead.rows).toHaveLength(0)
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })

  it('a chat with fewer than two customer messages is not classified', async () => {
    h.customerMessages = 1
    expect(await scan()).toBe(0)
    expect(h.classified).toEqual([])
  })

  it('nothing happens when decisions or new-chat asking is off, or the agent is off', async () => {
    expect(await scan('assist', settings({ enabled: false }))).toBe(0)
    expect(await scan('assist', settings({ askNewChatLeads: 'off' }))).toBe(0)
    expect(await scan('off')).toBe(0)
    expect(h.classified).toEqual([])
  })

  it('when the AI budget is used up nothing is recorded, so a later round tries again', async () => {
    outcome = { ok: false, reason: 'budget' }
    expect(await scan()).toBe(0)
    expect(db.leadAgentDecision.rows).toHaveLength(0)
    outcome = { ok: true, value: verdict }
    expect(await scan()).toBe(1)
  })

  it(`looks at no more than ${SCAN_PER_RUN} chats per round`, async () => {
    h.convs = Array.from({ length: 20 }, (_, i) => ({ id: `cv${i}`, contact_id: `ct${i}`, channel: 'whatsapp' }))
    await scan()
    expect(h.classified).toHaveLength(SCAN_PER_RUN)
  })
})

describe('createLeadFromChat', () => {
  const args = { accountId: 'acc', contactId: 'ct1', conversationId: 'cv1', userId: 'u-approver', why: 'Said yes.' }
  beforeEach(() => { resetDb() })

  it('makes one lead from its own channel and writes "Created by Lead AI after <name> approved"', async () => {
    const r = await createLeadFromChat({ ...args, approvedBy: 'Jithul' })
    expect(r.created).toBe(true)
    expect(db.lead.rows).toHaveLength(1)
    expect(db.lead.rows[0]).toMatchObject({ account_id: 'acc', contact_id: 'ct1', source: 'whatsapp', status: 'new', user_id: 'owner-of-record' })
    expect(db.leadActivity.rows[0]).toMatchObject({ account_id: 'acc', lead_id: r.id, type: 'created', title: 'Created by Lead AI after Jithul approved' })
    expect(rawCalls.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true)
  })

  it('a contact that already has a lead, open or closed, gets no second one', async () => {
    db.lead.reset([{ id: 'old', account_id: 'acc', contact_id: 'ct1', status: 'lost' }])
    expect(await createLeadFromChat({ ...args, approvedBy: 'Jithul' })).toEqual({ id: 'old', created: false })
    expect(db.lead.rows).toHaveLength(1)
    expect(db.leadActivity.rows).toHaveLength(0)
  })

  it('two answers at once make one lead', async () => {
    const [a, b] = await Promise.all([createLeadFromChat({ ...args, approvedBy: 'Jithul' }), createLeadFromChat({ ...args, approvedBy: 'Meera' })])
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1)
    expect(a.id).toBe(b.id)
    expect(db.lead.rows).toHaveLength(1)
  })

  it('without an approver the activity says the AI was sure', async () => {
    await createLeadFromChat(args)
    expect(String(db.leadActivity.rows[0].title)).toMatch(/Lead AI/)
    expect(String(db.leadActivity.rows[0].title)).not.toMatch(/approved/)
  })
})
