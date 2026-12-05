/**
 * Reel ROI ledger: one row per Instagram / Facebook post or reel, with the
 * whole journey from views to money, for a period in the business's own
 * time zone.
 *
 *   views / reach / likes / shares / saves  — Meta (reel-roi-meta.ts), "—" when Meta gave none
 *   comments, private DMs                    — social_comments, by post id
 *   follow gate shown → opened               — migration 202 tables, when present (else 0)
 *   contacts → leads → records → buyers      — attributed by the contact's FIRST comment
 *   revenue                                  — completed payments (PhonePe/Razorpay), catalog
 *                                              orders, won deals not made from an order
 *   ad spend                                 — Meta Marketing API, for promoted posts
 *
 * Attribution ("attributed by first comment"): a lead's post id is not
 * stored anywhere, so each contact belongs to the post of their first
 * comment in the period. A lead, record, payment, order or won deal of that
 * contact counts for the post when it happened from 10 minutes before that
 * comment (the comment rule may run just ahead of the webhook row) up to
 * ATTRIBUTION_DAYS after it. One contact → one post, so post rows add up.
 *
 * Every query carries `account_id = <account>` on every table it reads,
 * and every query is a tagged Prisma.sql template. Posts are capped
 * (MAX_POSTS) and each source is read in one batched query for all posts.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const MAX_POSTS = 100
export const ATTRIBUTION_DAYS = 30
export const LEADS_PER_POST = 20
const GRACE_MINUTES = 10

export type Channel = 'instagram' | 'facebook'
export interface MoneyAmount { currency: string; amount: number }

// ── Pure helpers ──────────────────────────────────────────────────────────

/** Rounds to 2 decimals the way money is shown (half away from zero, no float drift). */
export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100
}

/** a ÷ b, or null when b is 0 / unknown (never Infinity or NaN). */
export function safeDiv(a: number | null | undefined, b: number | null | undefined): number | null {
  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return null
  return a / b
}

/** Cost of one unit, rounded as money; null without spend or without units. */
export function costPer(spend: number | null, units: number): number | null {
  const v = safeDiv(spend, units)
  return v === null ? null : round2(v)
}

/** Stage-to-stage conversion in %, one decimal; null when the earlier stage is 0 or unknown. */
export function pct(part: number | null | undefined, whole: number | null | undefined): number | null {
  const v = safeDiv(part, whole)
  return v === null ? null : Math.round(v * 1000) / 10
}

/** Revenue per 1,000 views, rounded as money. */
export function per1k(revenue: number, views: number | null): number | null {
  const v = safeDiv(revenue, views)
  return v === null ? null : round2(v * 1000)
}

export function addMoney(list: MoneyAmount[], currency: string, amount: number): void {
  if (!Number.isFinite(amount) || amount === 0) return
  const hit = list.find((m) => m.currency === currency)
  if (hit) hit.amount = round2(hit.amount + amount)
  else list.push({ currency, amount: round2(amount) })
}

const cur = (c: string | null | undefined, fallback: string) => {
  const s = (c ?? '').trim().toUpperCase()
  return /^[A-Z]{3}$/.test(s) ? s : fallback
}

// ── Input shapes (what the loader's queries return, already numbers) ─────

export interface PostAgg {
  channel: Channel
  post_id: string
  comments: number
  commenters: number
  contacts: number
  dms: number
  caption: string | null
  permalink: string | null
  picture: string | null
  likes: number | null
  first_at: string | null
}
export interface LeadAgg { channel: Channel; post_id: string; leads: number; tagged: number; won: number }
export interface LeadName { channel: Channel; post_id: string; id: string; name: string }
export interface RecordAgg { channel: Channel; post_id: string; records: number }
export interface MoneyRow { channel: Channel; post_id: string; kind: 'payment' | 'order' | 'deal'; currency: string | null; n: number; amount: number }
export interface BuyerAgg { channel: Channel; post_id: string; buyers: number }
export interface GateAgg { channel: Channel; post_id: string; shown: number; tapped: number; followed: number; delivered: number; opened: number }

