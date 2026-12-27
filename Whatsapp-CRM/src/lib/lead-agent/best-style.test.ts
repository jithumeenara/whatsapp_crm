import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  count: 12,
  rows: [] as Array<{ lead_id: string; text: string | null; contact_name: string | null }>,
  fail: false,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: (q: { strings?: string[]; sql?: string; values: unknown[] }) => {
      const sql = (q.strings ?? [q.sql ?? '']).join('?')
      h.queries.push({ sql, values: q.values })
      if (h.fail) return Promise.reject(new Error('db down'))
      return Promise.resolve(sql.includes('count(DISTINCT') ? [{ n: h.count }] : h.rows)
    },
  },
}))

import { clearBestStyleCache, loadBestStyle, measureStyle, styleBlock, type StyleRow } from './best-style'
import { assessSystemPrompt } from './assess'

const NOW = new Date('2026-12-27T10:00:00Z')
const row = (i: number, text: string, contact_name: string | null = null): StyleRow => ({ lead_id: `l${i}`, text, contact_name })
// Twelve winning replies: short, a question at the end, the customer's name, no emoji.
const WINNING = Array.from({ length: 12 }, (_, i) => row(i, `Hi Rahul, the report is ready and doctor Meera can see you, shall I book it for you?`, 'Rahul Nair'))

beforeEach(() => { h.queries = []; h.count = 12; h.rows = []; h.fail = false; clearBestStyleCache() })

describe('measureStyle: numbers, never words', () => {
  it('length, sentences, question at the end, the name, emojis', () => {
    const s = measureStyle(WINNING, 12)!
    expect(s).toEqual({ won: 12, words: 18, sentences: 1, endsWithQuestion: true, usesName: true, emoji: 'none' })
  })
  it('too few messages: nothing to measure', () => {
    expect(measureStyle(WINNING.slice(0, 9), 12)).toBeNull()
  })
  it('emoji share and two sentences', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i, i < 3 ? 'Thank you for asking 😊. We are happy to help you.' : 'Thank you for asking. We are happy to help you.'))
    expect(measureStyle(rows, 10)).toMatchObject({ sentences: 2, emoji: 'some', endsWithQuestion: false, usesName: false })
  })
})

describe('the prompt never carries another customer\'s words', () => {
  it('only the measured shape, inside the draft rules, before the locked rules', () => {
    const block = styleBlock(measureStyle(WINNING, 12))
    for (const w of ['Rahul', 'Meera', 'report', 'doctor', 'book']) expect(block).not.toContain(w)
    expect(block).toBe('How this team writes in chats that ended in a sale (measured from 12 won chats): about 18 words in one sentence; end with one simple question; use the customer\'s first name; no emojis. Follow that shape, in the customer\'s own language, within every rule here.')
    const p = assessSystemPrompt({ wantDraft: true, accuracyBlock: 'LOCKED RULES', firstName: null, styleBlock: block })
    expect(p.indexOf('measured from 12 won chats')).toBeLessThan(p.indexOf('LOCKED RULES'))
    expect(assessSystemPrompt({ wantDraft: false, accuracyBlock: 'LOCKED RULES', firstName: null, styleBlock: block })).not.toContain('won chats')
    expect(styleBlock(null)).toBe('')
  })
})

describe('loadBestStyle', () => {
  const args = { accountId: 'acc', channel: 'whatsapp', source: 'instagram', now: NOW }
  it('won leads of this account, staff-written text inside that lead\'s own life, same channel and source first', async () => {
    h.rows = WINNING
    expect(await loadBestStyle(args)).toMatchObject({ won: 12, endsWithQuestion: true })
    for (const q of h.queries) {
      expect(q.sql).toContain('l.account_id = ?::uuid')
      expect(q.sql).toContain("l.status = 'closed'")
      expect(q.sql).toContain('l.converted_at >= ?::timestamptz')
      expect(q.sql).toContain('m.created_at >= l.created_at AND m.created_at <= l.converted_at')
      expect(q.sql).toContain('c.account_id = l.account_id')
      // The shared staff rule: a person, not the AI, a chatbot, an API key, a broadcast or a failed send.
      expect(q.sql).toContain('m.sender_id IS NOT NULL AND m.bot_source IS NULL')
      expect(q.sql).toContain('m.broadcast_id IS NULL')
      expect(q.values).toContain('acc')
    }
    const pick = h.queries.find((q) => q.sql.includes('row_number()'))!
    expect(pick.sql).toMatch(/PARTITION BY l\.id/)
    expect(pick.sql).toMatch(/ORDER BY x\.same_channel DESC, x\.same_source DESC, x\.created_at DESC/)
    expect(pick.values).toEqual(expect.arrayContaining(['whatsapp', 'instagram']))
  })
  it('under ten won leads: nothing is learned', async () => {
    h.count = 9
    h.rows = WINNING
    expect(await loadBestStyle(args)).toBeNull()
  })
  it('read once per account, channel and source within the hour', async () => {
    h.rows = WINNING
    await loadBestStyle(args)
    await loadBestStyle({ ...args, now: new Date(NOW.getTime() + 30 * 60_000) })
    expect(h.queries).toHaveLength(2)
    await loadBestStyle({ ...args, channel: 'instagram' })
    expect(h.queries).toHaveLength(4)
  })
  it('the database fails: null, never throws', async () => {
    h.fail = true
    expect(await loadBestStyle(args)).toBeNull()
  })
})

describe('review fixes', () => {
  it('a team that does not use names: no name hint at all (the draft rule decides)', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i, 'Happy to help with the course, shall I share the details?'))
    expect(styleBlock(measureStyle(rows, 10))).not.toMatch(/name/)
  })
  it('a failed read is retried after a few minutes, not on every lead', async () => {
    const args = { accountId: 'acc', channel: 'whatsapp', source: null, now: NOW }
    h.fail = true
    await loadBestStyle(args)
    await loadBestStyle({ ...args, now: new Date(NOW.getTime() + 60_000) })
    expect(h.queries).toHaveLength(2)
    h.fail = false
    h.rows = WINNING
    expect(await loadBestStyle({ ...args, now: new Date(NOW.getTime() + 6 * 60_000) })).toMatchObject({ won: 12 })
  })
})
