import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Viral-reel guard (migration 204): the hourly budget never goes over the
 * cap, replies wait in priority order, anything past Meta's 7-day window
 * expires, and the drain sends best first and stops when the budget is gone.
 *
 * The database is an in-memory fake that applies each statement the way
 * Postgres would. The budget upsert is applied in one synchronous step,
 * which is what the single INSERT … ON CONFLICT … WHERE sent < cap gives in
 * the database: concurrent callers interleave between statements, never
 * inside one.
 */

const ACC = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface QRow { id: string; account_id: string; channel: string; comment_id: string; text: string; user_id: string; priority: number; status: string; attempts: number; last_error: string | null; claimed_at: Date | null; created_at: Date; sent_at: Date | null }
interface CRow { id: string; account_id: string; channel: string; intent: string | null; sentiment: string | null; text: string | null; commented_at: Date }

const h = vi.hoisted(() => ({
  cap: 700 as number,
  missing: false,
  usage: new Map<string, number>(),
  queue: [] as unknown[],
  comments: [] as unknown[],
  sends: [] as Array<{ accountId: string; socialCommentId: string; text: string; userId: string }>,
  sendResult: (() => ({ ok: true, contactId: null })) as (c: { socialCommentId: string }) => { ok: true; contactId: null } | { ok: false; error: string },
  seq: 0,
}))

const q = () => h.queue as QRow[]
const cs = () => h.comments as CRow[]

vi.mock('@/lib/meta/social-comments', () => ({
  automatedPrivateReply: async (input: { accountId: string; socialCommentId: string; text: string; userId: string }) => {
    h.sends.push(input)
    return h.sendResult(input)
  },
}))