export interface PostMeta {
  caption?: string | null
  permalink?: string | null
  picture?: string | null
  media_type?: string | null
  published_at?: string | null
  likes?: number | null
  comments?: number | null
  views: number | null
  reach: number | null
  shares: number | null
  saves: number | null
  ad: { spend: number | null; currency: string | null; active: boolean } | null
  /** Likes / comments the promoted copy of an Instagram post got (from its ads). */
  likesFromAd?: number | null
  commentsFromAd?: number | null
}

export interface FunnelStep { key: string; label: string; value: number | null; pctOfPrev: number | null }

export interface LedgerRow {
  key: string
  channel: Channel
  postId: string
  caption: string | null
  permalink: string | null
  picture: string | null
  mediaType: string | null
  publishedAt: string | null
  views: number | null
  reach: number | null
  likes: number | null
  likesFromAd: number | null
  shares: number | null
  saves: number | null
  /** Comment count Meta shows on the post (may include ones from before the period). */
  metaComments: number | null
  comments: number
  commenters: number
  dms: number
  gate: { shown: number; tapped: number; followed: number; delivered: number; opened: number }
  contacts: number
  leads: number
  /** Of those, leads whose source says Instagram / Facebook (made by a comment rule or tagged so). */
  leadsTagged: number
  won: number
  records: number
  buyers: number
  payments: number
  orders: number
  wonDeals: number
  /** Every currency the money came in; never converted. */
  revenue: MoneyAmount[]
  /** The part in the business currency, used for the ratios. */
  revenueMain: number
  promoted: boolean
  spend: number | null
  spendCurrency: string | null
  costPerLead: number | null
  costPerSale: number | null
  revenuePer1kViews: number | null
  /** Revenue ÷ spend, only when both are in the same currency. */
  roas: number | null
  funnel: FunnelStep[]
  leadList: Array<{ id: string; name: string }>
}

export interface Ledger {
  currency: string
  attributionDays: number
  rows: LedgerRow[]
  totals: {
    posts: number; views: number | null; comments: number; dms: number; contacts: number; leads: number; records: number; buyers: number
    revenue: MoneyAmount[]; revenueMain: number; spend: number | null; spendCurrency: string | null
    costPerLead: number | null; costPerSale: number | null; revenuePer1kViews: number | null
  }
}

/** The funnel of one post: each stage with its % of the stage before it. */
export function funnelOf(r: Pick<LedgerRow, 'views' | 'reach' | 'comments' | 'contacts' | 'leads' | 'records' | 'buyers'>): FunnelStep[] {
  const top = r.views ?? r.reach
  const steps: Array<[string, string, number | null]> = [
    ['views', r.views != null ? 'Views' : 'Reach', top],
    ['comments', 'Comments', r.comments],
    ['contacts', 'Contacts reached', r.contacts],
    ['leads', 'Leads', r.leads],
    ['records', 'Registrations', r.records],
    ['buyers', 'Paid', r.buyers],
  ]
  return steps.map(([key, label, value], i) => ({ key, label, value, pctOfPrev: i === 0 ? null : pct(value, steps[i - 1][2]) }))
}

const keyOf = (channel: string, postId: string) => `${channel}:${postId}`

/**
 * Joins every source into ledger rows (pure). Posts that Meta lists but
 * nobody commented on still get a row, with zeros for the CRM stages.
 */
