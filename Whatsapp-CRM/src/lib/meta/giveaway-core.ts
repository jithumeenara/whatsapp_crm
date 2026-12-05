
/**
 * Fair giveaway engine — the pure part (no database), so the proof page,
 * the routes and the tests all run exactly the same code.
 *
 * Who qualifies (evaluateEntries):
 *   - a comment on the giveaway's post inside the window;
 *   - containing one of the keywords, if any are set (lower-cased, spaces
 *     collapsed, Unicode NFC — Malayalam is compared as written);
 *   - tagging at least N different other accounts (@handles in the text,
 *     never the business's own handle or the commenter's own);
 *   - hidden or deleted comments never count;
 *   - the business itself and the staff handles listed in the rules never
 *     qualify;
 *   - optionally, a verified follower (recorded by the follow gate);
 *   - one entry per person (Meta's from_id), whatever they posted.
 *
 * The draw (verifyDraw), re-runnable by anyone:
 *   entry ids    = sha256(giveaway id + ":" + from_id), hex — the public
 *                  proof never shows a raw Meta id;
 *   sorted       = unique entry ids, sorted (plain string order);
 *   entries_hash = sha256(sorted ids joined with "\n"), hex;
 *   seed         = 32 random bytes as 64 hex characters, made at close;
 *   seed_hash    = sha256(seed text), hex — published at close;
 *   score(i)     = HMAC-SHA256(key = seed text, message = entries_hash + ":" + i), hex,
 *                  for the entry at position i (0-based) of the sorted list;
 *   winners      = entries ordered by score (lowest first; ties by i), first N.
 */

export type GiveawayChannel = 'instagram' | 'facebook'
export type GiveawayStatus = 'draft' | 'closed' | 'drawn'

export interface GiveawayRules {
  /** Any one of these words must appear. Empty = no keyword needed. */
  keywords: string[]
  /** At least this many different accounts tagged with @. 0 = none needed. */
  min_tags: number
  /** Staff (or anyone else) who may not win: @handles or Meta ids. */
  exclude_handles: string[]
  /** Only people the follow gate has verified as followers. */
  require_follower: boolean
}

export const MAX_KEYWORDS = 10
export const MAX_KEYWORD_LEN = 60
export const MAX_TAGS = 10
export const MAX_EXCLUDED = 50
export const MAX_WINNERS = 100
export const MAX_TITLE = 120

export const DEFAULT_RULES: GiveawayRules = { keywords: [], min_tags: 0, exclude_handles: [], require_follower: false }

const HANDLE = /^[A-Za-z0-9._]{1,40}$/
const META_ID = /^\d{1,32}$/

