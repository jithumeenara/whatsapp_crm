import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An uploaded file that is a list of people (phones, emails) is saved for
 * staff only, whatever audience the form asked for, and the uploader is told
 * in plain words. A bare end date is read in the business's zone.
 */

const h = vi.hoisted(() => ({
  text: '',
  created: [] as Array<Record<string, unknown>>,
  zone: 'Asia/Kolkata',
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc', userId: 'me', role: 'admin' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response('', { status: 429 }), RATE_LIMITS: { aiBatch: {} } }))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('@/lib/ai/file-extract', () => ({ extractFileText: async () => h.text, SUPPORTED_UPLOAD_HINT: 'Supported: PDF.' }))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg', provider_keys: null }) },
    companyProfile: { findFirst: async () => ({ timezone: h.zone }) },
    aiKnowledgeItem: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        h.created.push(data)
        return { id: 'K1', name: data.name, ...data }
      },
    },
  },
}))

import { POST } from './route'

const PEOPLE = Array.from({ length: 6 }, (_, i) => `Person ${i},98765432${10 + i},p${i}@example.com`).join('\n')

function upload(fields: Record<string, string> = {}) {
  const form = new FormData()
  form.append('file', new File(['x'], 'list.csv', { type: 'text/csv' }))
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  return new Request('http://t/api/ai-knowledge/upload', { method: 'POST', body: form })
}

beforeEach(() => {
  h.created = []
  h.text = ''
  h.zone = 'Asia/Kolkata'
})

describe('POST /api/ai-knowledge/upload', () => {
  it('saves a list of people for staff only, and says so in plain words', async () => {
    h.text = PEOPLE
    const res = await POST(upload({ audience: 'customer' }))
    expect(res.status).toBe(201)
    expect(h.created[0]).toMatchObject({ audience: 'internal', source: 'upload' })
    const body = await res.json()
    expect(body.audienceChanged).toBe(true)
    expect(body.notice).toMatch(/phone numbers or email addresses/i)
    expect(body.notice).toMatch(/staff only/i)
    expect(body.notice).toMatch(/customers/i)
  })

  it('keeps the audience asked for on an ordinary document, with no notice', async () => {
    h.text = 'MBA fee is 10,400 for the two-year programme.'
    const res = await POST(upload({ audience: 'both' }))
    expect(h.created[0]).toMatchObject({ audience: 'both' })
    const body = await res.json()
    expect(body.notice).toBeUndefined()
  })

  it('reads a bare end date as the end of that day in the business zone', async () => {
    h.text = 'Offer details.'
    await POST(upload({ effective_until: '2026-12-12', effective_from: '2026-12-01' }))
    expect((h.created[0].effective_until as Date).toISOString()).toBe('2026-12-12T18:29:59.999Z')
    expect((h.created[0].effective_from as Date).toISOString()).toBe('2026-11-30T18:30:00.000Z')
  })
})
