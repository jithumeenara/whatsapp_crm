import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Templates are created under one WhatsApp account (WABA). With numbers on
 * two accounts the person picks the number; the id must be one of this
 * workspace's numbers, and its WABA is where Meta gets the template.
 */

const h = vi.hoisted(() => ({ submittedTo: [] as string[], resolvedWith: [] as Array<string | null | undefined> }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc', userId: 'u1', role: 'owner' }),
  toErrorResponse: (e: Error) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/template-validators', () => ({ validateTemplatePayload: () => {} }))
vi.mock('@/lib/whatsapp/template-components', () => ({ buildMetaTemplatePayload: () => ({ name: 'offer' }) }))
vi.mock('@/lib/whatsapp/template-status-normalize', () => ({ normalizeStatus: (s: string) => s }))
vi.mock('@/lib/whatsapp/alert-fields', () => ({ cleanMapping: () => null }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: async ({ wabaId }: { wabaId: string }) => { h.submittedTo.push(wabaId); return { id: 'm1', status: 'PENDING' } },
}))
vi.mock('@/lib/whatsapp/resolve-config', () => ({
  resolveWhatsAppConfig: async ({ whatsappConfigId }: { whatsappConfigId?: string | null }) => {
    h.resolvedWith.push(whatsappConfigId)
    return whatsappConfigId === 'cfg-b'
      ? { id: 'cfg-b', waba_id: 'waba-B', access_token: 't' }
      : { id: 'cfg-a', waba_id: 'waba-A', access_token: 't' }
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppConfig: {
      findFirst: async ({ where }: { where: { id: string; account_id: string } }) =>
        where.account_id === 'acc' && (where.id === 'cfg-a' || where.id === 'cfg-b') ? { id: where.id } : null,
    },
    messageTemplate: {
      count: async () => 0,
      findUnique: async () => null,
      findFirst: async () => null,
      upsert: async () => ({ id: 't1' }),
      create: async () => ({ id: 't1' }),
      update: async () => ({ id: 't1' }),
    },
  },
}))

import { POST } from './route'

const submit = (extra: Record<string, unknown> = {}) =>
  POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ name: 'offer', category: 'Marketing', language: 'en_US', body: 'Hi', ...extra }) }))

beforeEach(() => { h.submittedTo = []; h.resolvedWith = []; delete process.env.WHATSAPP_TEMPLATES_DRY_RUN })

describe('template submit — which WhatsApp account', () => {
  it('goes to the chosen number\'s WABA', async () => {
    await submit({ whatsapp_config_id: 'cfg-b' })
    expect(h.submittedTo).toEqual(['waba-B'])
  })
  it('without a choice, the default number\'s WABA (as before)', async () => {
    await submit()
    expect(h.resolvedWith).toEqual([null])
    expect(h.submittedTo).toEqual(['waba-A'])
  })
  it('a number that is not this workspace\'s is refused before Meta', async () => {
    for (const bad of ['cfg-someone-else', 42, 'x'.repeat(65)]) {
      const res = await submit({ whatsapp_config_id: bad })
      expect(res.status).toBe(400)
    }
    expect(h.submittedTo).toEqual([])
  })
})
