import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

// Giveaway routes and the public proof: roles (viewer reads, admin+
// writes), every query scoped to the caller's account, a close and a draw
// that happen once however often they are clicked, a draw anyone can
// re-run, and a public page that never shows a raw Meta id or contact data.

const ACC = 'acc-1'
const GID = '44444444-4444-4444-4444-444444444444'
const TOKEN = 'T'.repeat(32)
const RAW_IDS = ['17841400000000001', '17841400000000002', '17841400000000003']

interface Row { id: string; account_id: string; status: 'draft' | 'closed' | 'drawn'; seed: string | null; seed_hash: string | null; entries_hash: string | null; entries_count: number | null; winners_count: number }

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  account: 'acc-1',
  sql: [] as Array<{ text: string; values: unknown[] }>,
  row: null as null | Record<string, unknown>,
  entries: [] as Array<{ entry_id: string; from_id: string; display: string; eligible: boolean }>,
  winners: [] as Array<{ rank: number; from_id: string; entry_id: string; display: string }>,
}))

vi.mock('@/lib/auth/account', () => {
  const order = ['viewer', 'agent', 'supervisor', 'admin', 'owner']
  const check = (min: string) => {
    if (order.indexOf(h.role) < order.indexOf(min)) throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: h.account, userId: '11111111-1111-1111-1111-111111111111', role: h.role }
  }
  return {
    requirePageAccess: async (_p: string, min: string) => check(min),
    requireRole: async (min: string) => check(min),
    toErrorResponse: (e: { status?: number }) => new Response('{}', { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))

function fullRow() {
  const r = h.row as unknown as Row
  return {
    ...r, channel: 'instagram', post_id: '178_1', post_permalink: 'https://www.instagram.com/p/abc/', post_caption: 'Win!',
    title: 'Diwali giveaway', rules: { keywords: ['done'], min_tags: 1 }, starts_at: new Date('2026-11-01T00:00:00Z'),
    ends_at: new Date('2026-11-08T00:00:00Z'), public_token: TOKEN, closed_at: null, drawn_at: null, created_at: new Date('2026-10-30T00:00:00Z'),
  }
}
const ownRow = (values: unknown[]) => h.row && values.includes(GID) && values.includes((h.row as unknown as Row).account_id)

vi.mock('@/lib/db', () => {
  const query = async (s: TemplateStringsArray, ...values: unknown[]) => {
    const text = s.join('?')
    h.sql.push({ text, values })
    const r = h.row as unknown as Row | null
    if (text.includes('to_regclass')) return [{ ok: false }]
    if (text.includes('FROM instagram_config')) return [{ a: '900', p: null, u: 'our_shop' }]
    if (text.includes('FROM facebook_config')) return []
    if (text.includes('FROM social_comments') && text.includes('ORDER BY commented_at')) {
      return [
        { comment_id: 'c1', from_id: RAW_IDS[0], from_name: 'Anu', from_username: 'anu', text: 'done @x', commented_at: new Date('2026-11-02T00:00:00Z'), is_hidden: false, deleted_at: null },
        { comment_id: 'c2', from_id: RAW_IDS[1], from_name: 'Ravi', from_username: 'ravi', text: 'done @y', commented_at: new Date('2026-11-02T01:00:00Z'), is_hidden: false, deleted_at: null },
        { comment_id: 'c3', from_id: RAW_IDS[2], from_name: 'Mini', from_username: 'mini', text: 'done', commented_at: new Date('2026-11-02T02:00:00Z'), is_hidden: false, deleted_at: null },
        { comment_id: 'c4', from_id: '900', from_name: 'Shop', from_username: 'our_shop', text: 'done @z', commented_at: new Date('2026-11-02T03:00:00Z'), is_hidden: false, deleted_at: null },
      ]
    }
    if (text.includes('HAVING count(*) > 0')) return [{ caption: 'Win!', permalink: 'https://www.instagram.com/p/abc/' }]
    if (text.includes('count(*)::int AS n FROM giveaways')) return [{ n: 0 }]
    if (text.includes('INSERT INTO giveaways')) {
      h.row = { id: GID, account_id: values[0], status: 'draft', seed: null, seed_hash: null, entries_hash: null, entries_count: null, winners_count: values[9] }
      return [fullRow()]
    }
    if (text.includes("UPDATE giveaways SET status = 'drawn'")) {
      if (!ownRow(values) || r!.status !== 'closed') return []
      r!.status = 'drawn'
      return [{ seed: r!.seed, seed_hash: r!.seed_hash, entries_hash: r!.entries_hash, winners_count: r!.winners_count }]
    }
    if (text.includes('FROM giveaways WHERE public_token =')) {
      if (!r || !values.includes(TOKEN) || r.status === 'draft') return []
      return [{ ...fullRow(), account_id: r.account_id }]
    }
    // A draft-only UPDATE / DELETE finds nothing once the giveaway is closed.
    if (/^\s*(UPDATE|DELETE)/.test(text) && text.includes("AND status = 'draft'")) {
      if (!ownRow(values) || r!.status !== 'draft') return []
      if (text.trim().startsWith('DELETE')) { const t = fullRow().title; h.row = null; return [{ title: t }] }
      return [fullRow()]
    }
    if (text.includes('FROM giveaways WHERE id =')) return ownRow(values) ? [fullRow()] : []
    if (text.includes('FROM giveaway_entries') && text.includes('AND eligible ORDER BY entry_id')) {
      return h.entries.filter((e) => e.eligible).sort((a, b) => (a.entry_id < b.entry_id ? -1 : 1))
    }
    if (text.includes('FROM giveaway_winners')) return h.winners.map((w) => ({ rank: w.rank, display: w.display, entry_id: w.entry_id }))
    if (text.includes('FROM giveaway_audit')) return []
    return []
  }
  const exec = async (s: TemplateStringsArray, ...values: unknown[]) => {
    const text = s.join('?')
    h.sql.push({ text, values })
    const r = h.row as unknown as Row | null
    if (text.includes("UPDATE giveaways SET status = 'closed'")) {
      if (!ownRow(values) || r!.status !== 'draft') return 0
      r!.status = 'closed'
      r!.seed = values[0] as string
      r!.seed_hash = values[1] as string
      r!.entries_hash = values[2] as string
      r!.entries_count = values[3] as number
      return 1
    }
    if (text.includes('INSERT INTO giveaway_entries')) {
      const [, , from, eid, disp, , , elig] = values as [unknown, unknown, string[], string[], string[], unknown, unknown, boolean[]]
      from.forEach((f, i) => h.entries.push({ from_id: f, entry_id: eid[i], display: disp[i], eligible: elig[i] }))
      return from.length
    }
    if (text.includes('INSERT INTO giveaway_winners')) {
      const [, , ranks, from, eid, disp] = values as [unknown, unknown, number[], string[], string[], string[]]
      ranks.forEach((rank, i) => h.winners.push({ rank, from_id: from[i], entry_id: eid[i], display: disp[i] }))
      return ranks.length
    }
    return 1
  }
  const prisma = { $queryRaw: query, $executeRaw: exec, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) }
  return { prisma }
})

import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { GET as list, POST as create } from './route'
import { DELETE as del, GET as getOne, PATCH as patch } from './[id]/route'
import { POST as close } from './[id]/close/route'
import { POST as draw } from './[id]/draw/route'
import { publicEntryIds, publicProof, verifyDraw } from '@/lib/meta/giveaway'
import { ProofView } from '@/components/social/giveaway-proof-view'

const p = { params: Promise.resolve({ id: GID }) }
const post = (body?: unknown, method = 'POST') => new Request('http://x', { method, body: body === undefined ? undefined : JSON.stringify(body) })
const BODY = { channel: 'instagram', post_id: '178_1', title: 'Diwali giveaway', starts_at: '2026-11-01T00:00:00.000Z', ends_at: '2026-11-08T00:00:00.000Z', winners_count: 2, rules: { keywords: ['done'], min_tags: 1 } }

beforeEach(() => {
  h.role = 'admin'; h.account = ACC; h.sql = []; h.row = null; h.entries = []; h.winners = []
  __resetRateLimitForTests()
})

async function createClosed() {
  expect((await create(post(BODY))).status).toBe(200)
  expect((await close(post(), p)).status).toBe(200)
}

describe('giveaway routes', () => {
  it('viewer reads; only admin+ creates, edits, deletes, closes and draws', async () => {
    h.role = 'viewer'
    expect((await list()).status).toBe(200)
    expect((await create(post(BODY))).status).toBe(403)
    expect((await patch(post(BODY, 'PATCH'), p)).status).toBe(403)
    expect((await del(post(undefined, 'DELETE'), p)).status).toBe(403)
    expect((await close(post(), p)).status).toBe(403)
    expect((await draw(post(), p)).status).toBe(403)
    h.role = 'supervisor'
    expect((await close(post(), p)).status).toBe(403)
    expect((await draw(post(), p)).status).toBe(403)
  })

  it('create copies fields one by one: status, account and seed in the body are ignored', async () => {
    const res = await create(post({ ...BODY, status: 'drawn', account_id: 'acc-2', seed: 'x', public_token: 'mine' }))
    expect(res.status).toBe(200)
    const ins = h.sql.find((q) => q.text.includes('INSERT INTO giveaways'))!
    expect(ins.values[0]).toBe(ACC)
    expect(ins.values).not.toContain('acc-2')
    expect(ins.values).not.toContain('mine')
    expect(ins.text).not.toContain('status')
    expect((await res.json()).giveaway.status).toBe('draft')
    expect((await create(post({ ...BODY, winners_count: 500 }))).status).toBe(400)
  })

  it('every giveaway query is scoped to the caller’s account', async () => {
    await createClosed()
    h.account = 'acc-2'
    expect((await getOne(post(undefined, 'GET'), p)).status).toBe(404)
    expect((await draw(post(), p)).status).toBe(404)
    expect((await patch(post(BODY, 'PATCH'), p)).status).toBe(404)
    for (const q of h.sql.filter((x) => /\b(giveaways|giveaway_entries|giveaway_winners|giveaway_audit|social_comments)\b/.test(x.text) && !x.text.includes('public_token ='))) {
      expect(q.text, q.text).toMatch(/account_id/)
    }
  })

  it('close freezes the entries once; the business and people without a tag are out', async () => {
    await createClosed()
    const row = h.row as unknown as Row
    expect(row.status).toBe('closed')
    expect(row.seed).toMatch(/^[0-9a-f]{64}$/)
    expect(h.entries.filter((e) => e.eligible)).toHaveLength(2)
    expect((await close(post(), p)).status).toBe(409)
    // The seed is never shown before the draw.
    const one = await (await getOne(post(undefined, 'GET'), p)).json()
    expect(one.giveaway.seed).toBeNull()
    expect(one.giveaway.seed_hash).toBe(row.seed_hash)
  })

  it('no way to draw twice, and no draw before close', async () => {
    expect((await create(post(BODY))).status).toBe(200)
    expect((await draw(post(), p)).status).toBe(409)
    expect((await close(post(), p)).status).toBe(200)
    const [a, b] = await Promise.all([draw(post(), p), draw(post(), p)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect((await draw(post(), p)).status).toBe(409)
    expect(h.winners).toHaveLength(2)
    const upd = h.sql.filter((q) => q.text.includes("UPDATE giveaways SET status = 'drawn'"))
    expect(upd.every((q) => q.text.includes("AND status = 'closed'"))).toBe(true)
  })

  it('the draw can be re-run from the revealed seed and the public entry list', async () => {
    await createClosed()
    const res = await draw(post(), p)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.giveaway.seed).toMatch(/^[0-9a-f]{64}$/)
    const pub = (await publicEntryIds(TOKEN))!
    const again = verifyDraw(pub.seed!, pub.entry_ids, pub.winners_count)
    expect(again.seedHash).toBe(pub.seed_hash)
    expect(again.entriesHash).toBe(pub.entries_hash)
    expect(again.winners).toEqual(pub.winners)
  })

  it('a draft cannot be seen publicly; a closed one shows only "not drawn yet"', async () => {
    expect((await create(post(BODY))).status).toBe(200)
    expect(await publicProof(TOKEN)).toBeNull()
    expect(await publicProof('short')).toBeNull()
    expect(await publicEntryIds(TOKEN)).toBeNull()
    expect((await close(post(), p)).status).toBe(200)
    const proof = (await publicProof(TOKEN))!
    expect(proof.status).toBe('closed')
    expect(proof.seed).toBeNull()
    expect(renderToStaticMarkup(<ProofView proof={proof} token={TOKEN} />)).toContain('Not drawn yet')
  })

  it('the public proof never exposes raw Meta ids, the account or contact data (the giveaway id is public: it is part of every entry id)', async () => {
    await createClosed()
    expect((await draw(post(), p)).status).toBe(200)
    h.sql = []
    const proof = (await publicProof(TOKEN))!
    const html = renderToStaticMarkup(<ProofView proof={proof} token={TOKEN} />)
    const json = JSON.stringify(await publicEntryIds(TOKEN))
    for (const out of [html, json, JSON.stringify(proof)]) {
      for (const raw of [...RAW_IDS, ACC]) expect(out).not.toContain(raw)
      expect(out).not.toMatch(/contact_id|from_id|phone|email/i)
    }
    expect(html).toMatch(/@anu|@ravi/)
    // The public lookups never even read a Meta id or contact column.
    expect(h.sql.length).toBeGreaterThan(0)
    for (const q of h.sql) expect(q.text).not.toMatch(/from_id|contact_id|phone/)
  })

  it('a draft can be edited and deleted; a closed or drawn giveaway cannot', async () => {
    expect((await create(post(BODY))).status).toBe(200)
    expect((await patch(post(BODY, 'PATCH'), p)).status).toBe(200)
    expect((await del(post(undefined, 'DELETE'), p)).status).toBe(200)
    expect((await del(post(undefined, 'DELETE'), p)).status).toBe(404)
    await createClosed()
    expect((await patch(post(BODY, 'PATCH'), p)).status).toBe(409)
    expect((await del(post(undefined, 'DELETE'), p)).status).toBe(409)
  })
})
