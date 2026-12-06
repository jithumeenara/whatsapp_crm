import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  versions: [] as Row[],
  wheres: [] as unknown[],
  upserts: [] as Array<{ create: Row; update: Row }>,
  /** Throw this many P2002 errors from upsert before it works. */
  collide: 0,
  /** Run this once, right before the next read of the row (another save landing in between). */
  beforeRead: null as null | (() => void),
  /** Run this once, right after the next read of the row (another save landing between the read and the write). */
  afterRead: null as null | (() => void),
}))

const keyOf = (w: { account_id_agent_key: { account_id: string; agent_key: string } }) => `${w.account_id_agent_key.account_id}:${w.account_id_agent_key.agent_key}`

vi.mock('@/lib/db', () => {
  const model = {
    aiAgentProfile: {
      findUnique: async ({ where }: { where: never }) => {
        h.wheres.push(where)
        const f = h.beforeRead
        h.beforeRead = null
        f?.()
        const got = h.rows.get(keyOf(where)) ?? null
        const g = h.afterRead
        h.afterRead = null
        g?.()
        return got ? { ...got } : null
      },
      updateMany: async ({ where, data }: { where: { account_id: string; agent_key: string; version: number }; data: Row }) => {
        const k = `${where.account_id}:${where.agent_key}`
        const cur = h.rows.get(k)
        if (!cur || cur.version !== where.version) return { count: 0 }
        const { version, ...rest } = data as { version?: { increment: number } } & Row
        h.rows.set(k, { ...cur, ...rest, version: version ? (cur.version as number) + version.increment : cur.version, updated_at: new Date('2026-12-06') })
        return { count: 1 }
      },
      upsert: async ({ where, create, update }: { where: never; create: Row; update: Row }) => {
        h.wheres.push(where)
        h.upserts.push({ create, update })
        if (h.collide > 0) {
          h.collide -= 1
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
        }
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

import { listVersions, loadProfile, restoreVersion, saveProfile, saveProfileFromBody } from './profile-store'
import { DEFAULT_PROFILE, type AgentProfile } from './profile'

const make = (over: Partial<AgentProfile> = {}): AgentProfile => ({ ...DEFAULT_PROFILE, ...over })
const save = (profile: AgentProfile, accountId = 'acc') => saveProfile({ accountId, agentKey: 'lead', userId: 'u1', profile })

beforeEach(() => { h.rows.clear(); h.versions = []; h.wheres = []; h.upserts = []; h.collide = 0; h.beforeRead = null })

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

describe('saveProfileFromBody: training and alert saves do not overwrite each other', () => {
  const put = (body: unknown, expectedVersion?: number, accountId = 'acc') =>
    saveProfileFromBody({ accountId, agentKey: 'lead', userId: 'u1', body, expectedVersion })

  it('an alerts-only save leaves training the way another save just left it', async () => {
    await save(make({ tone: 'formal', hot_rules: ['Asks for a visit'] }))
    // the training save lands just before this save reads the row
    h.beforeRead = () => { h.rows.set('acc:lead', { ...h.rows.get('acc:lead')!, tone: 'casual', hot_rules: ['Asks for a demo'], version: 2 }) }
    const r = await put({ alerts_enabled: true })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.stored.profile).toMatchObject({ tone: 'casual', hot_rules: ['Asks for a demo'], alerts_enabled: true })
    expect(r.stored.version).toBe(2)
  })

  it('a training save leaves alerts the way another save just left them', async () => {
    await save(make({ tone: 'formal' }))
    h.beforeRead = () => { h.rows.set('acc:lead', { ...h.rows.get('acc:lead')!, alerts_enabled: true, alert_on: ['error'] }) }
    const r = await put({ tone: 'casual' })
    expect(r.ok && r.stored.profile).toMatchObject({ tone: 'casual', alerts_enabled: true, alert_on: ['error'] })
  })

  it('writes only the fields that were sent', async () => {
    await save(make({ tone: 'formal' }))
    h.upserts = []
    await put({ alerts_enabled: true })
    expect(Object.keys(h.upserts[0].update).sort()).toEqual(['alerts_enabled', 'updated_by'])
    h.upserts = []
    await put({ instructions: 'hi', hot_rules: ['a'] })
    expect(Object.keys(h.upserts[0].update).sort()).toEqual(['hot_rules', 'instructions', 'updated_by', 'version'])
  })

  it('a first save creates the whole row from defaults plus what was sent', async () => {
    const r = await put({ tone: 'casual' })
    expect(r.ok && r.stored.version).toBe(1)
    expect(h.upserts[0].create).toMatchObject({ account_id: 'acc', agent_key: 'lead', tone: 'casual', alerts_enabled: false })
  })

  it('refuses a bad body and writes nothing', async () => {
    const r = await put({ tone: 'angry' })
    expect(r).toMatchObject({ ok: false, reason: 'invalid' })
    expect(h.upserts).toHaveLength(0)
    expect(await put(null)).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('a training save made on an old version is refused, and writes nothing', async () => {
    await save(make({ tone: 'formal' }))           // version 1
    await save(make({ tone: 'casual' }))           // version 2, by someone else
    h.upserts = []
    const r = await put({ tone: 'professional' }, 1)
    expect(r).toMatchObject({ ok: false, reason: 'stale', currentVersion: 2 })
    expect(h.upserts).toHaveLength(0)
    expect((await loadProfile('acc', 'lead'))!.tone).toBe('casual')
  })

  it('a training save on the current version goes through, and so does a first save at version 0', async () => {
    expect((await put({ tone: 'formal' }, 0)).ok).toBe(true)
    expect((await put({ tone: 'casual' }, 1)).ok).toBe(true)
    expect((await put({ tone: 'professional' }, 2)).ok).toBe(true)
  })

  it('an alerts-only save does not need the training version', async () => {
    await save(make({ tone: 'formal' }))
    await save(make({ tone: 'casual' }))
    expect((await put({ alerts_enabled: true }, 1)).ok).toBe(true)
  })

  it('the version check also holds when the version moves between the check and the write', async () => {
    await save(make({ tone: 'formal' }))
    h.beforeRead = () => { h.rows.set('acc:lead', { ...h.rows.get('acc:lead')!, tone: 'casual', version: 2 }) }
    expect(await put({ tone: 'professional' }, 1)).toMatchObject({ ok: false, reason: 'stale' })
  })

  it('two saves on the same version at once: the one that loses the race is refused and writes nothing', async () => {
    await save(make({ tone: 'formal' }))
    // another save lands after this one has read version 1 and before it writes
    h.afterRead = () => { h.rows.set('acc:lead', { ...h.rows.get('acc:lead')!, tone: 'casual', version: 2 }) }
    h.upserts = []
    expect(await put({ tone: 'professional' }, 1)).toMatchObject({ ok: false, reason: 'stale', currentVersion: 2 })
    expect((await loadProfile('acc', 'lead'))!.tone).toBe('casual')
    expect(h.versions).toHaveLength(1)
  })

  it('retries once when two first saves collide', async () => {
    h.collide = 1
    const r = await put({ tone: 'formal' })
    expect(r.ok && r.stored.profile.tone).toBe('formal')
    expect(h.upserts).toHaveLength(2)
    expect(h.versions).toHaveLength(1)
  })

  it('does not retry a second time', async () => {
    h.collide = 2
    await expect(put({ tone: 'formal' })).rejects.toThrow(/Unique constraint/)
    expect(h.upserts).toHaveLength(2)
  })

  it('restoring writes only the training fields, never alerts', async () => {
    await save(make({ tone: 'formal', instructions: 'first' }))
    await save(make({ tone: 'casual', instructions: 'second' }))
    h.upserts = []
    const r = await restoreVersion({ accountId: 'acc', agentKey: 'lead', userId: 'u2', version: 1 })
    expect(r.ok).toBe(true)
    expect(Object.keys(h.upserts[0].update).some((k) => k.startsWith('alert'))).toBe(false)
  })
})