export function assembleLedger(input: {
  currency: string
  posts: PostAgg[]
  leads: LeadAgg[]
  leadNames: LeadName[]
  records: RecordAgg[]
  money: MoneyRow[]
  buyers: BuyerAgg[]
  gate: GateAgg[]
  meta: Map<string, PostMeta & { channel?: Channel }>
  limit?: number
}): Ledger {
  const main = cur(input.currency, 'USD')
  const limit = Math.max(1, Math.min(MAX_POSTS, input.limit ?? MAX_POSTS))
  const by = <T extends { channel: string; post_id: string }>(list: T[]) => {
    const m = new Map<string, T[]>()
    for (const x of list) { const k = keyOf(x.channel, x.post_id); const a = m.get(k); if (a) a.push(x); else m.set(k, [x]) }
    return m
  }
  const posts = new Map(input.posts.map((p) => [keyOf(p.channel, p.post_id), p]))
  const leads = by(input.leads), names = by(input.leadNames), recs = by(input.records)
  const money = by(input.money), buyers = by(input.buyers), gate = by(input.gate)

  const keys = new Set<string>(posts.keys())
  for (const [k, m] of input.meta) if (m.channel) keys.add(k)

  const rows: LedgerRow[] = [...keys].map((key) => {
    const [channel, ...rest] = key.split(':')
    const postId = rest.join(':')
    const p = posts.get(key)
    const m = input.meta.get(key)
    const l = leads.get(key)?.[0]
    const g = gate.get(key)?.[0]
    const revenue: MoneyAmount[] = []
    let payments = 0, orders = 0, wonDeals = 0
    for (const r of money.get(key) ?? []) {
      addMoney(revenue, cur(r.currency, main), r.amount)
      if (r.kind === 'payment') payments += r.n
      else if (r.kind === 'order') orders += r.n
      else wonDeals += r.n
    }
    const revenueMain = revenue.find((x) => x.currency === main)?.amount ?? 0
    const views = m?.views ?? null
    const spend = m?.ad?.spend ?? null
    const spendCurrency = m?.ad ? (m.ad.currency ?? null) : null
    const leadN = l?.leads ?? 0
    const buyerN = buyers.get(key)?.[0]?.buyers ?? 0
    const sameRevenue = spendCurrency ? revenue.find((x) => x.currency === spendCurrency)?.amount ?? 0 : 0
    const row: LedgerRow = {
      key,
      channel: channel as Channel,
      postId,
      caption: m?.caption ?? p?.caption ?? null,
      permalink: m?.permalink ?? p?.permalink ?? null,
      picture: m?.picture ?? p?.picture ?? null,
      mediaType: m?.media_type ?? null,
      publishedAt: m?.published_at ?? null,
      views,
      reach: m?.reach ?? null,
      likes: m?.likes ?? p?.likes ?? null,
      likesFromAd: m?.likesFromAd ?? null,
      metaComments: m?.comments ?? null,
      shares: m?.shares ?? null,
      saves: m?.saves ?? null,
      comments: p?.comments ?? 0,
      commenters: p?.commenters ?? 0,
      dms: p?.dms ?? 0,
      gate: { shown: g?.shown ?? 0, tapped: g?.tapped ?? 0, followed: g?.followed ?? 0, delivered: g?.delivered ?? 0, opened: g?.opened ?? 0 },
      contacts: p?.contacts ?? 0,
      leads: leadN,
      leadsTagged: l?.tagged ?? 0,
      won: l?.won ?? 0,
      records: recs.get(key)?.[0]?.records ?? 0,
      buyers: buyerN,
      payments, orders, wonDeals,
      revenue,
      revenueMain,
      promoted: Boolean(m?.ad),
      spend,
      spendCurrency,
      costPerLead: costPer(spend, leadN),
      costPerSale: costPer(spend, buyerN),
      revenuePer1kViews: per1k(revenueMain, views),
      roas: spend != null && spend > 0 && spendCurrency ? round2(sameRevenue / spend) : null,
      funnel: [],
      leadList: (names.get(key) ?? []).slice(0, LEADS_PER_POST).map((n) => ({ id: n.id, name: n.name })),
    }
    row.funnel = funnelOf(row)
    return row
  })

  rows.sort((a, b) => b.revenueMain - a.revenueMain || b.leads - a.leads || b.comments - a.comments || (b.views ?? -1) - (a.views ?? -1))
  const shown = rows.slice(0, limit)

  // Spend adds up only when every promoted post is in one currency.
  const spendRows = shown.filter((r) => r.spend != null)
  const spendCurs = new Set(spendRows.map((r) => r.spendCurrency ?? ''))
  const spend = spendRows.length && spendCurs.size === 1 ? round2(spendRows.reduce((s, r) => s + (r.spend ?? 0), 0)) : null
  const viewRows = shown.filter((r) => r.views != null)
  const views = viewRows.length ? viewRows.reduce((s, r) => s + (r.views ?? 0), 0) : null
  const revenue: MoneyAmount[] = []
  for (const r of shown) for (const x of r.revenue) addMoney(revenue, x.currency, x.amount)
  const revenueMain = revenue.find((x) => x.currency === main)?.amount ?? 0
  const sum = (f: (r: LedgerRow) => number) => shown.reduce((s, r) => s + f(r), 0)
  const leadsTotal = sum((r) => r.leads)
  const buyersTotal = sum((r) => r.buyers)
  return {
    currency: main,
    attributionDays: ATTRIBUTION_DAYS,
    rows: shown,
    totals: {
      posts: shown.length, views, comments: sum((r) => r.comments), dms: sum((r) => r.dms), contacts: sum((r) => r.contacts),
      leads: leadsTotal, records: sum((r) => r.records), buyers: buyersTotal,
      revenue, revenueMain, spend, spendCurrency: spend != null ? ([...spendCurs][0] || null) : null,
      costPerLead: costPer(spend, leadsTotal), costPerSale: costPer(spend, buyersTotal),
      revenuePer1kViews: per1k(revenueMain, views),
    },
  }
}

