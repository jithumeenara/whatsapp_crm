import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@prisma/client'

// The Branch report must add up to the business's own totals. This runs the
// real SQL (through Prisma) on fixture rows and checks, against
// buildSummary (the one place report figures are computed):
//   branches + Unassigned == leads, won, lost, revenue, calls;
//   a lead's own branch beats its number's; a switched-off branch and a lead
//   with neither fall to Unassigned; a deal or call with no lead is counted;
//   the period edge follows the business's time zone.
//
// It needs a real PostgreSQL, so it runs only when BRANCH_REPORT_DB names one
// (a database name on the DATABASE_URL server, or a full URL), e.g.
//
//   BRANCH_REPORT_DB=crm_test_scratch node --env-file=.env.local \
//     node_modules/vitest/vitest.mjs run src/lib/reports/branches.db.test.ts
//
// Migrations 225 and 226 are applied INSIDE the transaction, and everything is
// rolled back at the end, so nothing is left behind. (crm_prod_copy is too old
// for buildSummary; use crm_test_scratch.)

const target = process.env.BRANCH_REPORT_DB
const url = (() => {
  if (!target) return null
  if (/^postgres(ql)?:\/\//.test(target)) return target
  if (!process.env.DATABASE_URL) return null
  const u = new URL(process.env.DATABASE_URL)
  u.pathname = `/${target}`
  return u.toString()
})()

const h = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/db', () => ({
  prisma: new Proxy({}, {
    get: (_t, prop: string) => {
      const c = h.client as Record<string, unknown> | null
      if (!c) throw new Error('no transaction open')
      const v = c[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(c) : v
    },
  }),
}))

import { branchBreakdown } from './branches'
import { setLeadsBranch, setNumberBranch } from '@/lib/branches/store'
import { buildSummary } from './summary'
import { resolvePeriod } from './period'

const ZONE = 'Asia/Kolkata'
const NOW = new Date('2026-11-20T10:00:00Z')

