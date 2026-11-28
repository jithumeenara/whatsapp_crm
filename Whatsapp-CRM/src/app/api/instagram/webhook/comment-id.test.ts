import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Bug (comments research 2026-11-28): Instagram comments arriving through a
// Facebook/Unified Login connection carry `comment_id`, not `id` (Meta's
// own example), and the webhook skipped every one of them. Also: an ad's
// comment is kept as an ad comment on the original post, and the entry's
// time is used instead of "now".

const h = vi.hoisted(() => ({ inserts: [] as unknown[][], extras: [] as unknown[][], automations: [] as string[] }))

vi.mock('@/lib/social/webhook-secrets', () => ({ socialWebhookScope: async () => ({ all: true }), scopeAllows: () => true, sameToken: () => false }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/audit/actors', () => ({ webhookRejected: () => {} }))
vi.mock('@/lib/ads/attribution', () => ({ recordAdTouch: async () => {}, referralFromMeta: () => null }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: async () => ({ consumed: true, outcome: 'matched' }) }))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: async (a: { triggerType: string }) => { h.automations.push(a.triggerType) } }))
vi.mock('@/lib/whatsapp/encryption', () => ({ openStoredSecret: (v: string | null) => v }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('from_username')) h.extras.push(values)
      return { catch: () => Promise.resolve() }
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('INSERT INTO social_comments')) { h.inserts.push(values); return [{ id: 'sc-1', created: true }] }
      if (sql.includes('social_comments')) return []
      return [{ account_id: 'acc-1', access_token: 'EAAx', verify_token: 'v', instagram_account_id: '17841400000000', page_id: '1029' }]
    },
    profile: { findFirst: async () => ({ user_id: 'owner' }) },
    contact: { findFirst: async () => null },
  },
}))

import { POST } from './route'

const post = (body: unknown) => POST(new NextRequest('http://x/api/instagram/webhook', { method: 'POST', body: JSON.stringify(body) }))

beforeEach(() => { h.inserts = []; h.extras = []; h.automations = [] })

describe('Instagram comment webhook', () => {
  it('keeps a comment sent with comment_id (Facebook/Unified Login shape)', async () => {
    await post({ object: 'instagram', entry: [{ id: '17841400000000', time: 1764300000, changes: [{ field: 'comments', value: {
      comment_id: '17895695668001234', text: 'fees?', from: { id: '555444', username: 'meera' },
      media: { id: '1790000009', ad_id: '120200000000001', original_media_id: '1790000001', media_product_type: 'AD' },
    } }] }] })
    await vi.waitFor(() => expect(h.inserts).toHaveLength(1))
    // the original post, not the ad's own media; the entry's time
    expect(h.inserts[0]).toEqual(expect.arrayContaining(['17895695668001234', '1790000001', '555444']))
    expect(h.inserts[0].some((v) => v instanceof Date && v.getTime() === 1764300000 * 1000)).toBe(true)
    await vi.waitFor(() => expect(h.extras).toHaveLength(1))
    expect(h.extras[0]).toEqual(expect.arrayContaining(['meera', true, '120200000000001']))
    await vi.waitFor(() => expect(h.automations).toEqual(['comment_keyword_match']))
  })
})