// ── SQL (all tagged, all account-scoped) ─────────────────────────────────

type Db = Pick<typeof prisma, '$queryRaw'>
const n = (v: unknown) => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0) || 0)
const chan = (v: unknown): Channel => (v === 'facebook' ? 'facebook' : 'instagram')

export interface LedgerQuery { accountId: string; from: Date; to: Date; channel?: Channel | null; limit?: number }

/** Comments in the period, one row per post, busiest first. */
export function postsSql(q: LedgerQuery): Prisma.Sql {
  const ch = q.channel ? Prisma.sql`AND c.channel = ${q.channel}` : Prisma.empty
  const limit = Math.max(1, Math.min(MAX_POSTS, Math.trunc(q.limit ?? MAX_POSTS)))
  return Prisma.sql`
    SELECT c.channel, c.post_id,
      count(*)::int AS comments,
      count(DISTINCT coalesce(c.from_id, c.id::text))::int AS commenters,
      count(DISTINCT c.contact_id)::int AS contacts,
      count(*) FILTER (WHERE c.private_reply_at IS NOT NULL)::int AS dms,
      (array_agg(c.post_caption ORDER BY c.commented_at DESC) FILTER (WHERE c.post_caption IS NOT NULL))[1] AS caption,
      (array_agg(c.post_permalink ORDER BY c.commented_at DESC) FILTER (WHERE c.post_permalink IS NOT NULL))[1] AS permalink,
      (array_agg(c.post_media_url ORDER BY c.commented_at DESC) FILTER (WHERE c.post_media_url IS NOT NULL))[1] AS picture,
      (array_agg(c.post_like_count ORDER BY c.post_fetched_at DESC NULLS LAST) FILTER (WHERE c.post_like_count IS NOT NULL))[1] AS likes,
      min(c.commented_at) AS first_at
    FROM social_comments c
    WHERE c.account_id = ${q.accountId}::uuid AND c.kind = 'comment' AND c.deleted_at IS NULL AND c.post_id IS NOT NULL
      AND c.commented_at >= ${q.from} AND c.commented_at < ${q.to} ${ch}
    GROUP BY c.channel, c.post_id
    ORDER BY comments DESC, max(c.commented_at) DESC
    LIMIT ${limit}::int`
}