vi.mock('@/lib/db', () => {
  const missingErr = () => Object.assign(new Error('relation "private_reply_usage" does not exist'), { code: '42P01' })
  const claim = (r: QRow, now: Date) => { r.claimed_at = now; r.attempts++; return [{ ...r }] }
  const free = (r: QRow, stale: Date) => r.status === 'queued' && (!r.claimed_at || r.claimed_at < stale)
  return {
    prisma: {
      $queryRaw: async (strings: TemplateStringsArray, ...v: unknown[]) => {
        const sql = strings.join('?')
        await Promise.resolve() // let concurrent callers interleave between statements
        if (sql.includes('FROM comment_settings')) return [{ hourly_cap: h.cap, spike_public_reply: null }]
        if (sql.includes('FROM private_reply_usage')) {
          const [acc, hour] = v as [string, Date]
          const out: Array<{ channel: string; sent: number }> = []
          for (const [k, n] of h.usage) { const [a, ch, hr] = k.split('|'); if (a === acc && hr === hour.toISOString()) out.push({ channel: ch, sent: n }) }
          return out
        }
        if (sql.includes('COUNT(*)::int AS n FROM private_reply_queue')) {
          const counts = new Map<string, number>()
          for (const r of q()) if (r.account_id === v[0] && r.status === 'queued') counts.set(r.channel, (counts.get(r.channel) ?? 0) + 1)
          return [...counts].map(([channel, n]) => ({ channel, n }))
        }
        if (sql.includes('FROM social_comments') && sql.includes('WHERE id =')) {
          return cs().filter((c) => c.id === v[0] && c.account_id === v[1])
        }
        if (sql.includes('INSERT INTO private_reply_queue')) {
          const [acc, ch, cid, text, user, priority] = v as [string, string, string, string, string, number]
          if (q().some((r) => r.comment_id === cid && r.status === 'queued')) return []
          const id = uuid(++h.seq)
          q().push({ id, account_id: acc, channel: ch, comment_id: cid, text, user_id: user, priority, status: 'queued', attempts: 0, last_error: null, claimed_at: null, created_at: new Date(Date.now() + h.seq), sent_at: null })
          return [{ id }]
        }
        if (sql.includes('SELECT DISTINCT account_id')) {
          const seen = new Map<string, { account_id: string; channel: string }>()
          for (const r of q()) if (r.status === 'queued') seen.set(`${r.account_id}|${r.channel}`, { account_id: r.account_id, channel: r.channel })
          return [...seen.values()]
        }
        if (sql.includes('UPDATE private_reply_queue SET claimed_at') && sql.includes('ORDER BY priority DESC')) {
          const [now, acc, ch, stale] = v as [Date, string, string, Date]
          const best = q().filter((r) => r.account_id === acc && r.channel === ch && free(r, stale))
            .sort((a, b) => b.priority - a.priority || a.created_at.getTime() - b.created_at.getTime())[0]
          return best ? claim(best, now) : []
        }
        if (sql.includes('UPDATE private_reply_queue SET claimed_at')) {
          const [now, id, acc, stale] = v as [Date, string, string, Date]
          const r = q().find((x) => x.id === id && x.account_id === acc && free(x, stale))
          return r ? claim(r, now) : []
        }
        throw new Error(`unexpected query: ${sql}`)
      },
      $executeRaw: async (strings: TemplateStringsArray, ...v: unknown[]) => {
        const sql = strings.join('?')
        await Promise.resolve()
        const byId = (id: unknown, acc: unknown) => q().find((r) => r.id === id && r.account_id === acc)
        // The atomic budget: insert-or-increment below the cap; row count 1 = yes, 0 = at the cap.
        if (sql.includes('INSERT INTO private_reply_usage')) {
          if (h.missing) throw missingErr()
          const [acc, ch, hour, cap] = v as [string, string, Date, number]
          const key = `${acc}|${ch}|${hour.toISOString()}`
          const cur = h.usage.get(key)
          if (cur === undefined) { h.usage.set(key, 1); return 1 }
          if (cur < cap) { h.usage.set(key, cur + 1); return 1 }
          return 0
        }
        if (sql.includes('UPDATE private_reply_usage SET sent = sent - 1')) {
          const [acc, ch, hour] = v as [string, string, Date]
          const key = `${acc}|${ch}|${hour.toISOString()}`
          const cur = h.usage.get(key) ?? 0
          if (cur > 0) { h.usage.set(key, cur - 1); return 1 }
          return 0
        }
        if (sql.includes("SET status = 'expired'")) {
          const [msg, cutoff] = v as [string, Date]
          let n = 0
          for (const r of q()) {
            if (r.status !== 'queued') continue
            const c = cs().find((x) => x.id === r.comment_id && x.account_id === r.account_id)
            if (r.created_at < cutoff || (c && c.commented_at < cutoff)) { r.status = 'expired'; r.last_error = msg; n++ }
          }
          return n
        }
        if (sql.includes("SET status = 'sent'")) { const r = byId(v[1], v[2]); if (r) { r.status = 'sent'; r.sent_at = v[0] as Date; r.claimed_at = null } return r ? 1 : 0 }
        if (sql.includes("SET status = 'failed'")) { const r = byId(v[1], v[2]); if (r) { r.status = 'failed'; r.last_error = v[0] as string; r.claimed_at = null } return r ? 1 : 0 }
        if (sql.includes("SET status = 'cancelled'")) { const r = byId(v[0], v[1]); if (r && r.status === 'queued') { r.status = 'cancelled'; return 1 } return 0 }
        if (sql.includes('attempts = GREATEST')) { const r = byId(v[0], v[1]); if (r) { r.claimed_at = null; r.attempts = Math.max(0, r.attempts - 1) } return r ? 1 : 0 }
        if (sql.includes('SET claimed_at = NULL, last_error')) { const r = byId(v[1], v[2]); if (r) { r.claimed_at = null; r.last_error = v[0] as string } return r ? 1 : 0 }
        throw new Error(`unexpected statement: ${sql}`)
      },
    },
  }
})

import {
  cancelQueued, drainPrivateReplyQueue, enqueuePrivateReply, privateReplyBudget, PRIORITY, replyPriority,
  sendQueuedNow, spikeState, takePrivateReplyBudget,
} from './private-reply-queue'

function comment(n: number, over: Partial<CRow> = {}): CRow {
  const c: CRow = { id: uuid(1000 + n), account_id: ACC, channel: 'instagram', intent: null, sentiment: null, text: 'nice', commented_at: new Date(), ...over }
  cs().push(c)
  return c
}

beforeEach(() => {
  h.cap = 700; h.missing = false; h.usage = new Map(); h.queue = []; h.comments = []; h.sends = []; h.seq = 0
  h.sendResult = () => ({ ok: true, contactId: null })
})

