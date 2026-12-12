import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug: an agent's dashboard counted and listed the whole account — every
// open chat, every customer's message in Recent Activity ("New message
// from JITHU L R" for chats assigned to somebody else), every new
// contact, every hot lead. The Inbox shows an agent only the chats
// assigned to them; the dashboard must show the same work and no more.

const h = vi.hoisted(() => ({
  calls: [] as Array<{ model: string; method: string; where: unknown }>,
  /** Raw SQL the dashboard ran (heavy counts and sums moved into the database). */
  raw: [] as Array<{ text: string; values: unknown[] }>,
}))

vi.mock('@/lib/db', () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => (args?: { where?: unknown }) => {
          h.calls.push({ model: name, method, where: args?.where })
          return Promise.resolve(method === 'count' ? 0 : [])
        },
      },
    )
  return {
    prisma: new Proxy(
      {
        // Called as a tagged template or with a Prisma.sql object.
        $queryRaw: (first: { sql: string; values: unknown[] } | TemplateStringsArray, ...vals: unknown[]) => {
          const text = Array.isArray(first) ? (first as unknown as string[]).join('?') : (first as { sql: string }).sql
          const values = Array.isArray(first) ? vals : (first as { values: unknown[] }).values
          h.raw.push({ text, values })
          return Promise.resolve(/pg_timezone_names/.test(text) ? [{ ok: 1 }] : [])
        },
      } as Record<string, unknown>,
      { get: (t, name: string) => (name in t ? t[name] : model(name)) },
    ),
  }
})

import {
  loadActivity,
  loadConversationsSeries,
  loadCRMStats,
  loadMetrics,
  loadResponseTime,
  loadSparks,
} from './queries'

const ACCOUNT = 'acc-1'
const AGENT = 'agent-1'

async function loadEverything(agentId: string | null) {
  await loadMetrics(ACCOUNT, agentId)
  await loadConversationsSeries(ACCOUNT, 7, agentId)
  await loadResponseTime(ACCOUNT, agentId)
  await loadActivity(ACCOUNT, 8, false, agentId)
  await loadCRMStats(ACCOUNT, agentId)
  await loadSparks(ACCOUNT, 7, agentId)
}

/** Customer-facing work: these must be narrowed to the agent's own. */
const WORK = ['conversation', 'message', 'contact', 'lead', 'followUp', 'task']

beforeEach(() => {
  h.calls.length = 0
  h.raw.length = 0
})

/** The aggregation queries (not the zone lookup). */
const dataQueries = () => h.raw.filter((q) => /FROM (messages|contacts|leads)/.test(q.text))

describe("an agent's dashboard shows only the agent's own work", () => {
  it('limits every chat, message, contact, lead, follow-up and task query to that agent', async () => {
    await loadEverything(AGENT)
    const work = h.calls.filter((c) => WORK.includes(c.model))
    expect(work.length).toBeGreaterThan(0)
    const unscoped = work.filter((c) => !JSON.stringify(c.where ?? {}).includes(AGENT))
    expect(unscoped.map((c) => `${c.model}.${c.method}`)).toEqual([])
  })

  it('limits every aggregation that runs as SQL to that agent and that account', async () => {
    await loadEverything(AGENT)
    const q = dataQueries()
    // series, response time, and the three sparkline queries
    expect(q.length).toBeGreaterThanOrEqual(5)
    expect(q.filter((x) => !x.values.includes(AGENT)).map((x) => x.text)).toEqual([])
    expect(q.filter((x) => !x.values.includes(ACCOUNT)).map((x) => x.text)).toEqual([])
  })

  it('does not list account-wide broadcasts or automation runs to an agent', async () => {
    await loadEverything(AGENT)
    const accountWide = h.calls.filter((c) => c.model === 'broadcast' || c.model === 'automationLog')
    expect(accountWide).toEqual([])
  })

  it('still shows the whole account to somebody who manages the team', async () => {
    await loadEverything(null)
    expect(h.calls.some((c) => JSON.stringify(c.where ?? {}).includes(AGENT))).toBe(false)
    expect(h.calls.some((c) => c.model === 'broadcast')).toBe(true)
    expect(dataQueries().length).toBeGreaterThanOrEqual(5)
    expect(dataQueries().some((x) => x.values.includes(AGENT))).toBe(false)
  })
})