/** Splits a migration file into statements, keeping $$ ... $$ blocks whole. */
function statements(sql: string): string[] {
  const out: string[] = []
  let cur = ''
  let inDollar = false
  for (const line of sql.split('\n')) {
    if (line.trim().startsWith('--')) continue
    cur += line + '\n'
    if ((line.match(/\$[A-Za-z_]*\$/g) ?? []).length % 2 === 1) inDollar = !inDollar
    if (!inDollar && line.trim().endsWith(';')) { out.push(cur.trim()); cur = '' }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

describe.skipIf(!url)('Branch report adds up to the totals', () => {
  let db: PrismaClient
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url as string }) })
  afterAll(async () => { await db?.$disconnect() })

  it('on real SQL', async () => {
    const period = resolvePeriod({ kind: 'custom', from: '2026-11-10', to: '2026-11-16' }, NOW, ZONE)!
    expect(period).toBeTruthy()
    const id = () => randomUUID()
    const [U, A, P, S] = [id(), id(), id(), id()]
    const [B1, B2, B3] = [id(), id(), id()]
    const [W1, W2, W3, W4] = [id(), id(), id(), id()]
    const [L1, L2, L3, L4, L5, L6, L7, L8, L9, L10] = Array.from({ length: 10 }, id)
    // 10 Nov 00:00 IST is 9 Nov 18:30 UTC.
    const inside = '2026-11-12T10:00:00Z'
    const justBefore = '2026-11-09T18:29:00Z' // 9 Nov 23:59 IST: yesterday for this business
    const justAfter = '2026-11-09T18:31:00Z' // 10 Nov 00:01 IST: the first minute

    let result: { sum: Record<string, number>; lines: Record<string, Record<string, number>>; total: Record<string, number>; stored: Record<string, string | null>; after: Record<string, Record<string, number>>; afterSum: number } | null = null
    await db.$transaction(async (tx) => {
      h.client = tx
      const sql = tx as unknown as PrismaClient
      for (const f of ['225_branches.sql', '226_lead_branch.sql']) {
        for (const st of statements(fs.readFileSync(path.join(process.cwd(), 'supabase', 'migrations', f), 'utf8'))) await sql.$executeRawUnsafe(st)
      }
      // Older copies lack columns later releases added to leads.
      for (const col of ['whatsapp_config_id uuid', 'closed_by uuid', 'lost_reason_key text', 'first_response_at timestamptz', 'first_response_by uuid', 'ad_id text', 'service_category_key text']) {
        await sql.$executeRawUnsafe(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS ${col}`)
      }
      for (const col of ['won_at timestamptz', 'lost_at timestamptz', 'closed_by uuid', "currency text DEFAULT 'INR'"]) {
        await sql.$executeRawUnsafe(`ALTER TABLE deals ADD COLUMN IF NOT EXISTS ${col}`)
      }
      await sql.$executeRaw`INSERT INTO users (id, email, updated_at) VALUES (${U}::uuid, ${'zz_test_' + U + '@example.com'}, now())`
      await sql.$executeRaw`INSERT INTO accounts (id, name, owner_user_id, updated_at) VALUES (${A}::uuid, 'zz_test branches', ${U}::uuid, now())`
      for (const [bid, name, on] of [[B1, 'North', true], [B2, 'South', true], [B3, 'Old', false]] as const) {
        await sql.$executeRaw`INSERT INTO branches (id, account_id, name, is_active) VALUES (${bid}::uuid, ${A}::uuid, ${name}, ${on})`
      }
      for (const [wid, branch] of [[W1, B1], [W2, B2], [W3, null], [W4, B3]] as const) {
        await sql.$executeRaw`INSERT INTO whatsapp_config (id, account_id, user_id, phone_number_id, access_token, branch_id, updated_at)
          VALUES (${wid}::uuid, ${A}::uuid, ${U}::uuid, ${'zz_' + wid}, 'x', ${branch}::uuid, now())`
      }
      // [id, number, own branch, created, hidden, outcome]
      const leads: Array<[string, string | null, string | null, string, boolean, 'open' | 'won' | 'lost']> = [
        [L1, W1, null, inside, false, 'won'],
        [L2, W2, null, inside, false, 'lost'],
        [L3, W1, B2, inside, false, 'won'], // own choice beats the number's North
        [L4, W3, null, inside, false, 'won'], // number with no branch
        [L5, null, null, inside, false, 'open'], // no number
        [L6, W4, null, inside, false, 'open'], // number's branch switched off
        [L7, W1, B3, inside, false, 'open'], // own branch switched off
        [L8, W1, null, inside, true, 'won'], // hidden: out of every count, its deal is not
        [L9, W1, null, justBefore, false, 'open'], // yesterday for the business
        [L10, W1, null, justAfter, false, 'open'], // first minute of the period
      ]
      for (const [lid, num, own, at, hidden, outcome] of leads) {
        const won = outcome === 'won' ? at : null
        const lost = outcome === 'lost' ? at : null
        await sql.$executeRaw`INSERT INTO leads (id, account_id, user_id, title, status, whatsapp_config_id, branch_id, created_at, updated_at, is_hidden, converted_at, lost_at, lost_reason)
          VALUES (${lid}::uuid, ${A}::uuid, ${U}::uuid, ${'zz_test ' + lid}, ${outcome === 'open' ? 'new' : 'closed'}, ${num}::uuid, ${own}::uuid,
                  ${at}::timestamptz, now(), ${hidden}, ${won}::timestamptz, ${lost}::timestamptz, ${outcome === 'lost' ? 'Too expensive' : null})`
      }
      await sql.$executeRaw`INSERT INTO pipelines (id, account_id, user_id, name) VALUES (${P}::uuid, ${A}::uuid, ${U}::uuid, 'zz_test')`
      await sql.$executeRaw`INSERT INTO pipeline_stages (id, pipeline_id, name) VALUES (${S}::uuid, ${P}::uuid, 'Won')`
      for (const [lead, value] of [[L1, 1000], [L3, 500], [L4, 200], [L8, 100], [null, 300]] as const) {
        await sql.$executeRaw`INSERT INTO deals (id, account_id, user_id, pipeline_id, stage_id, title, value, currency, status, won_at, lead_id, updated_at)
          VALUES (${id()}::uuid, ${A}::uuid, ${U}::uuid, ${P}::uuid, ${S}::uuid, 'zz_test', ${value}, 'INR', 'won', ${inside}::timestamptz, ${lead}::uuid, now())`
      }
      for (const [lead, connected] of [[L1, true], [L1, false], [L2, true], [L4, true], [null, true]] as const) {
        await sql.$executeRaw`INSERT INTO lead_activities (id, account_id, lead_id, type, title, metadata, created_at)
          VALUES (${id()}::uuid, ${A}::uuid, ${lead}::uuid, 'call', 'Call', ${JSON.stringify({ connected })}::jsonb, ${inside}::timestamptz)`
      }

      const b = await branchBreakdown({ accountId: A, from: period.from, to: period.to })
      const sum = await buildSummary({ accountId: A, userId: null, period, now: NOW, tz: ZONE })
      const all = [...b.branches, b.unassigned]
      const lines: Record<string, Record<string, number>> = {}
      for (const l of all) lines[l.name] = { leads: l.leads, won: l.won, lost: l.lost, calls: l.calls, revenue: l.revenue.reduce((s, m) => s + m.amount, 0) }
      const add = (k: 'leads' | 'won' | 'lost' | 'calls') => all.reduce((s, l) => s + l[k], 0)
      result = {
        sum: {
          leads: add('leads'), won: add('won'), lost: add('lost'), calls: add('calls') + b.unlinkedCalls,
          revenue: all.reduce((s, l) => s + l.revenue.reduce((x, m) => x + m.amount, 0), 0), unlinked: b.unlinkedCalls,
        },
        lines,
        total: {
          leads: sum.cohort.total, won: sum.wonInPeriod, lost: sum.lostInPeriod, calls: sum.calls.total,
          revenue: sum.revenue.reduce((s, m) => s + m.amount, 0), unlinked: 1,
        },
        stored: {}, after: {}, afterSum: 0,
      }
      // What the trigger wrote at insert time.
      const stored: Record<string, string | null> = {}
      for (const [name, lid] of [['L1', L1], ['L3', L3], ['L4', L4], ['L5', L5]] as const) {
        const rows = await sql.$queryRaw<Array<{ b: string | null }>>`SELECT branch_id::text AS b FROM leads WHERE id = ${lid}::uuid`
        stored[name] = rows[0].b
      }
      // Moving the number to another branch later must not move leads that already arrived.
      await sql.$executeRaw`UPDATE whatsapp_config SET branch_id = ${B2}::uuid WHERE id = ${W1}::uuid`
      const b2 = await branchBreakdown({ accountId: A, from: period.from, to: period.to })
      const after: Record<string, Record<string, number>> = {}
      for (const l of [...b2.branches, b2.unassigned]) after[l.name] = { leads: l.leads }
      const afterSum = [...b2.branches, b2.unassigned].reduce((s, l) => s + l.leads, 0)
      result = { ...result!, stored, after, afterSum }
      // One rule: a lead keeps the branch it was stamped with.
      const [W5, L11, L12, L13] = [id(), id(), id(), id()]
      await sql.$executeRaw`INSERT INTO whatsapp_config (id, account_id, user_id, phone_number_id, access_token, updated_at) VALUES (${W5}::uuid, ${A}::uuid, ${U}::uuid, ${'zz_' + W5}, 'x', now())`
      for (const [lid, own] of [[L11, null], [L12, B2], [L13, null]] as const) {
        await sql.$executeRaw`INSERT INTO leads (id, account_id, user_id, title, status, whatsapp_config_id, branch_id, updated_at) VALUES (${lid}::uuid, ${A}::uuid, ${U}::uuid, 'zz_test', 'new', ${W5}::uuid, ${own}::uuid, now())`
      }
      const branchOf = async (lid: string) => (await sql.$queryRaw<Array<{ b: string | null }>>`SELECT branch_id::text AS b FROM leads WHERE id = ${lid}::uuid`)[0].b
      const beforeFirst = [await branchOf(L11), await branchOf(L12)]
      expect((await setNumberBranch(A, W5, B1)).numbers).toBe(1) // the number's first branch
      const stamped = [await branchOf(L11), await branchOf(L12)]
      expect((await setNumberBranch(A, 'ffffffff-ffff-4fff-8fff-ffffffffffff', B1)).numbers).toBe(0) // not this business's number
      await setNumberBranch(A, W5, B2) // the number moves
      const afterMove = [await branchOf(L11), await branchOf(L12)]
      const changed = await setLeadsBranch(A, [L11, L4, L13], null) // "use the number's branch"
      const rule = {
        beforeFirst, stamped, afterMove,
        changed: Object.fromEntries(changed.map((c) => [c.id === L11 ? 'L11' : c.id === L4 ? 'L4' : 'L13', [c.previous, null]])),
        nowL11: await branchOf(L11), nowL4: await branchOf(L4), nowL13: await branchOf(L13),
      }
      await setNumberBranch(A, W5, null) // taking the branch off a number moves nobody
      expect(await branchOf(L13)).toBe(B2)
      expect(rule.beforeFirst).toEqual([null, B2])
      expect(rule.stamped).toEqual([B1, B2]) // stamped; an own choice is left alone
      expect(rule.afterMove).toEqual([B1, B2]) // the number moved, the leads stayed
      expect(rule.nowL11).toBe(B2) // now follows the number's current branch
      expect(rule.nowL13).toBe(B2)
      expect(rule.nowL4).toBeNull() // number without a branch: none
      expect(changed.find((c) => c.id === L11)?.previous).toBe(B1)

      // A number that moves from A to B: its unstamped leads were counted under A, so they stay in A.
      const [W6, W7, W8] = [id(), id(), id()]
      const [M1a, M1b, M2a, M3a, M3b] = [id(), id(), id(), id(), id()]
      for (const [wid, br] of [[W6, null], [W7, null], [W8, null]] as const) {
        await sql.$executeRaw`INSERT INTO whatsapp_config (id, account_id, user_id, phone_number_id, access_token, branch_id, updated_at) VALUES (${wid}::uuid, ${A}::uuid, ${U}::uuid, ${'zz_' + wid}, 'x', ${br}::uuid, now())`
      }
      for (const [lid, wid] of [[M1a, W6], [M1b, W6], [M2a, W7], [M3a, W8], [M3b, W8]] as const) {
        await sql.$executeRaw`INSERT INTO leads (id, account_id, user_id, title, status, whatsapp_config_id, updated_at) VALUES (${lid}::uuid, ${A}::uuid, ${U}::uuid, 'zz_test', 'new', ${wid}::uuid, now())`
      }
      // The old state: the number already had its branch, the leads have no stamp. W7's branch is switched off.
      await sql.$executeRaw`UPDATE whatsapp_config SET branch_id = ${B1}::uuid WHERE id = ${W6}::uuid`
      await sql.$executeRaw`UPDATE whatsapp_config SET branch_id = ${B3}::uuid WHERE id = ${W7}::uuid`
      await setNumberBranch(A, W6, B2)
      await setNumberBranch(A, W7, B2)
      expect([await branchOf(M1a), await branchOf(M1b)]).toEqual([B1, B1]) // counted under A before the move: stay in A
      expect(await branchOf(M2a)).toBeNull() // were Unassigned (A switched off): stay Unassigned
      // First branch ever: the earlier leads are placed in it, and the answer says how many and which.
      const first = await setNumberBranch(A, W8, B1)
      expect(first.numbers).toBe(1)
      expect(first.previous).toBeNull()
      expect(first.stamped).toBe(2)
      expect([...first.ids].sort()).toEqual([M3a, M3b].sort())
      // A branch that is switched off cannot be given, whatever the caller checked before.
      expect((await setNumberBranch(A, W8, B3)).numbers).toBe(0)
      expect(await setLeadsBranch(A, [M3a], B3)).toEqual([])
      // A lead already in that branch is not counted as changed.
      expect(await setLeadsBranch(A, [M3a, M3b], B1)).toEqual([])
      const some = await setLeadsBranch(A, [M3a, M3b], B2)
      expect(some.map((r) => r.previous)).toEqual([B1, B1])
      throw new Error('ROLLBACK') // nothing is kept
    }, { timeout: 240_000, maxWait: 30_000 }).catch((e: Error) => { if (e.message !== 'ROLLBACK') throw e })

    const r = result!
    // Lines always add up to the business's own totals.
    expect(r.sum).toEqual(r.total)
    // The period edge follows the business's zone: L9 out, L10 in (+ L1..L7 = 8 leads; L8 hidden).
    expect(r.total.leads).toBe(8)
    // L1, L10 and L7 (its own branch is off, so its number's North applies); the hidden L8's deal follows its lead.
    expect(r.lines.North).toMatchObject({ leads: 3, won: 1, lost: 0, calls: 2, revenue: 1100 })
    expect(r.lines.South).toMatchObject({ leads: 2, won: 1, lost: 1, calls: 1, revenue: 500 }) // L2, L3 (own choice)
    // L4 (number without branch), L5 (no number), L6 (number's branch off); the deals of L4 and of no lead.
    expect(r.lines.Unassigned).toMatchObject({ leads: 3, won: 1, lost: 0, calls: 1, revenue: 500 })
    expect(r.sum.unlinked).toBe(1)
    // The trigger wrote the arrival branch; an explicit one and 'no branch' are left alone.
    expect(r.stored).toEqual({ L1: B1, L3: B2, L4: null, L5: null })
    // The number moved to South afterwards: leads that arrived on it stay in North (L1, L10), the rest still add up.
    expect(r.after.North.leads).toBe(2)
    expect(r.afterSum).toBe(r.total.leads)
  }, 280_000)
})
