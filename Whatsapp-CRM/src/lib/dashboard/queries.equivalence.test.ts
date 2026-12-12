import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@prisma/client'

// The dashboard's chart, sparklines and response-time bars used to be
// computed in Node from every loaded message. They are now counted by the
// database (aggregates.ts). This test proves the two give the SAME numbers:
// the old algorithm (kept below as `reference*`, copied from the code it
// replaced) runs on in-memory fixture rows, and the real functions run the
// real SQL — through Prisma, not the pg driver — on the same rows.
//
// It needs a real PostgreSQL, so it runs only when DASHBOARD_EQUIV_DB names
// one (a database name on the DATABASE_URL server, or a full URL), e.g.
//
//   DASHBOARD_EQUIV_DB=crm_test_scratch node --env-file=.env.local \
//     node_modules/vitest/vitest.mjs run src/lib/dashboard/queries.equivalence.test.ts
//
// Everything is written inside one transaction that is rolled back at the
// end, so no row is left behind.

const target = process.env.DASHBOARD_EQUIV_DB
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
  prisma: new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        const c = h.client as Record<string, unknown> | null
        if (!c) throw new Error('no transaction open')
        const v = c[prop]
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(c) : v
      },
    },
  ),
}))

import { dayKey } from '@/lib/audit/zoned'
import { zonedDaysAgoStart, zonedLastNDayKeys, zonedMondayIndex } from './date-utils'
import { loadConversationsSeries, loadResponseTime, loadSparks } from './queries'

// 20:00 UTC on Sat 7 Nov = 01:30 Sun 8 Nov in Kolkata.
const NOW = new Date('2026-11-07T20:00:00Z')
// "Asia/Calcutta" is the old alias; the dashboard must still work with it
// (a server's Postgres may not know it) and read it as Asia/Kolkata.
const ZONE = 'Asia/Calcutta'

interface Msg { id: string; conv: string; sender: string; at: Date }
interface Conv { id: string; account: string; agent: string | null; contact: string }
interface Contact { id: string; account: string; at: Date }
interface Lead { id: string; account: string; contact: string; agent: string | null; score: string; at: Date }

class Rollback extends Error {}

