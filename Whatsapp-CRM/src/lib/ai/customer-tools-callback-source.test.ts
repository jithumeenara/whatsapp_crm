import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (returning-enquiry plan item 6, seen on ACSTI 2026-12-07): the lead a
 * call-back request opens was filed with source 'whatsapp' on every channel
 * and without the number (whatsapp_config_id) or the ad it came from. It
 * must use the conversation's channel and leadOrigin(), like every other
 * lead path.
 */

const db = { created: [] as Array<Record<string, unknown>>, channel: 'instagram' as string | null, locks: [] as string[], existingInLock: null as null | { id: string } }

// Anything not named below answers null, so the rest of the tool runs.
function model(overrides: Record<string, unknown>) {
  return new Proxy(overrides, { get: (t, k: string) => (k in t ? t[k] : async () => null) })
}

vi.mock('@/lib/db', () => {
  const lead = model({
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        db.created.push(data)
        return { id: 'l1', title: 'JITHU L R', assigned_to: null, status: 'follow_up', ai_suggested: false }
      },
    })
  const tx = {
    $executeRaw: async (q: { values?: unknown[] }, ...vals: unknown[]) => { db.locks.push(String(q?.values?.[0] ?? vals[0])); return 1 },
    lead: model({ findFirst: async () => db.existingInLock, create: (lead as unknown as { create: unknown }).create }),
  }
  return { prisma: new Proxy({
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    companyProfile: model({ findUnique: async () => ({ timezone: 'Asia/Kolkata' }) }),
    lead,
    contact: model({ findFirst: async () => ({ name: 'JITHU L R', phone: '91999', user_id: 'u1' }) }),
    conversation: model({ findUnique: async () => (db.channel ? { channel: db.channel } : null), findFirst: async () => (db.channel ? { channel: db.channel } : null) }),
    followUp: model({ create: async () => ({ id: 'f1' }) }),
  } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : model({})) }) }
})
vi.mock('@/lib/leads/origin', () => ({ leadOrigin: async () => ({ whatsapp_config_id: 'wc1', ad_id: 'ad9' }) }))
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))
vi.mock('@/lib/agents/ask-callback', () => ({ anyOwner: async () => 'owner' }))

const { runCustomerTool } = await import('./customer-tools')

function tomorrow(): string {
  const d = new Date(Date.now() + 2 * 86_400_000)
  return d.toISOString().slice(0, 10)
}

const ctx = { accountId: 'acc', contactId: 'ct1', conversationId: 'c1', userId: 'u1' }

beforeEach(() => {
  db.created = []
  db.channel = 'instagram'
  db.locks = []
  db.existingInLock = null
})

describe('the lead a call-back request opens', () => {
  it('is filed under the conversation channel, with the number and the ad', async () => {
    const out = (await runCustomerTool('schedule_callback', { date: tomorrow(), time: '10:00' }, ctx)) as Record<string, unknown>
    expect(out.scheduled).not.toBe(false)
    expect(db.created).toHaveLength(1)
    expect(db.created[0].source).toBe('instagram')
    expect(db.created[0].whatsapp_config_id).toBe('wc1')
    expect(db.created[0].ad_id).toBe('ad9')
  })

  it('falls back to whatsapp when the channel is unknown', async () => {
    db.channel = null
    await runCustomerTool('schedule_callback', { date: tomorrow(), time: '10:00' }, ctx)
    expect(db.created[0].source).toBe('whatsapp')
  })

  it('opens it under the per-contact lock, and not when another path made a lead meanwhile', async () => {
    await runCustomerTool('schedule_callback', { date: tomorrow(), time: '10:00' }, ctx)
    expect(db.locks).toEqual(['lead-for-contact:acc:ct1'])
    db.created = []
    db.existingInLock = { id: 'made-by-ai-detect' }
    await runCustomerTool('schedule_callback', { date: tomorrow(), time: '11:00' }, ctx)
    expect(db.created).toHaveLength(0)
  })
})
