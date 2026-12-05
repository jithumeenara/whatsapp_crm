import { randomBytes } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { safeImageUrl, safePermalink } from './social-comments'
import {
  describeRules,
  evaluateEntries,
  reasonCounts,
  rulesFromDb,
  type CommentInput,
  type EntryRow,
  type GiveawayInput,
  type GiveawayRules,
  type GiveawayStatus,
} from './giveaway-core'
import { entriesHashOf, entryIdFor, seedHashOf, verifyDraw } from './giveaway-draw'

export * from './giveaway-core'
export * from './giveaway-draw'

/**
 * Fair giveaway engine — the database part. See giveaway-core.ts for the
 * rules and the draw. Every query is scoped by account_id; every status
 * change is conditional on the status it starts from, inside a
 * transaction, so a double click (or two people) closes or draws once.
 */

type Db = Prisma.TransactionClient | typeof prisma

export class GiveawayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'GiveawayError'
  }
}

/** Above this the draw is refused rather than silently cut short. */
export const MAX_COMMENTS = 100_000
const INSERT_CHUNK = 2_000
const TOKEN = /^[A-Za-z0-9_-]{32}$/

/**
 * The follow gate (built in another change) records verified follows in
 * this table: (account_id uuid, channel text, from_id text, verified_at
 * timestamptz). Read only when it exists; null means "cannot check".
 */
export const FOLLOW_GATE_TABLE = 'follow_gate_verifications'

export async function verifiedFollowers(db: Db, accountId: string, channel: string, fromIds: string[]): Promise<Set<string> | null> {
  try {
    const exists = await db.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public.follow_gate_verifications') IS NOT NULL AS ok`
    if (!exists[0]?.ok) return null
    if (fromIds.length === 0) return new Set()
    const rows = await db.$queryRaw<{ from_id: string }[]>`
      SELECT DISTINCT from_id::text AS from_id FROM follow_gate_verifications
      WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND from_id = ANY(${fromIds}::text[]) AND verified_at IS NOT NULL`
    return new Set(rows.map((r) => r.from_id))
  } catch (e) {
    console.warn('[giveaway] follow gate not readable:', e instanceof Error ? e.message : e)
    return null
  }
}

/** The business's own ids and handles, so it can never win its own giveaway. */
export async function businessIdentity(db: Db, accountId: string): Promise<{ ids: string[]; handles: string[] }> {
  const ig = await db.$queryRaw<{ a: string | null; p: string | null; u: string | null }[]>`
    SELECT instagram_account_id AS a, page_id AS p, ig_username AS u FROM instagram_config WHERE account_id = ${accountId}::uuid`.catch(() => [])
  const fb = await db.$queryRaw<{ p: string | null }[]>`
    SELECT page_id AS p FROM facebook_config WHERE account_id = ${accountId}::uuid`.catch(() => [])
  const ids = [...ig.flatMap((r) => [r.a, r.p]), ...fb.map((r) => r.p)].filter((x): x is string => !!x)
  const handles = ig.map((r) => r.u).filter((x): x is string => !!x)
  return { ids, handles }
}

interface GiveawayDbRow {
  id: string
  channel: string
  post_id: string
  post_permalink: string | null
  post_caption: string | null
  title: string
  rules: unknown
  starts_at: Date
  ends_at: Date
  winners_count: number
  status: GiveawayStatus
  public_token: string
  seed_hash: string | null
  seed: string | null
  entries_hash: string | null
  entries_count: number | null
  closed_at: Date | null
  drawn_at: Date | null
  created_at: Date
}

/** Only what the screen needs; the seed only once it has been revealed. */
export function giveawayView(g: GiveawayDbRow) {
  return {
    id: g.id,
    channel: g.channel,
    post_id: g.post_id,
    post_permalink: safePermalink(g.post_permalink),
    post_caption: g.post_caption ? [...g.post_caption].slice(0, 200).join('') : null,
    title: g.title,
    rules: rulesFromDb(g.rules),
    starts_at: g.starts_at.toISOString(),
    ends_at: g.ends_at.toISOString(),
    winners_count: g.winners_count,
    status: g.status,
    public_token: g.status === 'draft' ? null : g.public_token,
    seed_hash: g.seed_hash,
    seed: g.status === 'drawn' ? g.seed : null,
    entries_hash: g.entries_hash,
    entries_count: g.entries_count,
    closed_at: g.closed_at?.toISOString() ?? null,
    drawn_at: g.drawn_at?.toISOString() ?? null,
    created_at: g.created_at.toISOString(),
  }
}
export type GiveawayView = ReturnType<typeof giveawayView>

