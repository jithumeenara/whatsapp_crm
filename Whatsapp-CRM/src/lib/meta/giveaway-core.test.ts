import { createHash, createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  cleanGiveawayInput,
  cleanRules,
  evaluateEntries,
  keywordHit,
  taggedHandles,
  type CommentInput,
  type EvalContext,
} from './giveaway-core'
import { entriesHashOf, entryIdFor, seedHashOf, verifyDraw } from './giveaway-draw'

const start = new Date('2026-11-01T00:00:00Z')
const end = new Date('2026-11-08T00:00:00Z')

let n = 0
const c = (from: string | null, text: string, over: Partial<CommentInput> = {}): CommentInput => ({
  comment_id: `c${++n}`,
  from_id: from,
  from_name: null,
  from_username: from ? `user_${from}` : null,
  text,
  commented_at: new Date('2026-11-02T10:00:00Z'),
  is_hidden: false,
  deleted_at: null,
  ...over,
})

const ctx = (rules: Partial<EvalContext['rules']> = {}, over: Partial<EvalContext> = {}): EvalContext => ({
  startsAt: start,
  cutoff: end,
  rules: { keywords: [], min_tags: 0, exclude_handles: [], require_follower: false, ...rules },
  businessIds: ['900'],
  businessHandles: ['our_shop'],
  followers: null,
  ...over,
})

const byFrom = (rows: ReturnType<typeof evaluateEntries>) => Object.fromEntries(rows.map((r) => [r.from_id, r]))

