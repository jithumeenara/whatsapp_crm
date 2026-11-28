import { beforeEach, describe, expect, it, vi } from 'vitest'

// Failover: when the default number is disconnected, a send that is not
// tied to a conversation goes out from another connected number of the
// same workspace. A thread's own number is never swapped.

const h = vi.hoisted(() => ({ rows: [] as Array<{ id: string; account_id: string; is_default: boolean; status: string }>, convNumber: null as string | null }))

vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppConfig: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        h.rows.find((r) =>
          r.account_id === where.account_id &&
          (where.id === undefined || (typeof where.id === 'string' ? r.id === where.id : r.id !== (where.id as { not: string }).not)) &&
          (where.is_default === undefined || r.is_default === where.is_default) &&
          (where.status === undefined || r.status === where.status)) ?? null,
    },
    conversation: { findUnique: async () => ({ whatsapp_config_id: h.convNumber }) },
  },
}))

import { resolveWhatsAppConfig } from './resolve-config'

beforeEach(() => {
  h.rows = [
    { id: 'default', account_id: 'acc', is_default: true, status: 'disconnected' },
    { id: 'backup', account_id: 'acc', is_default: false, status: 'connected' },
    { id: 'other-tenant', account_id: 'zzz', is_default: false, status: 'connected' },
  ]
  h.convNumber = null
})

describe('resolveWhatsAppConfig failover', () => {
  it('uses another connected number of the same workspace when the default is disconnected', async () => {
    expect((await resolveWhatsAppConfig({ accountId: 'acc' })).id).toBe('backup')
  })
  it('never picks another workspace’s number', async () => {
    h.rows = h.rows.filter((r) => r.id !== 'backup')
    expect((await resolveWhatsAppConfig({ accountId: 'acc' })).id).toBe('default')
  })
  it('keeps a connected default', async () => {
    h.rows[0].status = 'connected'
    expect((await resolveWhatsAppConfig({ accountId: 'acc' })).id).toBe('default')
  })
  it('a reply in a thread stays on the thread’s number', async () => {
    h.convNumber = 'default'
    expect((await resolveWhatsAppConfig({ accountId: 'acc', conversationId: 'c1' })).id).toBe('default')
  })
})