const COLS = Prisma.sql`id::text AS id, channel, post_id, post_permalink, post_caption, title, rules, starts_at, ends_at, winners_count,
  status, public_token, seed_hash, seed, entries_hash, entries_count, closed_at, drawn_at, created_at`

export async function getGiveaway(db: Db, accountId: string, id: string): Promise<GiveawayDbRow | null> {
  const rows = await db.$queryRaw<GiveawayDbRow[]>`SELECT ${COLS} FROM giveaways WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid`
  return rows[0] ?? null
}

export async function listGiveaways(accountId: string) {
  const rows = await prisma.$queryRaw<GiveawayDbRow[]>`
    SELECT ${COLS} FROM giveaways WHERE account_id = ${accountId}::uuid ORDER BY created_at DESC LIMIT 200`
  return rows.map(giveawayView)
}

export async function writeAudit(db: Db, accountId: string, giveawayId: string, actor: string | null, action: string, detail: Record<string, unknown>) {
  await db.$executeRaw`
    INSERT INTO giveaway_audit (giveaway_id, account_id, actor, action, detail)
    VALUES (${giveawayId}::uuid, ${accountId}::uuid, ${actor}::uuid, ${action}, ${JSON.stringify(detail)}::jsonb)`
}

export async function auditTimeline(accountId: string, giveawayId: string) {
  return prisma.$queryRaw<Array<{ at: Date; action: string; detail: unknown; actor_name: string | null }>>`
    SELECT a.at, a.action, a.detail, NULLIF(p.full_name, '') AS actor_name
    FROM giveaway_audit a LEFT JOIN profiles p ON p.user_id = a.actor AND p.account_id = a.account_id
    WHERE a.giveaway_id = ${giveawayId}::uuid AND a.account_id = ${accountId}::uuid
    ORDER BY a.at, a.id LIMIT 200`
}

/** The account's own posts that have comments, newest activity first. */
export async function commentedPosts(accountId: string) {
  const rows = await prisma.$queryRaw<Array<{ channel: string; post_id: string; caption: string | null; permalink: string | null; media: string | null; comments: number; last_at: Date }>>`
    SELECT channel, post_id, max(post_caption) AS caption, max(post_permalink) AS permalink, max(post_media_url) AS media,
           count(*)::int AS comments, max(commented_at) AS last_at
    FROM social_comments
    WHERE account_id = ${accountId}::uuid AND post_id IS NOT NULL AND COALESCE(kind, 'comment') = 'comment'
    GROUP BY channel, post_id ORDER BY max(commented_at) DESC LIMIT 60`
  return rows.map((r) => ({
    channel: r.channel,
    post_id: r.post_id,
    caption: r.caption ? [...r.caption].slice(0, 140).join('') : null,
    permalink: safePermalink(r.permalink),
    media: safeImageUrl(r.media),
    comments: r.comments,
    last_at: r.last_at.toISOString(),
  }))
}

/** The post must be one of this account's own commented posts. */
async function postInfo(db: Db, accountId: string, channel: string, postId: string) {
  const rows = await db.$queryRaw<Array<{ caption: string | null; permalink: string | null }>>`
    SELECT max(post_caption) AS caption, max(post_permalink) AS permalink FROM social_comments
    WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId} AND COALESCE(kind, 'comment') = 'comment'
    HAVING count(*) > 0`
  return rows[0] ?? null
}