describe('giveaway eligibility', () => {
  it('keywords: contains, case and spacing ignored, Malayalam matched as written', () => {
    expect(keywordHit('I am  IN!', ['in'])).toBe(true)
    expect(keywordHit('ഞാൻ   ചേർന്നു 🎉', ['ചേർന്നു'])).toBe(true)
    expect(keywordHit('ഞാൻ ചേർന്നു', ['ഞാൻ ചേർന്നു'])).toBe(true)
    expect(keywordHit('ഞാൻ വന്നു', ['ചേർന്നു'])).toBe(false)
    // NFC: the same letter typed decomposed still matches.
    expect(keywordHit('Café lover', ['café'])).toBe(true)
    expect(keywordHit('anything', [])).toBe(true)
  })

  it('tag counting: distinct @handles, not e-mails, not the business or the commenter', () => {
    expect(taggedHandles('@anu @Anu @rahul.k. hi', [])).toEqual(['anu', 'rahul.k'])
    expect(taggedHandles('mail me at x@y.com', [])).toEqual([])
    expect(taggedHandles('@our_shop @me_myself @friend', ['our_shop', 'me_myself'])).toEqual(['friend'])
    expect(taggedHandles('(@a)\n@b', [])).toEqual(['a', 'b'])
  })

  it('applies every rule and gives the reason', () => {
    const rows = byFrom(evaluateEntries([
      c('1', 'done @a @b'),
      c('2', 'done @a'),
      c('3', 'hello @a @b'),
      c('4', 'done @a @b', { is_hidden: true }),
      c('5', 'done @a @b', { deleted_at: new Date() }),
      c('6', 'done @a @b', { commented_at: new Date('2026-11-09T00:00:00Z') }),
      c('900', 'done @a @b'),
      c('7', 'done @a @b', { from_username: 'Staff.Anu' }),
      c('8', 'done @our_shop @user_8'),
      c(null, 'done @a @b'),
    ], ctx({ keywords: ['done'], min_tags: 2, exclude_handles: ['staff.anu'] })))
    expect(rows['1']).toMatchObject({ eligible: true, reason: null })
    expect(rows['2']).toMatchObject({ eligible: false, reason: 'not_enough_tags' })
    expect(rows['3']).toMatchObject({ eligible: false, reason: 'no_keyword' })
    expect(rows['4']).toMatchObject({ eligible: false, reason: 'hidden' })
    expect(rows['5']).toMatchObject({ eligible: false, reason: 'deleted' })
    expect(rows['6']).toMatchObject({ eligible: false, reason: 'outside_window' })
    expect(rows['900']).toMatchObject({ eligible: false, reason: 'business' })
    expect(rows['7']).toMatchObject({ eligible: false, reason: 'staff' })
    // Tagging the business and yourself is no tag.
    expect(rows['8']).toMatchObject({ eligible: false, reason: 'not_enough_tags' })
    expect(Object.keys(rows)).toHaveLength(9) // no from_id → no entry
  })

  it('the business is recognised by its handle too', () => {
    const rows = evaluateEntries([c('55', 'done', { from_username: 'Our_Shop' })], ctx())
    expect(rows[0].reason).toBe('business')
  })

  it('one entry per person: the first qualifying comment counts, extra comments add nothing', () => {
    const rows = evaluateEntries([
      c('1', 'nope', { commented_at: new Date('2026-11-02T09:00:00Z') }),
      c('1', 'done', { commented_at: new Date('2026-11-02T11:00:00Z'), comment_id: 'qual' }),
      c('1', 'done again', { commented_at: new Date('2026-11-02T12:00:00Z') }),
      c('2', 'done'),
    ], ctx({ keywords: ['done'] }))
    expect(rows).toHaveLength(2)
    const one = rows.find((r) => r.from_id === '1')!
    expect(one).toMatchObject({ eligible: true, first_comment_id: 'qual' })
  })

  it('the most useful reason wins when no comment qualifies', () => {
    const rows = evaluateEntries([
      c('1', 'hi', { commented_at: new Date('2026-12-01T00:00:00Z') }),
      c('1', 'done @a'),
    ], ctx({ keywords: ['done'], min_tags: 2 }))
    expect(rows[0].reason).toBe('not_enough_tags')
  })

  it('a comment after the close cut-off does not count', () => {
    const rows = evaluateEntries([c('1', 'done', { commented_at: new Date('2026-11-05T00:00:00Z') })],
      ctx({}, { cutoff: new Date('2026-11-04T00:00:00Z') }))
    expect(rows[0].reason).toBe('outside_window')
  })

  it('follower rule: needs the follow gate; only verified followers qualify', () => {
    const comments = [c('1', 'done'), c('2', 'done')]
    const none = evaluateEntries(comments, ctx({ require_follower: true }, { followers: null }))
    expect(none.every((r) => !r.eligible && r.reason === 'follower_check_unavailable')).toBe(true)
    const some = byFrom(evaluateEntries(comments, ctx({ require_follower: true }, { followers: new Set(['2']) })))
    expect(some['1'].reason).toBe('not_follower')
    expect(some['2'].eligible).toBe(true)
  })

  it('rules are validated on the server', () => {
    expect(cleanRules({ min_tags: 11 }).ok).toBe(false)
    expect(cleanRules({ min_tags: 1.5 }).ok).toBe(false)
    expect(cleanRules({ keywords: 'done' }).ok).toBe(false)
    expect(cleanRules({ exclude_handles: ['bad handle!'] }).ok).toBe(false)
    expect(cleanRules({ require_follower: 'yes' }).ok).toBe(false)
    const ok = cleanRules({ keywords: [' Done ', 'done', 'ചേർന്നു', ''], exclude_handles: ['@Anu.Staff', '12345'], min_tags: 2, extra: 1 })
    expect(ok).toEqual({ ok: true, rules: { keywords: ['Done', 'ചേർന്നു'], min_tags: 2, exclude_handles: ['anu.staff', '12345'], require_follower: false } })
  })

  it('input is copied field by field; times need a zone', () => {
    const base = { channel: 'instagram', post_id: '178_1', title: ' Diwali ', starts_at: '2026-11-01T10:00:00+05:30', ends_at: '2026-11-08T10:00:00.000Z', winners_count: 3, rules: {} }
    const r = cleanGiveawayInput({ ...base, status: 'drawn', account_id: 'other', seed: 'x' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(Object.keys(r.value).sort()).toEqual(['channel', 'ends_at', 'post_id', 'rules', 'starts_at', 'title', 'winners_count'])
    expect(cleanGiveawayInput({ ...base, starts_at: '2026-11-01T10:00' }).ok).toBe(false)
    expect(cleanGiveawayInput({ ...base, ends_at: '2026-10-01T10:00:00Z' }).ok).toBe(false)
    expect(cleanGiveawayInput({ ...base, winners_count: 0 }).ok).toBe(false)
    expect(cleanGiveawayInput({ ...base, channel: 'tiktok' }).ok).toBe(false)
    expect(cleanGiveawayInput({ ...base, title: 'x'.repeat(121) }).ok).toBe(false)
  })
})

describe('giveaway draw', () => {
  const seed = 'a'.repeat(64)
  const ids = Array.from({ length: 25 }, (_, i) => entryIdFor('g-1', String(1000 + i)))

  it('the seed hash is sha256 of the seed text', () => {
    expect(seedHashOf(seed)).toBe(createHash('sha256').update(seed).digest('hex'))
    expect(verifyDraw(seed, ids, 3).seedHash).toBe(seedHashOf(seed))
  })

  it('entry ids are hashes, never the raw Meta id', () => {
    const id = entryIdFor('g-1', '17841400000000001')
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).not.toContain('17841400000000001')
    expect(id).toBe(createHash('sha256').update('g-1:17841400000000001').digest('hex'))
  })

  it('is deterministic and independent of input order and duplicates', () => {
    const a = verifyDraw(seed, ids, 5)
    const b = verifyDraw(seed, [...ids].reverse().concat(ids.slice(0, 3)), 5)
    expect(b).toEqual(a)
    expect(a.winners).toHaveLength(5)
    expect(new Set(a.winners).size).toBe(5)
    expect(a.entriesHash).toBe(entriesHashOf(ids))
  })

  it('anyone can re-run it by hand with the published steps', () => {
    const sorted = [...ids].sort()
    const entriesHash = createHash('sha256').update(sorted.join('\n')).digest('hex')
    const scored = sorted.map((id, i) => ({ id, s: createHmac('sha256', seed).update(`${entriesHash}:${i}`).digest('hex') }))
    scored.sort((x, y) => (x.s < y.s ? -1 : 1))
    expect(verifyDraw(seed, ids, 4).winners).toEqual(scored.slice(0, 4).map((x) => x.id))
  })

  it('a different seed gives a different draw; more winners than entries gives everyone', () => {
    expect(verifyDraw('b'.repeat(64), ids, 5).winners).not.toEqual(verifyDraw(seed, ids, 5).winners)
    expect(verifyDraw(seed, ids.slice(0, 2), 10).winners).toHaveLength(2)
    expect(verifyDraw(seed, [], 3).winners).toEqual([])
  })
})
