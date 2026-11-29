import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (multi-number audit, 2026-11-29): "Disconnect", "Reconnect WhatsApp"
 * and "Reset" all sent DELETE /api/whatsapp/config, which deleted the
 * number's row. Its chats lost their number (whatsapp_config_id → NULL),
 * replies then went out from the default number, a reconnect made a new
 * row so every customer got a new empty thread, and payment settings and
 * per-number settings were cascade-deleted.
 *
 * DELETE without mode=remove now only marks the number disconnected and
 * keeps the row; removing it for good needs mode=remove explicitly.
 */

const h = vi.hoisted(() => ({ deleted: 0, updates: [] as Array<{ where: unknown; data: unknown }> }))

vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: 'u1' } }) }))
vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return { ...actual, requireRole: async () => ({ accountId: 'a1', userId: 'u1', role: 'owner' }) }
})
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/db', () => {
  const row = { id: 'cfg-1', account_id: 'a1', is_default: true, status: 'connected' }
  const tx = {
    whatsAppConfig: {
      delete: async () => { h.deleted++; return row },
      findFirst: async () => null,
      update: async () => row,
    },
  }
  return {
    prisma: {
      profile: { findUnique: async () => ({ account_id: 'a1', account_role: 'owner' }) },
      whatsAppConfig: {
        count: async () => 2,
        findFirst: async () => row,
        delete: async () => { h.deleted++; return row },
        updateMany: async (a: { where: unknown; data: unknown }) => { h.updates.push(a); return { count: 1 } },
      },
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  }
})

import { DELETE } from './route'

beforeEach(() => { h.deleted = 0; h.updates = [] })

describe('DELETE /api/whatsapp/config', () => {
  it('without mode=remove only disconnects: the row, its chats and settings stay', async () => {
    const res = await DELETE(new Request('http://x/api/whatsapp/config?id=cfg-1', { method: 'DELETE' }))
    expect(res.status).toBe(200)
    expect(h.deleted).toBe(0)
    expect(h.updates[0]).toMatchObject({ where: { id: 'cfg-1', account_id: 'a1' }, data: { status: 'disconnected' } })
  })

  it('mode=remove removes the number', async () => {
    const res = await DELETE(new Request('http://x/api/whatsapp/config?id=cfg-1&mode=remove', { method: 'DELETE' }))
    expect(res.status).toBe(200)
    expect(h.deleted).toBe(1)
  })
})