export async function createGiveaway(accountId: string, userId: string, input: GiveawayInput) {
  const post = await postInfo(prisma, accountId, input.channel, input.post_id)
  if (!post) throw new GiveawayError(400, 'That post has no comments in this workspace.')
  const n = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM giveaways WHERE account_id = ${accountId}::uuid AND status = 'draft'`
  if ((n[0]?.n ?? 0) >= 50) throw new GiveawayError(400, 'At most 50 draft giveaways. Delete or finish some first.')
  const token = randomBytes(24).toString('base64url')
  const rows = await prisma.$queryRaw<GiveawayDbRow[]>`
    INSERT INTO giveaways (account_id, channel, post_id, post_permalink, post_caption, title, rules, starts_at, ends_at, winners_count, public_token, created_by)
    VALUES (${accountId}::uuid, ${input.channel}, ${input.post_id}, ${safePermalink(post.permalink)}, ${post.caption}, ${input.title},
            ${JSON.stringify(input.rules)}::jsonb, ${input.starts_at}, ${input.ends_at}, ${input.winners_count}, ${token}, ${userId}::uuid)
    RETURNING ${COLS}`
  const g = rows[0]
  await writeAudit(prisma, accountId, g.id, userId, 'created', { title: input.title, rules: input.rules, winners_count: input.winners_count, starts_at: input.starts_at.toISOString(), ends_at: input.ends_at.toISOString() })
  return giveawayView(g)
}

export async function updateDraft(accountId: string, userId: string, id: string, input: GiveawayInput) {
  const post = await postInfo(prisma, accountId, input.channel, input.post_id)
  if (!post) throw new GiveawayError(400, 'That post has no comments in this workspace.')
  const rows = await prisma.$queryRaw<GiveawayDbRow[]>`
    UPDATE giveaways SET channel = ${input.channel}, post_id = ${input.post_id}, post_permalink = ${safePermalink(post.permalink)},
      post_caption = ${post.caption}, title = ${input.title}, rules = ${JSON.stringify(input.rules)}::jsonb,
      starts_at = ${input.starts_at}, ends_at = ${input.ends_at}, winners_count = ${input.winners_count}, updated_at = now()
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'draft'
    RETURNING ${COLS}`
  if (!rows[0]) {
    const g = await getGiveaway(prisma, accountId, id)
    if (!g) throw new GiveawayError(404, 'Giveaway not found.')
    throw new GiveawayError(409, 'Only a draft can be changed. This one is already closed.')
  }
  await writeAudit(prisma, accountId, id, userId, 'updated', { title: input.title, rules: input.rules, winners_count: input.winners_count, starts_at: input.starts_at.toISOString(), ends_at: input.ends_at.toISOString() })
  return giveawayView(rows[0])
}

export async function deleteDraft(accountId: string, id: string): Promise<string> {
  const rows = await prisma.$queryRaw<{ title: string }[]>`
    DELETE FROM giveaways WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'draft' RETURNING title`
  if (!rows[0]) {
    const g = await getGiveaway(prisma, accountId, id)
    if (!g) throw new GiveawayError(404, 'Giveaway not found.')
    throw new GiveawayError(409, 'A closed or drawn giveaway is kept as proof and cannot be deleted.')
  }
  return rows[0].title
}

/** Who qualifies right now, by the giveaway's rules (writes nothing). */
export async function computeEntries(db: Db, accountId: string, g: GiveawayDbRow, now: Date): Promise<EntryRow[]> {
  const comments = await db.$queryRaw<CommentInput[]>`
    SELECT comment_id, from_id, from_name, from_username, text, commented_at, is_hidden, deleted_at
    FROM social_comments
    WHERE account_id = ${accountId}::uuid AND channel = ${g.channel} AND post_id = ${g.post_id} AND COALESCE(kind, 'comment') = 'comment'
    ORDER BY commented_at, comment_id
    LIMIT ${MAX_COMMENTS + 1}`
  if (comments.length > MAX_COMMENTS) {
    throw new GiveawayError(400, `This post has more than ${MAX_COMMENTS.toLocaleString('en-IN')} comments, which is more than a draw can check fairly here.`)
  }
  const rules: GiveawayRules = rulesFromDb(g.rules)
  const biz = await businessIdentity(db, accountId)
  const fromIds = [...new Set(comments.map((c) => c.from_id).filter((x): x is string => !!x))]
  const followers = rules.require_follower ? await verifiedFollowers(db, accountId, g.channel, fromIds) : null
  const cutoff = new Date(Math.min(g.ends_at.getTime(), now.getTime()))
  return evaluateEntries(comments, { startsAt: g.starts_at, cutoff, rules, businessIds: biz.ids, businessHandles: biz.handles, followers })
}

export async function previewEntries(accountId: string, id: string) {
  const g = await getGiveaway(prisma, accountId, id)
  if (!g) throw new GiveawayError(404, 'Giveaway not found.')
  if (g.status !== 'draft') throw new GiveawayError(409, 'This giveaway is closed; its entries are frozen.')
  const rows = await computeEntries(prisma, accountId, g, new Date())
  return rows
}

/**
 * Snapshot the entries for a giveaway that is being closed (inside the
 * close transaction, with the row locked). Replaces any earlier snapshot.
 */
export async function buildEntries(tx: Db, accountId: string, g: GiveawayDbRow, now: Date): Promise<{ rows: EntryRow[]; eligibleIds: string[] }> {
  const rows = await computeEntries(tx, accountId, g, now)
  await tx.$executeRaw`DELETE FROM giveaway_entries WHERE giveaway_id = ${g.id}::uuid AND account_id = ${accountId}::uuid`
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const part = rows.slice(i, i + INSERT_CHUNK)
    await tx.$executeRaw`
      INSERT INTO giveaway_entries (giveaway_id, account_id, from_id, entry_id, display, first_comment_id, first_comment_at, eligible, reason)
      SELECT ${g.id}::uuid, ${accountId}::uuid, t.from_id, t.entry_id, t.display, t.cid, t.at, t.eligible, NULLIF(t.reason, '')
      FROM unnest(${part.map((r) => r.from_id)}::text[], ${part.map((r) => entryIdFor(g.id, r.from_id))}::text[],
                  ${part.map((r) => r.display)}::text[], ${part.map((r) => r.first_comment_id)}::text[],
                  ${part.map((r) => r.first_comment_at.toISOString())}::timestamptz[], ${part.map((r) => r.eligible)}::boolean[],
                  ${part.map((r) => r.reason ?? '')}::text[])
        AS t(from_id, entry_id, display, cid, at, eligible, reason)`
  }
  const eligibleIds = rows.filter((r) => r.eligible).map((r) => entryIdFor(g.id, r.from_id))
  return { rows, eligibleIds }
}

/** Freeze the entries and commit to a secret seed by publishing its hash. */
export async function closeGiveaway(accountId: string, id: string, actor: string) {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<GiveawayDbRow[]>`
      SELECT ${COLS} FROM giveaways WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid FOR UPDATE`
    const g = locked[0]
    if (!g) throw new GiveawayError(404, 'Giveaway not found.')
    if (g.status !== 'draft') throw new GiveawayError(409, 'This giveaway is already closed.')
    // One closed or drawn giveaway per post: a second one could be drawn in
    // secret and only the "better" proof shared.
    const other = await tx.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM giveaways WHERE account_id = ${accountId}::uuid AND channel = ${g.channel} AND post_id = ${g.post_id}
        AND status <> 'draft' AND id <> ${g.id}::uuid LIMIT 1`
    if (other.length) throw new GiveawayError(409, 'This post already has a closed giveaway. Its proof stands; a second draw on the same post is not allowed.')
    const now = new Date()
    const { rows, eligibleIds } = await buildEntries(tx, accountId, g, now)
    if (eligibleIds.length === 0) throw new GiveawayError(400, 'Nobody qualifies yet, so there is nothing to draw. Check the rules and the window.')
    const seed = randomBytes(32).toString('hex')
    const seedHash = seedHashOf(seed)
    const entriesHash = entriesHashOf(eligibleIds)
    const n = await tx.$executeRaw`
      UPDATE giveaways SET status = 'closed', seed = ${seed}, seed_hash = ${seedHash}, entries_hash = ${entriesHash},
        entries_count = ${eligibleIds.length}, closed_at = ${now}, updated_at = now()
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'draft'`
    if (n !== 1) throw new GiveawayError(409, 'This giveaway is already closed.')
    await writeAudit(tx, accountId, id, actor, 'closed', {
      seed_hash: seedHash, entries_hash: entriesHash, eligible: eligibleIds.length, checked: rows.length,
      excluded: reasonCounts(rows), cutoff: new Date(Math.min(g.ends_at.getTime(), now.getTime())).toISOString(),
    })
    const after = await getGiveaway(tx, accountId, id)
    return giveawayView(after!)
  }, { timeout: 60_000, maxWait: 10_000 })
}