// A small deterministic generator, so a failure can be reproduced.
function rng(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

// --- The old algorithm, over fixture rows ---------------------------------

function inChats(convs: Map<string, Conv>, account: string, agent: string | null, m: Msg): boolean {
  const c = convs.get(m.conv)
  return !!c && c.account === account && (!agent || c.agent === agent)
}

function referenceSeries(msgs: Msg[], convs: Map<string, Conv>, account: string, agent: string | null, rangeDays: number) {
  const start = zonedDaysAgoStart(rangeDays - 1, ZONE, NOW)
  const keys = zonedLastNDayKeys(rangeDays, ZONE, NOW)
  const buckets = new Map<string, { incoming: number; outgoing: number }>()
  for (const k of keys) buckets.set(k, { incoming: 0, outgoing: 0 })
  for (const row of msgs.filter((m) => m.at >= start && inChats(convs, account, agent, m))) {
    const bucket = buckets.get(dayKey(row.at, ZONE))
    if (!bucket) continue
    if (row.sender === 'customer') bucket.incoming += 1
    else bucket.outgoing += 1
  }
  return keys.map((day) => ({ day, ...(buckets.get(day) as { incoming: number; outgoing: number }) }))
}

function referenceResponse(msgs: Msg[], convs: Map<string, Conv>, account: string, agent: string | null) {
  const since = zonedDaysAgoStart(13, ZONE, NOW)
  const rows = msgs
    .filter((m) => m.at >= since && inChats(convs, account, agent, m))
    .sort((a, b) => (a.conv < b.conv ? -1 : a.conv > b.conv ? 1 : a.at.getTime() - b.at.getTime()))
  const samples: Array<{ customerAt: Date; responseAt: Date }> = []
  let currentConv = ''
  let pendingCustomer: Date | null = null
  for (const row of rows) {
    if (row.conv !== currentConv) {
      currentConv = row.conv
      pendingCustomer = null
    }
    if (row.sender === 'customer') {
      if (!pendingCustomer) pendingCustomer = row.at
    } else if (pendingCustomer) {
      samples.push({ customerAt: pendingCustomer, responseAt: row.at })
      pendingCustomer = null
    }
  }
  const thisWeekStart = zonedDaysAgoStart(zonedMondayIndex(NOW, ZONE), ZONE, NOW)
  const lastWeekStart = zonedDaysAgoStart(zonedMondayIndex(NOW, ZONE) + 7, ZONE, NOW)
  const byDow = new Map<number, number[]>()
  for (let i = 0; i < 7; i++) byDow.set(i, [])
  const thisWeek: number[] = []
  const lastWeek: number[] = []
  for (const s of samples) {
    const diffMin = (s.responseAt.getTime() - s.customerAt.getTime()) / 60_000
    if (diffMin < 0) continue
    byDow.get(zonedMondayIndex(s.customerAt, ZONE))!.push(diffMin)
    if (s.customerAt >= thisWeekStart) thisWeek.push(diffMin)
    else if (s.customerAt >= lastWeekStart && s.customerAt < thisWeekStart) lastWeek.push(diffMin)
  }
  const avg = (a: number[]) => (a.length === 0 ? null : a.reduce((x, y) => x + y, 0) / a.length)
  return {
    buckets: Array.from({ length: 7 }, (_, dow) => ({ dow, avgMinutes: avg(byDow.get(dow)!), samples: byDow.get(dow)!.length })),
    thisWeekAvg: avg(thisWeek),
    lastWeekAvg: avg(lastWeek),
  }
}

function referenceSparks(
  msgs: Msg[], convs: Map<string, Conv>, contacts: Contact[], leads: Lead[],
  account: string, agent: string | null, days: number,
) {
  const start = zonedDaysAgoStart(days - 1, ZONE, NOW)
  const keys = zonedLastNDayKeys(days, ZONE, NOW)
  const index = new Map(keys.map((k, i) => [k, i]))
  const zeros = () => keys.map(() => 0)
  const conversations = zeros(), messagesSent = zeros(), newContacts = zeros(), hotLeads = zeros()
  const seen = new Set<string>()
  for (const m of msgs.filter((x) => x.at >= start && inChats(convs, account, agent, x))) {
    const i = index.get(dayKey(m.at, ZONE))
    if (i === undefined) continue
    if (m.sender === 'customer') {
      const k = `${i}:${m.conv}`
      if (!seen.has(k)) { seen.add(k); conversations[i] += 1 }
    } else if (m.sender === 'agent') messagesSent[i] += 1
  }
  const mine = (c: Contact) => {
    if (c.account !== account) return false
    if (!agent) return true
    return [...convs.values()].some((v) => v.contact === c.id && v.agent === agent) || leads.some((l) => l.contact === c.id && l.agent === agent)
  }
  for (const c of contacts.filter((x) => x.at >= start && mine(x))) {
    const i = index.get(dayKey(c.at, ZONE))
    if (i !== undefined) newContacts[i] += 1
  }
  for (const l of leads.filter((x) => x.at >= start && x.account === account && (!agent || x.agent === agent) && x.score.toLowerCase() === 'hot')) {
    const i = index.get(dayKey(l.at, ZONE))
    if (i !== undefined) hotLeads[i] += 1
  }
  return { days: keys, conversations, newContacts, messagesSent, hotLeads }
}

// --- Fixture ---------------------------------------------------------------

describe.skipIf(!url)('dashboard: SQL aggregation gives the same numbers as the old in-memory counting', () => {
  let db: PrismaClient
  const A = randomUUID() // the account under test
  const B = randomUUID() // another account: its rows must never count
  // Two owners (one per account) and two agents, created inside the transaction.
  const users = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const [ownerA, ownerB, agent1, agent2] = users
  const msgs: Msg[] = []
  const convs = new Map<string, Conv>()
  const contacts: Contact[] = []
  const leads: Lead[] = []

  function build() {
    const rand = rng(20261207)
    const mk = (account: string, agent: string | null, n: number): Conv[] =>
      Array.from({ length: n }, () => {
        const contact: Contact = { id: randomUUID(), account, at: new Date(NOW.getTime() - rand() * 20 * 86_400_000) }
        contacts.push(contact)
        const c: Conv = { id: randomUUID(), account, agent, contact: contact.id }
        convs.set(c.id, c)
        return c
      })
    const [a1, a2] = [agent1, agent2]
    const chats = [...mk(A, a1, 3), ...mk(A, a2, 3), ...mk(A, null, 2), ...mk(B, a1, 2)]

    // Day-edge messages in Kolkata: 23:59:59 and 00:30 either side of midnight,
    // and the week and window boundaries.
    const edges = [
      '2026-11-07T18:29:59Z', '2026-11-07T18:30:00Z', '2026-11-07T19:00:00Z',
      '2026-11-01T18:29:59Z', '2026-11-01T18:30:00Z', // Mon 2 Nov starts at 18:30Z on 1 Nov
      '2026-10-25T18:29:59Z', '2026-10-25T18:30:00Z', // Mon 26 Oct
    ].map((s) => new Date(s))
    // Hand-written threads: runs of customer messages, bot replies, replies with
    // nobody waiting, and a customer who is never answered.
    const t = (c: Conv, minutes: number, sender: string, base: Date) =>
      msgs.push({ id: randomUUID(), conv: c.id, sender, at: new Date(base.getTime() + minutes * 60_000 + msgs.length) })
    for (const [i, base] of edges.entries()) {
      const c = chats[i % 3]
      t(c, 0, 'customer', base)
      t(c, 2, 'customer', base)
      t(c, 10, 'agent', base)
      t(c, 31, 'customer', base)
      t(c, 34, 'bot', base)
      t(c, 50, 'agent', base) // nobody waiting
      t(c, 90, 'customer', base) // never answered
    }
    // Plenty of random traffic over 20 days, in every chat, both accounts.
    for (const c of chats) {
      const count = 60 + Math.floor(rand() * 40)
      for (let i = 0; i < count; i++) {
        const at = new Date(NOW.getTime() - rand() * 20 * 86_400_000)
        const r = rand()
        msgs.push({ id: randomUUID(), conv: c.id, sender: r < 0.5 ? 'customer' : r < 0.85 ? 'agent' : r < 0.95 ? 'bot' : 'system', at })
      }
    }
    // Leads: hot in two spellings, warm, other agent, other account; contacts
    // reached only through a lead.
    const scores = ['Hot', 'hot', 'warm', 'HOT', 'cold']
    for (let i = 0; i < 40; i++) {
      const contact = contacts[Math.floor(rand() * contacts.length)]
      leads.push({
        id: randomUUID(),
        account: i % 7 === 0 ? B : A,
        contact: contact.id,
        agent: i % 3 === 0 ? a1 : i % 3 === 1 ? a2 : null,
        score: scores[i % scores.length],
        at: new Date(NOW.getTime() - rand() * 12 * 86_400_000),
      })
    }
    leads.push({ id: randomUUID(), account: A, contact: contacts[0].id, agent: a1, score: 'Hot', at: new Date('2026-11-07T18:29:59Z') })
    leads.push({ id: randomUUID(), account: A, contact: contacts[0].id, agent: a1, score: 'Hot', at: new Date('2026-11-07T18:30:00Z') })
  }

  async function insert(tx: PrismaClient) {
    const T = (d: Date) => d.toISOString()
    await tx.$executeRaw`INSERT INTO users (id, email, updated_at)
      SELECT u, 'zz_test_' || u::text || '@example.invalid', now() FROM unnest(${users}::uuid[]) AS u`
    await tx.$executeRaw`INSERT INTO accounts (id, name, owner_user_id, updated_at)
      SELECT a.id, 'zz_test dashboard', a.owner, now() FROM unnest(${[A, B]}::uuid[], ${[ownerA, ownerB]}::uuid[]) AS a(id, owner)`
    await tx.$executeRaw`INSERT INTO company_profiles (account_id, timezone) VALUES (${A}::uuid, ${ZONE})`
    await tx.$executeRaw`INSERT INTO contacts (id, account_id, user_id, phone, created_at, updated_at)
      SELECT c.id, c.account, ${ownerA}::uuid, 'zz' || substr(c.id::text, 1, 10), c.at::timestamptz, now()
      FROM unnest(${contacts.map((c) => c.id)}::uuid[], ${contacts.map((c) => c.account)}::uuid[], ${contacts.map((c) => T(c.at))}::text[]) AS c(id, account, at)`
    const cv = [...convs.values()]
    await tx.$executeRaw`INSERT INTO conversations (id, account_id, user_id, contact_id, assigned_agent_id, updated_at)
      SELECT c.id, c.account, ${ownerA}::uuid, c.contact, c.agent, now()
      FROM unnest(${cv.map((c) => c.id)}::uuid[], ${cv.map((c) => c.account)}::uuid[], ${cv.map((c) => c.contact)}::uuid[], ${cv.map((c) => c.agent)}::uuid[]) AS c(id, account, contact, agent)`
    await tx.$executeRaw`INSERT INTO messages (id, conversation_id, sender_type, created_at)
      SELECT m.id, m.conv, m.sender, m.at::timestamptz
      FROM unnest(${msgs.map((m) => m.id)}::uuid[], ${msgs.map((m) => m.conv)}::uuid[], ${msgs.map((m) => m.sender)}::text[], ${msgs.map((m) => T(m.at))}::text[]) AS m(id, conv, sender, at)`
    await tx.$executeRaw`INSERT INTO leads (id, account_id, user_id, title, contact_id, assigned_to, score, created_at, updated_at)
      SELECT l.id, l.account, ${ownerA}::uuid, 'zz_test lead', l.contact, l.agent, l.score, l.at::timestamptz, now()
      FROM unnest(${leads.map((l) => l.id)}::uuid[], ${leads.map((l) => l.account)}::uuid[], ${leads.map((l) => l.contact)}::uuid[], ${leads.map((l) => l.agent)}::uuid[], ${leads.map((l) => l.score)}::text[], ${leads.map((l) => T(l.at))}::text[]) AS l(id, account, contact, agent, score, at)`
  }

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url as string })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterAll(async () => {
    vi.useRealTimers()
    await db?.$disconnect()
  })

  it('chart, sparklines and response time are identical for managers and for each agent', async () => {
    build()
    expect(msgs.length).toBeGreaterThan(400)

    const checked: string[] = []
    await db
      .$transaction(
        async (tx) => {
          h.client = tx
          await insert(tx as unknown as PrismaClient)
          for (const agent of [null, agent1, agent2]) {
            const who = agent ?? 'manager'
            for (const range of [7, 14]) {
              expect(await loadConversationsSeries(A, range, agent), `series ${who} ${range}d`).toEqual(
                referenceSeries(msgs, convs, A, agent, range),
              )
              checked.push(`series ${who} ${range}d`)
            }
            expect(await loadSparks(A, 7, agent), `sparks ${who}`).toEqual(referenceSparks(msgs, convs, contacts, leads, A, agent, 7))
            checked.push(`sparks ${who}`)

            const got = await loadResponseTime(A, agent)
            const want = referenceResponse(msgs, convs, A, agent)
            expect(got.buckets.map((b) => [b.dow, b.samples]), `response samples ${who}`).toEqual(want.buckets.map((b) => [b.dow, b.samples]))
            got.buckets.forEach((b, i) => {
              if (want.buckets[i].avgMinutes === null) expect(b.avgMinutes).toBeNull()
              else expect(b.avgMinutes as number).toBeCloseTo(want.buckets[i].avgMinutes as number, 6)
            })
            for (const k of ['thisWeekAvg', 'lastWeekAvg'] as const) {
              if (want[k] === null) expect(got[k], `${k} ${who}`).toBeNull()
              else expect(got[k] as number, `${k} ${who}`).toBeCloseTo(want[k] as number, 6)
            }
            checked.push(`response ${who}`)
          }
          // It must have counted something, or equal-and-empty would pass.
          const m = await loadConversationsSeries(A, 14, null)
          expect(m.reduce((n, d) => n + d.incoming + d.outgoing, 0)).toBeGreaterThan(100)
          const rt = await loadResponseTime(A, null)
          expect(rt.buckets.reduce((n, b) => n + b.samples, 0)).toBeGreaterThan(20)
          expect(rt.thisWeekAvg).not.toBeNull()
          expect(rt.lastWeekAvg).not.toBeNull()
          // Day edges: 23:59:59 IST stays on 7 Nov, 00:00:00 IST is 8 Nov.
          const sp = await loadSparks(A, 7, null)
          expect(sp.hotLeads.at(-1)).toBeGreaterThanOrEqual(1)
          throw new Rollback()
        },
        { timeout: 120_000, maxWait: 20_000 },
      )
      .catch((e) => {
        if (!(e instanceof Rollback)) throw e
      })
    h.client = null
    expect(checked).toHaveLength(3 * 2 + 3 + 3)

    // Rolled back: nothing left behind.
    const left = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM accounts WHERE id = ${A}::uuid`
    expect(left[0].n).toBe(0)
  }, 180_000)
})