describe('hourly budget', () => {
  it('1 000 simultaneous callers against a cap of 700 get exactly 700 "yes"', async () => {
    const now = new Date('2026-11-29T08:20:00Z')
    const results = await Promise.all(Array.from({ length: 1000 }, () => takePrivateReplyBudget(ACC, 'instagram', now)))
    expect(results.filter(Boolean)).toHaveLength(700)
    expect(h.usage.get(`${ACC}|instagram|2026-11-29T08:00:00.000Z`)).toBe(700)
  })

  it('channels and workspaces have their own budget; a new hour starts again', async () => {
    h.cap = 50
    const now = new Date('2026-11-29T08:59:00Z')
    for (let i = 0; i < 50; i++) await takePrivateReplyBudget(ACC, 'instagram', now)
    expect(await takePrivateReplyBudget(ACC, 'instagram', now)).toBe(false)
    expect(await takePrivateReplyBudget(ACC, 'facebook', now)).toBe(true)
    expect(await takePrivateReplyBudget(OTHER, 'instagram', now)).toBe(true)
    expect(await takePrivateReplyBudget(ACC, 'instagram', new Date('2026-11-29T09:00:00Z'))).toBe(true)
  })

  it('without migration 204 it answers yes (the old behaviour)', async () => {
    h.missing = true
    expect(await takePrivateReplyBudget(ACC, 'instagram')).toBe(true)
  })

  it('reports used / cap / reset time and the spike', async () => {
    h.cap = 100
    const now = new Date('2026-11-29T08:20:00Z')
    for (let i = 0; i < 80; i++) await takePrivateReplyBudget(ACC, 'facebook', now)
    const b = await privateReplyBudget(ACC, now)
    expect(b.find((x) => x.channel === 'facebook')).toMatchObject({ used: 80, cap: 100, resets_at: '2026-11-29T09:00:00.000Z' })
    const s = await spikeState(ACC, now)
    expect(s.spike).toBe(true)
    expect(s.channels.find((c) => c.channel === 'instagram')?.spike).toBe(false)
  })
})

describe('priority', () => {
  it('question / price / registration first, other text next, emoji-only last', () => {
    expect(replyPriority({ intent: 'price', text: '🔥' })).toBe(PRIORITY.high)
    expect(replyPriority({ intent: 'registration', text: 'ok' })).toBe(PRIORITY.high)
    expect(replyPriority({ intent: null, text: 'How much is the course?' })).toBe(PRIORITY.high)
    expect(replyPriority({ intent: null, text: 'fees ethra' })).toBe(PRIORITY.high)
    expect(replyPriority({ intent: null, text: 'ഫീസ് എത്ര' })).toBe(PRIORITY.high)
    expect(replyPriority({ intent: 'praise', text: 'Super video' })).toBe(PRIORITY.mid)
    expect(replyPriority({ intent: null, text: 'അടിപൊളി' })).toBe(PRIORITY.mid)
    expect(replyPriority({ intent: null, text: '🔥🔥😍' })).toBe(PRIORITY.low)
    expect(replyPriority({ intent: null, text: '' })).toBe(PRIORITY.low)
    expect(replyPriority({ intent: 'spam', text: 'earn money now' })).toBe(PRIORITY.low)
  })

  it('enqueue reads the comment with the workspace id, and queues one reply per comment', async () => {
    const c = comment(1, { intent: 'question' })
    const r = await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: c.id, text: 'Details sent', userId: USER })
    expect(r).toMatchObject({ ok: true, queued: true, priority: PRIORITY.high })
    const again = await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: c.id, text: 'Details sent', userId: USER })
    expect(again).toMatchObject({ ok: true, queued: false })
    expect(q()).toHaveLength(1)
    // Another workspace cannot queue a reply to this workspace's comment.
    expect(await enqueuePrivateReply({ accountId: OTHER, channel: 'instagram', commentId: c.id, text: 'x', userId: USER })).toEqual({ ok: false, error: 'comment not found' })
  })
})