/** Pick the winners from the frozen list and reveal the seed. Once only. */
export async function drawGiveaway(accountId: string, id: string, actor: string) {
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.$queryRaw<Array<{ seed: string; seed_hash: string; entries_hash: string; winners_count: number }>>`
      UPDATE giveaways SET status = 'drawn', drawn_at = now(), updated_at = now()
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'closed'
      RETURNING seed, seed_hash, entries_hash, winners_count`
    const c = claimed[0]
    if (!c) {
      const g = await getGiveaway(tx, accountId, id)
      if (!g) throw new GiveawayError(404, 'Giveaway not found.')
      if (g.status === 'drawn') throw new GiveawayError(409, 'The winners have already been drawn. A giveaway is drawn once.')
      throw new GiveawayError(409, 'Close the giveaway first, so the seed hash is published before the draw.')
    }
    const entries = await tx.$queryRaw<Array<{ entry_id: string; from_id: string; display: string | null }>>`
      SELECT entry_id, from_id, display FROM giveaway_entries
      WHERE giveaway_id = ${id}::uuid AND account_id = ${accountId}::uuid AND eligible ORDER BY entry_id`
    const result = verifyDraw(c.seed, entries.map((e) => e.entry_id), c.winners_count)
    if (result.seedHash !== c.seed_hash || result.entriesHash !== c.entries_hash) {
      console.error('[giveaway] integrity check failed', { id })
      throw new GiveawayError(500, 'The frozen entry list does not match what was published, so the draw was stopped.')
    }
    const byId = new Map(entries.map((e) => [e.entry_id, e]))
    const winners = result.winners.map((eid, i) => ({ rank: i + 1, entry_id: eid, from_id: byId.get(eid)!.from_id, display: byId.get(eid)!.display }))
    if (winners.length > 0) {
      await tx.$executeRaw`
        INSERT INTO giveaway_winners (giveaway_id, account_id, rank, from_id, entry_id, display)
        SELECT ${id}::uuid, ${accountId}::uuid, t.rank, t.from_id, t.entry_id, t.display
        FROM unnest(${winners.map((w) => w.rank)}::int[], ${winners.map((w) => w.from_id)}::text[],
                    ${winners.map((w) => w.entry_id)}::text[], ${winners.map((w) => w.display)}::text[]) AS t(rank, from_id, entry_id, display)`
    }
    await writeAudit(tx, accountId, id, actor, 'drawn', {
      seed: c.seed, seed_hash: c.seed_hash, entries_hash: c.entries_hash, entries: entries.length,
      winners: winners.map((w) => ({ rank: w.rank, entry_id: w.entry_id, display: w.display })),
    })
    const after = await getGiveaway(tx, accountId, id)
    return { giveaway: giveawayView(after!), winners: winners.map((w) => ({ rank: w.rank, display: w.display })) }
  }, { timeout: 30_000, maxWait: 10_000 })
}