/**
 * Each contact's first comment in the period, kept only for the posts on
 * the ledger. Every outcome query starts from this.
 */
export function attributedCte(q: LedgerQuery, keys: string[]): Prisma.Sql {
  return Prisma.sql`
    WITH firsts AS (
      SELECT DISTINCT ON (c.contact_id) c.contact_id, c.channel, c.post_id, c.commented_at
      FROM social_comments c
      WHERE c.account_id = ${q.accountId}::uuid AND c.kind = 'comment' AND c.deleted_at IS NULL
        AND c.contact_id IS NOT NULL AND c.post_id IS NOT NULL
        AND c.commented_at >= ${q.from} AND c.commented_at < ${q.to}
      ORDER BY c.contact_id, c.commented_at ASC
    ), a AS (
      SELECT f.contact_id, f.channel, f.post_id,
        f.commented_at - make_interval(mins => ${GRACE_MINUTES}::int) AS win_from,
        f.commented_at + make_interval(days => ${ATTRIBUTION_DAYS}::int) AS win_to
      FROM firsts f
      WHERE (f.channel || ':' || f.post_id) = ANY(${keys}::text[])
    )`
}

export function leadsSql(q: LedgerQuery, keys: string[]): Prisma.Sql {
  return Prisma.sql`${attributedCte(q, keys)}
    SELECT a.channel, a.post_id,
      count(DISTINCT l.id)::int AS leads,
      count(DISTINCT l.id) FILTER (WHERE lower(l.source) = a.channel)::int AS tagged,
      count(DISTINCT l.id) FILTER (WHERE l.status = 'closed' AND l.converted_at IS NOT NULL)::int AS won
    FROM a JOIN leads l ON l.contact_id = a.contact_id AND l.account_id = ${q.accountId}::uuid
      AND l.is_hidden = false AND l.ai_suggested = false
      AND l.created_at >= a.win_from AND l.created_at < a.win_to
    GROUP BY a.channel, a.post_id`
}

export function leadNamesSql(q: LedgerQuery, keys: string[]): Prisma.Sql {
  return Prisma.sql`${attributedCte(q, keys)}
    SELECT channel, post_id, id, name FROM (
      SELECT a.channel, a.post_id, l.id::text AS id,
        left(coalesce(nullif(btrim(ct.name), ''), nullif(btrim(l.title), ''), 'Lead'), 80) AS name,
        row_number() OVER (PARTITION BY a.channel, a.post_id ORDER BY l.created_at DESC) AS rn
      FROM a JOIN leads l ON l.contact_id = a.contact_id AND l.account_id = ${q.accountId}::uuid
        AND l.is_hidden = false AND l.ai_suggested = false
        AND l.created_at >= a.win_from AND l.created_at < a.win_to
      LEFT JOIN contacts ct ON ct.id = l.contact_id AND ct.account_id = ${q.accountId}::uuid
    ) x WHERE x.rn <= ${LEADS_PER_POST}::int`
}

export function recordsSql(q: LedgerQuery, keys: string[]): Prisma.Sql {
  return Prisma.sql`${attributedCte(q, keys)}
    SELECT a.channel, a.post_id, count(DISTINCT r.id)::int AS records
    FROM a JOIN data_records r ON r.contact_id = a.contact_id AND r.account_id = ${q.accountId}::uuid
      AND r.created_at >= a.win_from AND r.created_at < a.win_to
    GROUP BY a.channel, a.post_id`
}

/**
 * Money by post, kind and currency, plus distinct buyers per post (the
 * grouping-set row where kind is null). Won deals made from a catalog order
 * are left out — the order already counts.
 */
