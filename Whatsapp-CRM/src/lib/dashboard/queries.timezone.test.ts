import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/** The arguments a Prisma call receives, as far as these tests read them. */
type MockArgs = { where?: Record<string, { gte?: Date; lt?: Date } | undefined> } | undefined

// Bug: the dashboard's "today", "yesterday" and per-day buckets were cut
// on the SERVER clock. One customer VPS runs on UTC while the business is
// in India, so "today" began at 05:30 IST and a message sent at 00:30 IST
// landed on the previous day. Day boundaries must follow the business's
// own time zone (AGENTS.md rule 10), whatever the server clock says.

const h = vi.hoisted(() => {
  const originalTz = process.env.TZ
  process.env.TZ = 'UTC' // the VPS
  return {
    originalTz,
    calls: [] as Array<{ model: string; method: string; args: MockArgs }>,
    rows: {} as Record<string, unknown[]>,
    /** SQL the dashboard ran: text, bound values, and the rows to hand back. */
    raw: [] as Array<{ text: string; values: unknown[] }>,
    rawRows: {} as Record<string, unknown[]>,
  }
})

vi.mock('@/lib/db', () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => (args?: MockArgs) => {
          h.calls.push({ model: name, method, args })
          if (name === 'companyProfile') return Promise.resolve({ timezone: 'Asia/Kolkata' })
          if (method === 'count') return Promise.resolve(0)
          if (method === 'findMany') return Promise.resolve(h.rows[name] ?? [])
          return Promise.resolve([])
        },
      },
    )
  const queryRaw = (first: { sql: string; values: unknown[] } | TemplateStringsArray, ...vals: unknown[]) => {
    const text = Array.isArray(first) ? (first as unknown as string[]).join('?') : (first as { sql: string }).sql
    const values = Array.isArray(first) ? vals : (first as { values: unknown[] }).values
    h.raw.push({ text, values })
    if (/pg_timezone_names/.test(text)) return Promise.resolve([{ ok: 1 }])
    const kind = /FROM messages/.test(text) ? (/count\(DISTINCT/.test(text) ? 'sparkMessages' : /is_c/.test(text) ? 'response' : 'series')
      : /FROM contacts/.test(text) ? 'sparkContacts' : /FROM leads/.test(text) ? 'sparkLeads' : 'other'
    return Promise.resolve(h.rawRows[kind] ?? [])
  }
  return { prisma: new Proxy({ $queryRaw: queryRaw } as Record<string, unknown>, { get: (t, name: string) => (name in t ? t[name] : model(name)) }) }
})

import { loadConversationsSeries, loadMetrics, loadResponseTime, loadSparks } from './queries'

const ACCOUNT = 'acc-tz'

// 20:00 UTC on 7 Nov is 01:30 on 8 Nov in Kolkata.
const NOW = new Date('2026-11-07T20:00:00Z')
const KOLKATA_TODAY = '2026-11-07T18:30:00.000Z'
const KOLKATA_YESTERDAY = '2026-11-06T18:30:00.000Z'

beforeEach(() => {
  h.calls.length = 0
  h.rows = {}
  h.raw.length = 0
  h.rawRows = {}
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

afterAll(() => {
  vi.useRealTimers()
  if (h.originalTz === undefined) delete process.env.TZ
  else process.env.TZ = h.originalTz
})

function createdAt(model: string): Array<{ gte?: Date; lt?: Date }> {
  return h.calls
    .filter((c) => c.model === model && c.args?.where?.created_at)
    .map((c) => c.args!.where!.created_at!)
}

describe('dashboard days follow the business time zone, not the server clock', () => {
  it("starts today at midnight in Kolkata (18:30 UTC the day before)", async () => {
    await loadMetrics(ACCOUNT, null)
    const windows = createdAt('contact')
    expect(windows).toHaveLength(2)
    const [today, yesterday] = windows
    expect(today.gte?.toISOString()).toBe(KOLKATA_TODAY)
    expect(yesterday.gte?.toISOString()).toBe(KOLKATA_YESTERDAY)
    expect(yesterday.lt?.toISOString()).toBe(KOLKATA_TODAY)
  })

  it('asks the database for the chart in the Kolkata zone, from Kolkata midnight', async () => {
    h.rawRows.series = [
      { day: '2026-11-08', incoming: 1, outgoing: 2 },
      { day: '2026-10-01', incoming: 9, outgoing: 9 }, // outside the window: ignored
    ]
    const series = await loadConversationsSeries(ACCOUNT, 7, null)
    expect(series.at(-1)).toEqual({ day: '2026-11-08', incoming: 1, outgoing: 2 })
    expect(series).toHaveLength(7)
    const q = h.raw.find((x) => /FROM messages/.test(x.text))!
    expect(q.values).toContain(ACCOUNT)
    expect(q.values).toContain('Asia/Kolkata')
    expect(q.values.some((v) => v instanceof Date && v.toISOString() === '2026-11-01T18:30:00.000Z')).toBe(true)
  })

  it('builds the sparklines from per-day counts in the Kolkata zone', async () => {
    h.rawRows.sparkMessages = [{ day: '2026-11-08', conversations: 3, sent: 4 }]
    h.rawRows.sparkContacts = [{ day: '2026-11-08', n: 5 }]
    h.rawRows.sparkLeads = [{ day: '2026-11-07', n: 2 }]
    const sparks = await loadSparks(ACCOUNT, 7, null)
    expect(sparks.days.at(-1)).toBe('2026-11-08')
    expect(sparks.conversations.at(-1)).toBe(3)
    expect(sparks.messagesSent.at(-1)).toBe(4)
    expect(sparks.newContacts.at(-1)).toBe(5)
    expect(sparks.hotLeads.at(-2)).toBe(2)
    expect(h.raw.filter((x) => /FROM (messages|contacts|leads)/.test(x.text)).every((x) => x.values.includes('Asia/Kolkata'))).toBe(true)
  })

  it('response time: windows start at Kolkata midnight and weeks run Monday to Sunday in Kolkata', async () => {
    h.rawRows.response = [
      { dow: 6, samples: 1, total: 10, tw_n: 1, tw_sum: 10, lw_n: 0, lw_sum: null },
    ]
    const rt = await loadResponseTime(ACCOUNT, null)
    const q = h.raw.find((x) => /is_c/.test(x.text))!
    const dates = q.values.filter((v): v is Date => v instanceof Date).map((d) => d.toISOString())
    expect(dates).toContain('2026-10-25T18:30:00.000Z') // 14-day window
    expect(dates).toContain('2026-11-01T18:30:00.000Z') // this week: Mon 2 Nov, Kolkata
    expect(dates).toContain('2026-10-25T18:30:00.000Z') // last week: Mon 26 Oct, Kolkata
    expect(rt.buckets[6]).toEqual({ dow: 6, avgMinutes: 10, samples: 1 }) // Sunday
    expect(rt.buckets[5].samples).toBe(0)
    expect(rt.thisWeekAvg).toBe(10)
    expect(rt.lastWeekAvg).toBeNull()
  })
})