export async function listWinners(accountId: string, id: string) {
  return prisma.$queryRaw<Array<{ rank: number; display: string | null }>>`
    SELECT rank, display FROM giveaway_winners WHERE giveaway_id = ${id}::uuid AND account_id = ${accountId}::uuid ORDER BY rank`
}

export const PAGE_SIZE = 50

/** A page of the frozen entries (closed / drawn), with counts by reason. */
export async function frozenEntries(accountId: string, id: string, page: number, filter: 'all' | 'eligible' | 'excluded') {
  const where = filter === 'eligible' ? Prisma.sql`AND eligible` : filter === 'excluded' ? Prisma.sql`AND NOT eligible` : Prisma.empty
  const rows = await prisma.$queryRaw<Array<{ display: string | null; first_comment_at: Date | null; eligible: boolean; reason: string | null }>>`
    SELECT display, first_comment_at, eligible, reason FROM giveaway_entries
    WHERE giveaway_id = ${id}::uuid AND account_id = ${accountId}::uuid ${where}
    ORDER BY first_comment_at NULLS LAST, entry_id
    LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}`
  const counts = await prisma.$queryRaw<Array<{ k: string; n: number }>>`
    SELECT CASE WHEN eligible THEN 'eligible' ELSE COALESCE(reason, 'unknown') END AS k, count(*)::int AS n
    FROM giveaway_entries WHERE giveaway_id = ${id}::uuid AND account_id = ${accountId}::uuid GROUP BY 1`
  return {
    rows: rows.map((r) => ({ display: r.display ?? 'Someone', at: r.first_comment_at?.toISOString() ?? null, eligible: r.eligible, reason: r.reason })),
    counts: Object.fromEntries(counts.map((c) => [c.k, c.n])) as Record<string, number>,
  }
}