describe('drain', () => {
  async function queueOf(specs: Array<{ text: string; intent?: string }>) {
    const ids: string[] = []
    for (const [i, s] of specs.entries()) {
      const c = comment(i, { text: s.text, intent: s.intent ?? null })
      await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: c.id, text: `reply ${i}`, userId: USER })
      ids.push(c.id)
    }
    return ids
  }

  it('sends best first and stops when the budget is gone', async () => {
    h.cap = 50
    const now = new Date()
    // 48 already used this hour: room for 2.
    for (let i = 0; i < 48; i++) await takePrivateReplyBudget(ACC, 'instagram', now)
    const ids = await queueOf([{ text: '😍' }, { text: 'nice video' }, { text: 'price?' }, { text: 'fee details please', intent: 'price' }, { text: '👍' }])
    const r = await drainPrivateReplyQueue(now)
    expect(r).toMatchObject({ sent: 2, waiting_for_budget: 1, expired: 0 })
    expect(h.sends.map((s) => s.socialCommentId)).toEqual([ids[2], ids[3]])
    expect(h.sends.every((s) => s.accountId === ACC && s.userId === USER)).toBe(true)
    expect(q().filter((x) => x.status === 'queued')).toHaveLength(3)
    // The unsent item is not left claimed or counted as tried.
    expect(q().filter((x) => x.status === 'queued').every((x) => x.claimed_at === null && x.attempts === 0)).toBe(true)

    // Next hour: the rest, text before emoji.
    h.sends = []
    await drainPrivateReplyQueue(new Date(now.getTime() + 3_600_000))
    expect(h.sends.map((s) => s.socialCommentId)).toEqual([ids[1], ids[0], ids[4]])
  })

  it('a refusal decided before Meta fails the item and gives the budget unit back', async () => {
    h.cap = 50
    const now = new Date()
    await queueOf([{ text: 'price?' }])
    h.sendResult = () => ({ ok: false, error: 'this person already got an automatic reply today' })
    const r = await drainPrivateReplyQueue(now)
    expect(r.failed).toBe(1)
    expect(q()[0]).toMatchObject({ status: 'failed', last_error: 'This person already got an automatic message today.' })
    expect((await privateReplyBudget(ACC, now)).find((b) => b.channel === 'instagram')?.used).toBe(0)
  })

  it('a Meta error is retried next run, then failed after 3 tries', async () => {
    await queueOf([{ text: 'price?' }])
    h.sendResult = () => ({ ok: false, error: 'Meta is busy right now.' })
    const base = Date.now()
    await drainPrivateReplyQueue(new Date(base))
    expect(q()[0].status).toBe('queued')
    await drainPrivateReplyQueue(new Date(base + 60_000))
    await drainPrivateReplyQueue(new Date(base + 120_000))
    expect(q()[0]).toMatchObject({ status: 'failed', attempts: 3, last_error: 'Meta is busy right now.' })
    expect(h.sends).toHaveLength(3)
  })

  it('expires replies past the 7-day window instead of sending them', async () => {
    const now = new Date()
    const [, fresh] = await queueOf([{ text: 'price?' }, { text: 'hello' }])
    // The first comment was written 8 days ago (queued just now).
    cs()[0].commented_at = new Date(now.getTime() - 8 * 86_400_000)
    // A queue row itself 8 days old.
    const old = comment(50, { text: 'join?' })
    await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: old.id, text: 'r', userId: USER })
    q()[2].created_at = new Date(now.getTime() - 8 * 86_400_000)
    const r = await drainPrivateReplyQueue(now)
    expect(r.expired).toBe(2)
    expect(h.sends.map((s) => s.socialCommentId)).toEqual([fresh])
    expect(q().filter((x) => x.status === 'expired').every((x) => /7 days/.test(x.last_error ?? ''))).toBe(true)
  })

  it('a 6-day-old comment is still sent', async () => {
    const now = new Date()
    await queueOf([{ text: 'price?' }])
    cs()[0].commented_at = new Date(now.getTime() - 6 * 86_400_000)
    expect((await drainPrivateReplyQueue(now)).sent).toBe(1)
  })

  it('never throws, even when the database does', async () => {
    const { prisma } = await import('@/lib/db')
    const spy = vi.spyOn(prisma, '$executeRaw').mockRejectedValueOnce(new Error('connection lost'))
    await expect(drainPrivateReplyQueue(new Date())).resolves.toMatchObject({ sent: 0 })
    spy.mockRestore()
  })
})

describe('send now and cancel', () => {
  it('send now uses the budget; with none left it says so and the item stays queued', async () => {
    h.cap = 50
    const now = new Date()
    const c = comment(1, { text: 'price?' })
    const e = await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: c.id, text: 'r', userId: USER })
    const id = e.ok ? e.id! : ''
    for (let i = 0; i < 50; i++) await takePrivateReplyBudget(ACC, 'instagram', now)
    const r = await sendQueuedNow(ACC, id, now)
    expect(r).toMatchObject({ ok: false, reason: 'no_budget' })
    expect(r.ok ? '' : r.error).toMatch(/limit is used up/)
    expect(q()[0]).toMatchObject({ status: 'queued', claimed_at: null })
    expect(h.sends).toHaveLength(0)
  })

  it('another workspace can neither send nor cancel this workspace\'s item', async () => {
    const c = comment(1, { text: 'price?' })
    const e = await enqueuePrivateReply({ accountId: ACC, channel: 'instagram', commentId: c.id, text: 'r', userId: USER })
    const id = e.ok ? e.id! : ''
    expect(await sendQueuedNow(OTHER, id)).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await cancelQueued(OTHER, id)).toBe(false)
    expect(await cancelQueued(ACC, id)).toBe(true)
    expect(q()[0].status).toBe('cancelled')
    expect(await cancelQueued(ACC, id)).toBe(false)
  })
})
