import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { Prisma } from '@prisma/client'

/**
 * Bug (multi-number audit, 2026-11-29): a number already connected to
 * ANOTHER workspace was subscribed and registered at Meta with this
 * workspace's token, and only then did the save hit the unique
 * phone_number_id index — the owner saw "Internal server error" and the
 * other workspace's number had been re-registered under them.
 * Now: refused with a plain 409 before anything is done at Meta, and a
 * race that still reaches the index answers 409 too.
 */

const h = vi.hoisted(() => ({
  otherAccountHasIt: false,
  createRace: false,
  raceTarget: ['phone_number_id'] as string[],
  subscribed: 0,
  registered: 0,
  created: 0,
}))

vi.mock('@/auth', () => ({ auth: async () => null }))
vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return { ...actual, requireRole: async () => ({ accountId: 'a1', userId: 'u1', role: 'owner' }) }
})
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }))
vi.mock('@/lib/whatsapp/meta-platform-config', () => ({ loadMetaPlatformConfig: async () => ({ appId: 'app', appSecret: 's' }) }))
vi.mock('@/lib/meta-ads/api', () => ({ createOrGetDataset: async () => ({ datasetId: null }) }))
vi.mock('@/lib/whatsapp/coexistence', () => ({ requestCoexistenceSync: async () => null }))
vi.mock('@/lib/whatsapp/two-step-pin', () => ({
  registerWithPin: async () => { h.registered++; return '123456' },
  savePin: async () => {},
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  exchangeEmbeddedSignupCode: async () => ({ accessToken: 'business-token' }),
  subscribeWabaToApp: async () => { h.subscribed++ },
  verifyPhoneNumber: async () => ({}),
  listWabaPhoneNumberIds: async () => ['111'],
  listWabaPhoneNumbers: async () => [],
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppConfig: {
      findFirst: async ({ where }: { where: { account_id?: unknown } }) => {
        // A lookup outside this workspace finds the other one's row.
        if (where.account_id !== 'a1') return h.otherAccountHasIt ? { id: 'cfg-other' } : null
        return null
      },
      count: async () => 0,
      create: async () => {
        if (h.createRace) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x', meta: { target: h.raceTarget } })
        }
        h.created++
        return { id: 'cfg-new' }
      },
      update: async () => ({}),
    },
    metaAdsConfig: { findUnique: async () => null, update: async () => ({}), create: async () => ({}) },
  },
}))

import { POST } from './route'

const signup = () =>
  POST(new NextRequest('http://x/api/meta/embedded-signup', {
    method: 'POST',
    body: JSON.stringify({ code: 'c', wabaId: 'waba-1', phoneNumberId: '111' }),
  }))

beforeEach(() => {
  h.otherAccountHasIt = false
  h.createRace = false
  h.raceTarget = ['phone_number_id']
  h.subscribed = 0
  h.registered = 0
  h.created = 0
})

describe('Quick Connect — a number another workspace already has', () => {
  it('is refused with 409 before anything is done at Meta', async () => {
    h.otherAccountHasIt = true
    const res = await signup()
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/another workspace/i)
    expect(h.subscribed).toBe(0)
    expect(h.registered).toBe(0)
    expect(h.created).toBe(0)
  })

  it('a race that still hits the unique index answers 409, not a server error', async () => {
    h.createRace = true
    const res = await signup()
    expect(res.status).toBe(409)
  })

  it('a duplicate on another index is not reported as "number taken"', async () => {
    h.createRace = true
    h.raceTarget = ['account_id', 'some_other_key']
    const res = await signup()
    expect(res.status).not.toBe(409)
  })

  it('a number nobody else has still connects', async () => {
    const res = await signup()
    expect(res.status).toBe(200)
    expect(h.created).toBe(1)
  })
})
