import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (ACSTI, 2026-12-07, live with the owner's own number): every lead of
 * JITHU L R was closed; "December next training?" got an answer and no
 * lead — detectLead stopped at `skipped_existing_lead` because the newest
 * lead was closed. A returning contact's new enquiry must become a lead
 * (Suggested in suggest mode), read from messages after the close only.
 */

const db = {
  leads: [] as Array<Record<string, unknown>>,
  rejected: null as null | { id: string },
  assigned: null as string | null,
  messages: [] as Array<{ sender_type: string; content_text: string; created_at: Date }>,
  created: [] as Array<Record<string, unknown>>,
  messageWhere: null as unknown,
  rejectedWhere: null as unknown,
  /** The newest lead seen inside the create lock (another path may have made one). */
  newestInLock: undefined as undefined | null | { id: string },
  locks: [] as string[],
}

vi.mock('@/lib/db', () => {
  const lead = {
    findFirst: async () => (db.newestInLock !== undefined ? db.newestInLock : (db.leads[0] ?? null)),
    findMany: async () => db.leads,
    create: async ({ data }: { data: Record<string, unknown> }) => { db.created.push(data); return { id: 'new-lead' } },
    update: async () => ({}),
  }
  const tx = {
    $executeRaw: async (q: { values?: unknown[] }, ...vals: unknown[]) => { db.locks.push(String(q?.values?.[0] ?? vals[0])); return 1 },
    lead,
  }
  return { prisma: {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    $queryRaw: async () => [{
      ai_lead_enabled: true, ai_lead_signals: [], ai_lead_rules: '', ai_lead_exclusions: '',
      ai_lead_threshold: 'balanced', ai_lead_mode: 'suggest', ai_lead_min_messages: 2, ai_lead_recheck_hours: 0,
    }],
    lead,
    aiLeadReview: { findFirst: async ({ where }: { where: unknown }) => { db.rejectedWhere = where; return db.rejected } },
    conversation: {
      findFirst: async () => ({ id: 'c1', assigned_agent_id: db.assigned, ai_lead_checked_at: null }),
      findUnique: async () => ({ channel: 'whatsapp' }),
      update: async () => ({}),
    },
    message: { findMany: async ({ where }: { where: unknown }) => { db.messageWhere = where; return db.messages } },
    aiConfig: { findUnique: async () => ({ provider_keys: {} }) },
    contact: { findFirst: async () => ({ name: 'JITHU L R', phone: '91999', user_id: 'u1' }) },
    leadActivity: { create: async () => ({}) },
  } }
})
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: 'k' }) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => {}, tokensFromGemini: () => ({}) }))
vi.mock('@/lib/ai/human-date', () => ({
  businessTimezone: async () => 'Asia/Kolkata',
  humanDate: (d: Date, timeZone: string) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone }),
}))
vi.mock('./origin', () => ({ leadOrigin: async () => ({ whatsapp_config_id: null, ad_id: null }) }))
const generateContent = vi.fn()
vi.mock('@/lib/ai/genai', () => ({
  SchemaType: { OBJECT: 'object', BOOLEAN: 'boolean', STRING: 'string' },
  GoogleGenerativeAI: class { getGenerativeModel() { return { generateContent } } },
}))

const { detectLead } = await import('./ai-detect')

const now = Date.now()
const ago = (d: number) => new Date(now - d * 86_400_000)
const closedWon = { id: 'old', status: 'closed', assigned_to: 'a1', ai_suggested: false, ai_verdict: null, ai_review_result: null, converted_at: ago(8), lost_at: null, lost_reason: null, updated_at: ago(8) }

beforeEach(() => {
  db.leads = [closedWon]
  db.rejected = null
  db.assigned = 'a1'
  db.messages = [{ sender_type: 'customer', content_text: 'December next training എപ്പോഴാണ്?', created_at: new Date(now) }]
  db.created = []
  db.messageWhere = null
  db.rejectedWhere = null
  db.newestInLock = undefined
  db.locks = []
  generateContent.mockReset()
  generateContent.mockResolvedValue({ response: { text: () => JSON.stringify({ is_lead: true, reason: 'Asked about the December training.', confidence: 'high' }), usageMetadata: {} } })
})

const run = () => detectLead({ accountId: 'acc', conversationId: 'c1', contactId: 'ct1' })

describe('a returning contact (every lead closed)', () => {
  it('a new enquiry becomes a suggested lead marked returning', async () => {
    const out = await run()
    expect(out.outcome).toBe('lead')
    expect(db.created).toHaveLength(1)
    expect(db.created[0].ai_suggested).toBe(true)
    expect(String(db.created[0].ai_reason)).toMatch(/^Returning customer — earlier Won \(/)
  })

  it('reads only messages after the close, and one question is enough', async () => {
    await run()
    expect(JSON.stringify(db.messageWhere)).toContain('created_at')
    expect(generateContent).toHaveBeenCalledTimes(1)
  })

  it('an old assigned agent does not block it', async () => {
    db.assigned = 'a1'
    expect((await run()).outcome).toBe('lead')
  })

  it('within the grace period after the close nothing is read', async () => {
    db.leads = [{ ...closedWon, converted_at: ago(1), updated_at: ago(1) }]
    expect((await run()).outcome).toBe('skipped_recently_closed')
    expect(generateContent).not.toHaveBeenCalled()
  })

  it('a rejection only counts for 30 days', async () => {
    await run()
    expect(JSON.stringify(db.rejectedWhere)).toContain('reviewed_at')
  })
})

describe('two paths at once (ai-detect and Lead AI make-lead)', () => {
  it('creates under the same per-contact lock make-lead takes', async () => {
    await run()
    expect(db.locks).toEqual(['lead-for-contact:acc:ct1'])
  })

  it('a lead another path made meanwhile wins: no second lead', async () => {
    db.newestInLock = { id: 'made-by-lead-ai' }
    await run()
    expect(db.created).toHaveLength(0)
  })
})

describe('unchanged behaviour', () => {
  it('an open lead someone is working is still left alone', async () => {
    db.leads = [{ ...closedWon, id: 'open', status: 'follow_up', converted_at: null }]
    expect((await run()).outcome).toBe('skipped_existing_lead')
    expect(db.created).toHaveLength(0)
  })
})
