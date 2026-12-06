import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  versions: [] as Row[],
  wheres: [] as unknown[],
}))

const keyOf = (w: { account_id_agent_key: { account_id: string; agent_key: string } }) => `${w.account_id_agent_key.account_id}:${w.account_id_agent_key.agent_key}`

vi.mock('@/lib/db', () => {
  const model = {
    aiAgentProfile: {
      findUnique: async ({ where }: { where: never }) => { h.wheres.push(where); return h.rows.get(keyOf(where)) ?? null },
      upsert: async ({ where, create, update }: { where: never; create: Row; update: Row }) => {
        h.wheres.push(where)
        const k = keyOf(where)
        const cur = h.rows.get(k)
        let next: Row
        if (!cur) next = { ...create, updated_at: new Date('2026-12-06') }
        else {
          const { version, ...rest } = update as { version?: { increment: number } } & Row
          next = { ...cur, ...rest, version: version ? (cur.version as number) + version.increment : cur.version, updated_at: new Date('2026-12-06') }
        }
        h.rows.set(k, next)
        return next
      },
    },
    aiAgentProfileVersion: {
      create: async ({ data }: { data: Row }) => { h.versions.push(data); return data },
      findMany: async ({ where, take }: { where: Row; take: number }) => { h.wheres.push(where); return h.versions.filter((v) => v.account_id === where.account_id).slice().reverse().slice(0, take).map((v) => ({ ...v, created_at: new Date('2026-12-06') })) },
      findUnique: async ({ where }: { where: { account_id_agent_key_version: Row } }) => {
        h.wheres.push(where)
        const w = where.account_id_agent_key_version
        return h.versions.find((v) => v.account_id === w.account_id && v.agent_key === w.agent_key && v.version === w.version) ?? null
      },
    },
  }
  return { prisma: { ...model, $transaction: async (fn: (tx: typeof model) => unknown) => fn(model) } }
})

import { listVersions, loadProfile, restoreVersion, saveProfile } from './profile-store'
import { DEFAULT_PROFILE, type AgentProfile } from './profile'

const make = (over: Partial<AgentProfile> = {}): AgentProfile => ({ ...DEFAULT_PROFILE, ...over })
const save = (profile: AgentProfile, accountId = 'acc') => saveProfile({ accountId, agentKey: 'lead', userId: 'u1', profile })

beforeEach(() => { h.rows.clear(); h.versions = []; h.wheres = [] })

describe('profile store', () => {
  it('returns null for a business that never saved one', async () => {
    expect(await loadProfile('acc', 'lead')).toBeNull()
  })

  it('the first training save is version 1 with a snapshot of the training fields only', async () => {
    const s = await save(make({ tone: 'formal', instructions: 'hello', alerts_enabled: true }))
    expect(s.version).toBe(1)
    expect(h.versions).toHaveLength(1)
    expect(h.versions[0]).toMatchObject({ account_id: 'acc', agent_key: 'lead', version: 1, created_by: 'u1' })
    expect(h.versions[0].snapshot).toMatchObject({ tone: 'formal', instructions: 'hello' })
    expect(Object.keys(h.versions[0].snapshot as object)).not.toContain('alerts_enabled')
  })

  it('goes up by one when the training changes, and not when only alerts change', async () => {
    await save(make({ tone: 'formal' }))
    expect((await save(make({ tone: 'casual' }))).version).toBe(2)
    expect((await save(make({ tone: 'casual', alerts_enabled: true }))).version).toBe(2)
    expect(h.versions.map((v) => v.version)).toEqual([1, 2])
  })

  it('an alerts-only first save makes version 0 and no snapshot', async () => {
    const s = await save(make({ alerts_enabled: true }))
    expect(s.version).toBe(0)
    expect(h.versions).toHaveLength(0)
    expect((await loadProfile('acc', 'lead'))!.alerts_enabled).toBe(true)
  })

  it('keeps businesses apart: every lookup carries the account id', async () => {
    await save(make({ tone: 'formal' }), 'acc-a')
    await save(make({ tone: 'casual' }), 'acc-b')
    expect((await loadProfile('acc-a', 'lead'))!.tone).toBe('formal')
    expect((await loadProfile('acc-b', 'lead'))!.tone).toBe('casual')
    expect(await loadProfile('acc-c', 'lead')).toBeNull()
    await listVersions('acc-a', 'lead')
    for (const w of h.wheres as Array<Record<string, unknown>>) {
      expect(JSON.stringify(w)).toMatch(/acc-[abc]|"acc"/)
    }
    expect(await listVersions('acc-c', 'lead')).toEqual([])
    expect((await listVersions('acc-a', 'lead')).map((v) => v.version)).toEqual([1])
  })

  it('restoring writes a new version, keeps the old ones, and leaves alerts as they are', async () => {
    await save(make({ tone: 'formal', instructions: 'first' }))
    await save(make({ tone: 'casual', instructions: 'second', alerts_enabled: true }))
    const r = await restoreVersion({ accountId: 'acc', agentKey: 'lead', userId: 'u2', version: 1 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.stored.version).toBe(3)
    expect(r.stored.profile).toMatchObject({ tone: 'formal', instructions: 'first', alerts_enabled: true })
    expect(h.versions.map((v) => v.version)).toEqual([1, 2, 3])
    expect(h.versions[2].created_by).toBe('u2')
  })

  it('cannot restore a version of another business or one that does not exist', async () => {
    await save(make({ tone: 'formal' }), 'acc-a')
    expect(await restoreVersion({ accountId: 'acc-b', agentKey: 'lead', userId: 'u', version: 1 })).toEqual({ ok: false, reason: 'not_found' })
    expect(await restoreVersion({ accountId: 'acc-a', agentKey: 'lead', userId: 'u', version: 9 })).toEqual({ ok: false, reason: 'not_found' })
    expect(await restoreVersion({ accountId: 'acc-a', agentKey: 'lead', userId: 'u', version: 0 })).toEqual({ ok: false, reason: 'not_found' })
  })
})