export function moneySql(q: LedgerQuery, keys: string[]): Prisma.Sql {
  const acc = q.accountId
  return Prisma.sql`${attributedCte(q, keys)}, m AS (
      SELECT a.channel, a.post_id, a.contact_id, 'payment' AS kind, p.currency, p.amount::numeric AS amount
      FROM a JOIN whatsapp_payments p ON p.contact_id = a.contact_id AND p.account_id = ${acc}::uuid
        AND p.status = 'completed' AND p.created_at >= a.win_from AND p.created_at < a.win_to
      UNION ALL
      SELECT a.channel, a.post_id, a.contact_id, 'order', o.currency, coalesce(o.subtotal, 0)::numeric
      FROM a JOIN catalog_orders o ON o.contact_id = a.contact_id AND o.account_id = ${acc}::uuid
        AND o.status <> 'cancelled' AND o.created_at >= a.win_from AND o.created_at < a.win_to
      UNION ALL
      SELECT a.channel, a.post_id, a.contact_id, 'deal', d.currency, d.value::numeric
      FROM a JOIN deals d ON d.contact_id = a.contact_id AND d.account_id = ${acc}::uuid
        AND d.status = 'won' AND coalesce(d.won_at, d.updated_at) >= a.win_from AND coalesce(d.won_at, d.updated_at) < a.win_to
        AND NOT EXISTS (SELECT 1 FROM catalog_orders o2 WHERE o2.account_id = ${acc}::uuid AND o2.deal_id = d.id)
    )
    SELECT channel, post_id, kind, currency, count(*)::int AS n, coalesce(sum(amount), 0)::float8 AS amount,
      count(DISTINCT contact_id)::int AS buyers, (grouping(kind) = 1) AS is_total
    FROM m
    GROUP BY GROUPING SETS ((channel, post_id, kind, currency), (channel, post_id))`
}

/**
 * Follow-gate funnel per post, from migration 202: every gate_events row
 * (shown, tapped, followed, delivered, opened) of a gate made for that post,
 * counted once per person's gate (distinct gate_id) inside the period.
 * The tables are built separately, so they are looked up first; a missing
 * table gives no SQL and the ledger shows 0.
 */
export function gateSql(q: LedgerQuery, keys: string[]): Prisma.Sql {
  const per = (kind: string) => Prisma.sql`count(DISTINCT e.gate_id) FILTER (WHERE e.kind = ${kind})::int`
  return Prisma.sql`
    SELECT g.channel AS channel, g.post_id AS post_id,
      ${per('shown')} AS shown, ${per('tapped')} AS tapped, ${per('followed')} AS followed,
      ${per('delivered')} AS delivered, ${per('opened')} AS opened
    FROM gate_events e JOIN comment_gates g ON g.id = e.gate_id AND g.account_id = ${q.accountId}::uuid
    WHERE e.account_id = ${q.accountId}::uuid AND g.post_id IS NOT NULL
      AND e.created_at >= ${q.from} AND e.created_at < ${q.to}
      AND (g.channel || ':' || g.post_id) = ANY(${keys}::text[])
    GROUP BY g.channel, g.post_id`
}

/**
 * Follow-gate counts. Read only when the tables exist; any other shape or
 * error gives none (0), never a failure.
 */
export async function loadGate(db: Db, q: LedgerQuery, keys: string[]): Promise<{ available: boolean; rows: GateAgg[] }> {
  try {
    if (keys.length === 0) return { available: false, rows: [] }
    const found = await db.$queryRaw<Array<{ table_name: string }>>`
      SELECT DISTINCT table_name::text AS table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY(${['comment_gates', 'gate_events']}::text[])`
    const have = new Set(found.map((r) => r.table_name))
    if (!have.has('comment_gates') || !have.has('gate_events')) return { available: false, rows: [] }
    const rows = await db.$queryRaw<Array<Record<string, unknown>>>(gateSql(q, keys))
    return {
      available: true,
      rows: rows.map((r) => ({ channel: chan(r.channel), post_id: String(r.post_id), shown: n(r.shown), tapped: n(r.tapped), followed: n(r.followed), delivered: n(r.delivered), opened: n(r.opened) })),
    }
  } catch (err) {
    console.warn('[reel-roi] follow-gate counts unavailable:', err instanceof Error ? err.message.slice(0, 160) : err)
    return { available: false, rows: [] }
  }
}