// ── The public proof (no login) ─────────────────────────────────────────

export interface PublicProof {
  /** Public: each entry id is sha256(this id + ":" + the person's Meta id). */
  giveaway_id: string
  status: 'closed' | 'drawn'
  title: string
  channel: string
  post_permalink: string | null
  rules: string[]
  starts_at: Date
  ends_at: Date
  /** The business's time zone, for showing the window. */
  timezone: string
  entries_count: number
  winners_count: number
  seed_hash: string | null
  seed: string | null
  entries_hash: string | null
  closed_at: Date | null
  drawn_at: Date | null
  /** Display names / @handles only. */
  winners: Array<{ rank: number; display: string }>
}

/** By public token only. Drafts and unknown tokens are null (404). */
export async function publicProof(token: string): Promise<PublicProof | null> {
  if (!TOKEN.test(token)) return null
  const rows = await prisma.$queryRaw<Array<GiveawayDbRow & { account_id: string }>>`
    SELECT ${COLS}, account_id::text AS account_id FROM giveaways WHERE public_token = ${token} AND status IN ('closed', 'drawn')`
  const g = rows[0]
  if (!g) return null
  const winners = g.status === 'drawn'
    ? await prisma.$queryRaw<Array<{ rank: number; display: string | null }>>`
        SELECT rank, display FROM giveaway_winners WHERE giveaway_id = ${g.id}::uuid AND account_id = ${g.account_id}::uuid ORDER BY rank`
    : []
  return {
    giveaway_id: g.id,
    status: g.status === 'drawn' ? 'drawn' : 'closed',
    title: g.title,
    channel: g.channel,
    post_permalink: safePermalink(g.post_permalink),
    rules: describeRules(rulesFromDb(g.rules)),
    starts_at: g.starts_at,
    ends_at: g.ends_at,
    timezone: await businessTimezone(g.account_id),
    entries_count: g.entries_count ?? 0,
    winners_count: g.winners_count,
    seed_hash: g.seed_hash,
    seed: g.status === 'drawn' ? g.seed : null,
    entries_hash: g.entries_hash,
    closed_at: g.closed_at,
    drawn_at: g.drawn_at,
    winners: winners.map((w) => ({ rank: w.rank, display: w.display ?? 'Someone' })),
  }
}

/** The hashed entry ids, sorted (never a raw Meta id). Closed or drawn only. */
export async function publicEntryIds(token: string): Promise<{ giveaway: string; giveaway_id: string; entries_hash: string | null; seed_hash: string | null; seed: string | null; winners_count: number; winners: string[]; entry_ids: string[] } | null> {
  if (!TOKEN.test(token)) return null
  const rows = await prisma.$queryRaw<Array<{ id: string; account_id: string; title: string; status: string; entries_hash: string | null; seed_hash: string | null; seed: string | null; winners_count: number }>>`
    SELECT id::text AS id, account_id::text AS account_id, title, status, entries_hash, seed_hash, seed, winners_count
    FROM giveaways WHERE public_token = ${token} AND status IN ('closed', 'drawn')`
  const g = rows[0]
  if (!g) return null
  const ids = await prisma.$queryRaw<Array<{ entry_id: string }>>`
    SELECT entry_id FROM giveaway_entries WHERE giveaway_id = ${g.id}::uuid AND account_id = ${g.account_id}::uuid AND eligible ORDER BY entry_id`
  const winners = g.status === 'drawn'
    ? (await prisma.$queryRaw<Array<{ entry_id: string }>>`
        SELECT entry_id FROM giveaway_winners WHERE giveaway_id = ${g.id}::uuid AND account_id = ${g.account_id}::uuid ORDER BY rank`).map((w) => w.entry_id)
    : []
  return {
    giveaway: g.title,
    giveaway_id: g.id,
    entries_hash: g.entries_hash,
    seed_hash: g.seed_hash,
    seed: g.status === 'drawn' ? g.seed : null,
    winners_count: g.winners_count,
    winners,
    entry_ids: ids.map((r) => r.entry_id),
  }
}
