import { beforeEach, describe, expect, it, vi } from 'vitest'

// Lead AI step 7b: while Lead AI is on, a new lead that may be fake is not handed to anyone at creation.
const h = vi.hoisted(() => ({
  mode: 'assist',
  contact: { name: 'test', phone: '+919999999999', email: null as string | null },
  created: [] as Array<Record<string, unknown>>,
  notes: [] as Array<Record<string, unknown>>,
  chose: 0,
  flagged: [] as unknown[][],
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findFirst: () => Promise.resolve(null),
      count: () => Promise.resolve(0),
      create: (a: { data: Record<string, unknown> }) => { h.created.push(a.data); return Promise.resolve({ id: 'new-lead' }) },
    },
    contact: { findFirst: () => Promise.resolve(h.contact) },
    conversation: { findFirst: () => Promise.resolve(null), updateMany: () => Promise.resolve({ count: 0 }) },
    leadActivity: { create: (a: { data: Record<string, unknown> }) => { h.notes.push(a.data); return Promise.resolve({}) } },
  },
}))
vi.mock('./origin', () => ({ leadOrigin: () => Promise.resolve({ whatsapp_config_id: null, ad_id: null }) }))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/agents/assign', () => ({
  chooseAssignee: () => { h.chose++; return Promise.resolve({ userId: null, reason: 'Nobody on shift' }) },
}))
vi.mock('@/lib/lead-agent/fake-lead', async (orig) => ({
  ...(await orig<typeof import('@/lib/lead-agent/fake-lead')>()),
  recordFakeCheck: (...a: unknown[]) => { h.flagged.push(a); return Promise.resolve(true) },
}))

import { createLeadFromAutomation } from './create-from-automation'

const run = () => createLeadFromAutomation({
  accountId: 'acc', userId: 'u', contactId: 'c1', message: '', config: { assign_method: 'round_robin' },
})

beforeEach(() => {
  h.mode = 'assist'; h.contact = { name: 'test', phone: '+919999999999', email: null }
  h.created = []; h.notes = []; h.chose = 0; h.flagged = []
})

describe('fake check at creation', () => {
  it('flagged: left in New Leads with the reason, never assigned, flag saved', async () => {
    const r = await run()
    expect(r.created).toBe(true)
    expect(h.chose).toBe(0)
    expect(h.created[0].assigned_to).toBeUndefined()
    expect(h.notes.find((n) => n.title === 'Left in New Leads')?.description).toMatch(/^May be fake: /)
    expect(h.flagged[0].slice(0, 2)).toEqual(['acc', 'new-lead'])
  })

  it('a real-looking contact is routed as before', async () => {
    h.contact = { name: 'Anu Joseph', phone: '+919847012345', email: null }
    await run()
    expect(h.chose).toBe(1)
    expect(h.flagged).toEqual([])
  })

  it('Lead AI off: no check, routed as before', async () => {
    h.mode = 'off'
    await run()
    expect(h.chose).toBe(1)
    expect(h.flagged).toEqual([])
  })

  it('Suggest (practice) mode only watches: routed as set, no flag at creation', async () => {
    h.mode = 'suggest'
    await run()
    expect(h.chose).toBe(1)
    expect(h.flagged).toEqual([])
  })
})
