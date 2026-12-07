import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ convs: [] as Array<{ id: string; contact_id: string; channel: string }> }))
vi.mock('@/lib/db', async () => {
  const k = await import('./testkit')
  return {
    prisma: {
      ...k.fakePrisma,
      conversation: { findMany: () => Promise.resolve(h.convs), findFirst: () => Promise.resolve({ channel: 'whatsapp' }) },
      message: { findMany: () => Promise.resolve([0, 1, 2].map((i) => ({ sender_type: 'customer', content_text: `msg ${i}`, created_at: new Date() }))) },
      contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', user_id: 'owner-of-record' }) },
    },
  }
})
vi.mock('@/lib/socket', () => ({ emitToAccount: vi.fn() }))
vi.mock('@/lib/leads/origin', () => ({ leadOrigin: () => Promise.resolve({ whatsapp_config_id: null, ad_id: null }) }))
vi.mock('../deps', () => ({ firstNameOf: (n: string | null | undefined) => (n ?? '').trim().split(/\s+/)[0] || null }))
vi.mock('./ai-calls', () => ({ classifyEnquiry: vi.fn() }))

import { db, resetDb } from './testkit'
import { scanNewChats, type ScanDeps } from './make-lead'
import { DECISION_DEFAULTS } from './settings'

const now = new Date('2026-12-07T10:00:00Z')
const deps: ScanDeps = {
  classify: (() => Promise.resolve({ ok: true, value: { isEnquiry: 'yes', confidence: 95, why: 'wants to enrol' } })) as unknown as ScanDeps['classify'],
  ownerUserId: () => Promise.resolve('owner1'),
}
const scan = () => scanNewChats({ accountId: 'acc', mode: 'assist', settings: { ...DECISION_DEFAULTS, enabled: true, askNewChatLeads: 'auto_confident' }, now }, deps)

beforeEach(() => {
  resetDb()
  h.convs = [{ id: 'cv1', contact_id: 'ct1', channel: 'whatsapp' }, { id: 'cv2', contact_id: 'ct2', channel: 'whatsapp' }]
})

describe('low: a lead the AI makes itself', () => {
  it('a failure on one chat is not recorded as done and does not stop the others', async () => {
    const spy = vi.spyOn(db.lead, 'create').mockRejectedValueOnce(new Error('db blip'))
    await expect(scan()).resolves.toBe(1)
    expect(db.leadAgentDecision.rows.map((r) => r.dedupe_key)).toEqual(['make_lead:cv2'])
    expect(db.lead.rows.map((l) => l.contact_id)).toEqual(['ct2'])
    spy.mockRestore()
    // The failed chat is looked at again next round and gets its lead then.
    await scan()
    expect(db.lead.rows.map((l) => l.contact_id).sort()).toEqual(['ct1', 'ct2'])
  })
})