export interface LoadedLedger extends Ledger { gateAvailable: boolean }

/**
 * Reads everything for the ledger: one query per source for all posts at
 * once (no per-post queries). `meta` is the Meta side, already loaded.
 */
type MetaMap = Map<string, PostMeta & { channel?: Channel }>

export async function loadLedger(q: LedgerQuery & {
  currency: string
  /** The Meta side, given the commented posts' keys (reel-roi-meta.ts). */
  meta?: (commentedKeys: string[]) => Promise<MetaMap>
  db?: Db
}): Promise<LoadedLedger> {
  const db: Db = q.db ?? prisma
  const postRows = await db.$queryRaw<Array<Record<string, unknown>>>(postsSql(q))
  const posts: PostAgg[] = postRows.map((r) => ({
    channel: chan(r.channel), post_id: String(r.post_id), comments: n(r.comments), commenters: n(r.commenters),
    contacts: n(r.contacts), dms: n(r.dms),
    caption: typeof r.caption === 'string' ? r.caption.slice(0, 300) : null,
    permalink: typeof r.permalink === 'string' ? r.permalink : null,
    picture: typeof r.picture === 'string' ? r.picture : null,
    likes: r.likes == null ? null : n(r.likes),
    first_at: r.first_at instanceof Date ? r.first_at.toISOString() : null,
  }))
  const commentedKeys = posts.map((p) => keyOf(p.channel, p.post_id))
  let meta: MetaMap = new Map()
  if (q.meta) {
    try { meta = await q.meta(commentedKeys) } catch (err) {
      console.warn('[reel-roi] Meta numbers unavailable:', err instanceof Error ? err.message.slice(0, 160) : err)
    }
  }
  const keys = [...new Set([...posts.map((p) => keyOf(p.channel, p.post_id)), ...[...meta.entries()].filter(([, m]) => m.channel).map(([k]) => k)])]
  if (keys.length === 0) return { ...assembleLedger({ currency: q.currency, posts, leads: [], leadNames: [], records: [], money: [], buyers: [], gate: [], meta, limit: q.limit }), gateAvailable: false }

  const [leadRows, nameRows, recRows, moneyRows, gate] = await Promise.all([
    db.$queryRaw<Array<Record<string, unknown>>>(leadsSql(q, keys)),
    db.$queryRaw<Array<Record<string, unknown>>>(leadNamesSql(q, keys)),
    db.$queryRaw<Array<Record<string, unknown>>>(recordsSql(q, keys)),
    db.$queryRaw<Array<Record<string, unknown>>>(moneySql(q, keys)),
    loadGate(db, q, keys),
  ])
  const money: MoneyRow[] = []
  const buyers: BuyerAgg[] = []
  for (const r of moneyRows) {
    if (r.is_total === true) buyers.push({ channel: chan(r.channel), post_id: String(r.post_id), buyers: n(r.buyers) })
    else money.push({ channel: chan(r.channel), post_id: String(r.post_id), kind: r.kind === 'order' ? 'order' : r.kind === 'deal' ? 'deal' : 'payment', currency: typeof r.currency === 'string' ? r.currency : null, n: n(r.n), amount: n(r.amount) })
  }
  return {
    ...assembleLedger({
      currency: q.currency,
      posts,
      leads: leadRows.map((r) => ({ channel: chan(r.channel), post_id: String(r.post_id), leads: n(r.leads), tagged: n(r.tagged), won: n(r.won) })),
      leadNames: nameRows.map((r) => ({ channel: chan(r.channel), post_id: String(r.post_id), id: String(r.id), name: String(r.name ?? 'Lead') })),
      records: recRows.map((r) => ({ channel: chan(r.channel), post_id: String(r.post_id), records: n(r.records) })),
      money, buyers, gate: gate.rows, meta, limit: q.limit,
    }),
    gateAvailable: gate.available,
  }
}