/** Lower-case, collapse spaces, NFC — Malayalam is left as it is written. */
export const normText = (s: string) => s.normalize('NFC')
  .replace(/ര്\u200d/g, 'ർ').replace(/ല്\u200d/g, 'ൽ').replace(/ണ്\u200d/g, 'ൺ').replace(/ന്\u200d/g, 'ൻ').replace(/ള്\u200d/g, 'ൾ')
  .replace(/[\u200c\u200d]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim()

/** Validate rules from a request body, field by field. */
export function cleanRules(raw: unknown): { ok: true; rules: GiveawayRules } | { ok: false; error: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const keywords: string[] = []
  if (r.keywords !== undefined) {
    if (!Array.isArray(r.keywords)) return { ok: false, error: 'Keywords must be a list.' }
    for (const k of r.keywords) {
      if (typeof k !== 'string') return { ok: false, error: 'Each keyword must be text.' }
      const w = k.replace(/\s+/g, ' ').trim()
      if (!w) continue
      if (w.length > MAX_KEYWORD_LEN) return { ok: false, error: `A keyword can be at most ${MAX_KEYWORD_LEN} characters.` }
      if (!keywords.some((x) => normText(x) === normText(w))) keywords.push(w)
    }
    if (keywords.length > MAX_KEYWORDS) return { ok: false, error: `At most ${MAX_KEYWORDS} keywords.` }
  }
  let minTags = 0
  if (r.min_tags !== undefined) {
    if (typeof r.min_tags !== 'number' || !Number.isInteger(r.min_tags) || r.min_tags < 0 || r.min_tags > MAX_TAGS) {
      return { ok: false, error: `Friends to tag must be a whole number from 0 to ${MAX_TAGS}.` }
    }
    minTags = r.min_tags
  }
  const excluded: string[] = []
  if (r.exclude_handles !== undefined) {
    if (!Array.isArray(r.exclude_handles)) return { ok: false, error: 'Excluded accounts must be a list.' }
    for (const h of r.exclude_handles) {
      if (typeof h !== 'string') return { ok: false, error: 'Each excluded account must be text.' }
      const v = h.trim().replace(/^@/, '').toLowerCase()
      if (!v) continue
      if (!HANDLE.test(v) && !META_ID.test(v)) return { ok: false, error: `"${h.slice(0, 40)}" is not an Instagram/Facebook handle or id.` }
      if (!excluded.includes(v)) excluded.push(v)
    }
    if (excluded.length > MAX_EXCLUDED) return { ok: false, error: `At most ${MAX_EXCLUDED} excluded accounts.` }
  }
  if (r.require_follower !== undefined && typeof r.require_follower !== 'boolean') {
    return { ok: false, error: 'The follower rule must be on or off.' }
  }
  return { ok: true, rules: { keywords, min_tags: minTags, exclude_handles: excluded, require_follower: r.require_follower === true } }
}

/** Rules read back from the database (never trusted blindly either). */
export function rulesFromDb(raw: unknown): GiveawayRules {
  const c = cleanRules(raw)
  return c.ok ? c.rules : DEFAULT_RULES
}

/** The rules in plain words, for the screen and the proof page. */
export function describeRules(rules: GiveawayRules): string[] {
  const out = ['Comment on the post inside the giveaway window.']
  if (rules.keywords.length === 1) out.push(`The comment must include “${rules.keywords[0]}”.`)
  else if (rules.keywords.length > 1) out.push(`The comment must include one of: ${rules.keywords.map((k) => `“${k}”`).join(', ')}.`)
  if (rules.min_tags > 0) out.push(`Tag at least ${rules.min_tags} ${rules.min_tags === 1 ? 'friend' : 'different friends'} with @ in one comment.`)
  if (rules.require_follower) out.push('Be a verified follower of the account.')
  out.push('One entry per person, however many times they comment.')
  out.push('Hidden or deleted comments do not count. The business and its staff cannot win.')
  return out
}

/** Distinct @handles in a comment, lower-case, minus the ones given. */
export function taggedHandles(text: string | null | undefined, ignore: string[] = []): string[] {
  if (!text) return []
  const skip = new Set(ignore.map((h) => h.replace(/^@/, '').toLowerCase()))
  const found = new Set<string>()
  // "@" not glued to a word before it (so an e-mail address is no tag).
  for (const m of text.matchAll(/(^|[^\p{L}\p{N}._@])@([A-Za-z0-9._]{1,30})/gu)) {
    const h = m[2].replace(/\.+$/, '').toLowerCase()
    if (h && !skip.has(h)) found.add(h)
  }
  return [...found]
}

export function keywordHit(text: string | null | undefined, keywords: string[]): boolean {
  if (keywords.length === 0) return true
  const t = normText(text ?? '')
  return keywords.some((k) => {
    const w = normText(k)
    return w.length > 0 && t.includes(w)
  })
}

export interface CommentInput {
  comment_id: string
  from_id: string | null
  from_name: string | null
  from_username: string | null
  text: string | null
  commented_at: Date
  is_hidden: boolean
  deleted_at: Date | null
}

export interface EvalContext {
  startsAt: Date
  /** The end of the window, or the moment of closing when that is earlier. */
  cutoff: Date
  rules: GiveawayRules
  /** The business's own Meta ids (Instagram account, Facebook page). */
  businessIds: string[]
  /** The business's own @handles. */
  businessHandles: string[]
  /** Verified followers' from_ids, or null when the follow gate is not set up. */
  followers: Set<string> | null
}

export type EntryReason =
  | 'business' | 'staff' | 'outside_window' | 'deleted' | 'hidden'
  | 'no_keyword' | 'not_enough_tags' | 'not_follower' | 'follower_check_unavailable'

export const REASON_WORDS: Record<EntryReason, string> = {
  business: 'the business itself',
  staff: 'staff or excluded account',
  outside_window: 'commented outside the window',
  deleted: 'comment deleted',
  hidden: 'comment hidden',
  no_keyword: 'no keyword',
  not_enough_tags: 'not enough tags',
  not_follower: 'not a verified follower',
  follower_check_unavailable: 'follower check unavailable (needs the follow gate)',
}

export interface EntryRow {
  from_id: string
  display: string
  first_comment_id: string
  first_comment_at: Date
  eligible: boolean
  reason: EntryReason | null
}

/** "@handle" when Instagram gave one, else the name; never an id. */
export function displayOf(c: Pick<CommentInput, 'from_name' | 'from_username'>): string {
  const u = c.from_username?.trim()
  if (u && HANDLE.test(u)) return `@${u}`
  const n = c.from_name?.replace(/\s+/g, ' ').trim()
  return n ? n.slice(0, 80) : 'Someone'
}

// The checks on one comment, in order; a comment that fails a later check
// got "further", so its reason is the more useful one to show.
const STAGES: EntryReason[] = ['outside_window', 'deleted', 'hidden', 'no_keyword', 'not_enough_tags']

function commentStage(c: CommentInput, ctx: EvalContext): number {
  const t = c.commented_at.getTime()
  if (t < ctx.startsAt.getTime() || t > ctx.cutoff.getTime()) return 0
  if (c.deleted_at) return 1
  if (c.is_hidden) return 2
  if (!keywordHit(c.text, ctx.rules.keywords)) return 3
  if (ctx.rules.min_tags > 0) {
    const ignore = [...ctx.businessHandles, ...(c.from_username ? [c.from_username] : [])]
    if (taggedHandles(c.text, ignore).length < ctx.rules.min_tags) return 4
  }
  return STAGES.length
}

/** One row per person: eligible with their first qualifying comment, or
 *  not, with the reason. Comments without a from_id cannot be entries. */
export function evaluateEntries(comments: CommentInput[], ctx: EvalContext): EntryRow[] {
  const byPerson = new Map<string, CommentInput[]>()
  for (const c of comments) {
    if (!c.from_id) continue
    const list = byPerson.get(c.from_id)
    if (list) list.push(c)
    else byPerson.set(c.from_id, [c])
  }
  const bizIds = new Set(ctx.businessIds.filter(Boolean))
  const bizHandles = new Set(ctx.businessHandles.map((h) => h.replace(/^@/, '').toLowerCase()).filter(Boolean))
  const excluded = new Set(ctx.rules.exclude_handles.map((h) => h.toLowerCase()))

  const out: EntryRow[] = []
  for (const [fromId, list] of byPerson) {
    list.sort((a, b) => a.commented_at.getTime() - b.commented_at.getTime() || a.comment_id.localeCompare(b.comment_id))
    const user = list.find((c) => c.from_username)?.from_username?.toLowerCase() ?? null
    const display = displayOf(list.find((c) => c.from_username) ?? list[0])
    const row = (c: CommentInput, eligible: boolean, reason: EntryReason | null): EntryRow =>
      ({ from_id: fromId, display, first_comment_id: c.comment_id, first_comment_at: c.commented_at, eligible, reason })

    if (bizIds.has(fromId) || (user && bizHandles.has(user))) { out.push(row(list[0], false, 'business')); continue }
    if (excluded.has(fromId.toLowerCase()) || (user && excluded.has(user))) { out.push(row(list[0], false, 'staff')); continue }

    let best = list[0]
    let bestStage = -1
    for (const c of list) {
      const s = commentStage(c, ctx)
      if (s > bestStage) { best = c; bestStage = s }
      if (s === STAGES.length) break
    }
    if (bestStage < STAGES.length) { out.push(row(best, false, STAGES[bestStage])); continue }
    if (ctx.rules.require_follower) {
      if (!ctx.followers) { out.push(row(best, false, 'follower_check_unavailable')); continue }
      if (!ctx.followers.has(fromId)) { out.push(row(best, false, 'not_follower')); continue }
    }
    out.push(row(best, true, null))
  }
  out.sort((a, b) => a.first_comment_at.getTime() - b.first_comment_at.getTime() || a.from_id.localeCompare(b.from_id))
  return out
}

/** Count of rows by reason (eligible counted as "eligible"). */
export function reasonCounts(rows: Array<Pick<EntryRow, 'eligible' | 'reason'>>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) {
    const k = r.eligible ? 'eligible' : (r.reason ?? 'unknown')
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}

// ── Create / edit input ─────────────────────────────────────────────────

export interface GiveawayInput {
  channel: GiveawayChannel
  post_id: string
  title: string
  starts_at: Date
  ends_at: Date
  winners_count: number
  rules: GiveawayRules
}

const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000
const POST_ID = /^[A-Za-z0-9_:.-]{1,100}$/

function isoDate(v: unknown): Date | null {
  // An ISO time with its zone (AGENTS rule 10): "2026-11-29T10:00:00.000Z" or "+05:30".
  if (typeof v !== 'string' || v.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/** Every field copied one by one and checked; nothing else is read. */
export function cleanGiveawayInput(raw: unknown): { ok: true; value: GiveawayInput } | { ok: false; error: string } {
  const b = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!b) return { ok: false, error: 'Nothing was sent.' }
  if (b.channel !== 'instagram' && b.channel !== 'facebook') return { ok: false, error: 'Pick an Instagram or Facebook post.' }
  if (typeof b.post_id !== 'string' || !POST_ID.test(b.post_id)) return { ok: false, error: 'Pick a post.' }
  const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim() : ''
  if (!title) return { ok: false, error: 'Give the giveaway a name.' }
  if ([...title].length > MAX_TITLE) return { ok: false, error: `The name can be at most ${MAX_TITLE} characters.` }
  const starts = isoDate(b.starts_at)
  const ends = isoDate(b.ends_at)
  if (!starts || !ends) return { ok: false, error: 'Set when the giveaway starts and ends.' }
  if (ends.getTime() <= starts.getTime()) return { ok: false, error: 'The end must be after the start.' }
  if (ends.getTime() - starts.getTime() > MAX_WINDOW_MS) return { ok: false, error: 'A giveaway can run for at most a year.' }
  const wc = b.winners_count
  if (typeof wc !== 'number' || !Number.isInteger(wc) || wc < 1 || wc > MAX_WINNERS) {
    return { ok: false, error: `Winners must be a whole number from 1 to ${MAX_WINNERS}.` }
  }
  const rules = cleanRules(b.rules)
  if (!rules.ok) return rules
  return { ok: true, value: { channel: b.channel, post_id: b.post_id, title, starts_at: starts, ends_at: ends, winners_count: wc, rules: rules.rules } }
}
