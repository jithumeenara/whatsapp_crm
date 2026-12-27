/**
 * Lead AI step 6a: the 0–100 score learns from this business's own won and
 * lost leads.
 *
 * Which source (Instagram, website, …) and which Meta ad bring leads that
 * actually buy, compared with the business's average. A lead from a source
 * that wins twice as often gets up to +10; one that wins half as often up to
 * -10, with the reason in numbers ("Leads from Instagram win more often here:
 * 15 of 20 (75%) vs 33% overall"). Plain arithmetic, no AI, nothing to switch on.
 *
 * Careful with small numbers:
 *  - nothing is learned until the business has MIN_CLOSED closed leads in the
 *    last LEARN_DAYS days, and a source or ad needs MIN_GROUP of its own;
 *  - each rate is pulled toward the business average (SMOOTH leads' worth),
 *    so 3 wins out of 3 never looks like a sure thing;
 *  - a difference under 2 points is noise and is left out.
 *
 * Pure — no database (the counts are loaded in lead-points-store.ts).
 */
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'
import type { PointsReason } from './lead-points'

export const LEARN_DAYS = 180
export const MIN_CLOSED = 30
export const MIN_GROUP = 10
export const LEARN_MAX = 10
/** How many leads' worth of the business average each group's rate is mixed with. */
export const SMOOTH = 10
const MIN_POINTS = 2

/** One closed (won or lost) lead of the last LEARN_DAYS days. */
export interface ClosedRow {
  source: string | null
  ad_id: string | null
  ad_name: string | null
  won: boolean
  /** How many such leads (the loader groups them); 1 when left out. */
  n?: number
}

interface Count { won: number; closed: number; label: string }

export interface WinStats {
  won: number
  closed: number
  bySource: Map<string, Count>
  byAd: Map<string, Count>
}

const SOURCE_LABELS: Record<string, string> = {
  whatsapp: 'Leads from WhatsApp', instagram: 'Leads from Instagram', messenger: 'Leads from Messenger',
  facebook: 'Leads from Facebook', website: 'Leads from the website', webchat: 'Leads from website chat',
  campaign: 'Leads from campaigns', referral: 'Referred leads', manual: 'Leads added by hand',
  telegram: 'Leads from Telegram', email: 'Leads from email', meta_lead_ad: 'Leads from lead forms',
  lead_ad: 'Leads from lead forms', google_sheet: 'Leads from Google Sheets', api: 'Leads from the API',
}

/** "Leads from Instagram", "Leads added by hand", ... for any source. */
export function sourceLabel(source: string): string {
  const known = SOURCE_LABELS[source.toLowerCase()]
  if (known) return known
  const plain = cleanLine(maskPhones(source.replace(/[_-]+/g, ' ')), 30)
  return plain ? `Leads from ${plain}` : 'Other leads'
}

/** An ad's name for a colleague: no markup, no phone numbers, short. */
function adName(name: string | null): string | null {
  // cleanLine cuts by whole characters: a half emoji would make Postgres refuse the saved reasons.
  return cleanLine(maskPhones(String(name ?? '').replace(/<[^>]*>/g, ' ').replace(/["“”]/g, "'")), 40) || null
}

/**
 * `totals`: the business's own won/closed counts when `rows` may be cut off
 * (the loader caps the groups), so the average is always the true one.
 */
export function buildWinStats(rows: ClosedRow[], totals?: { won: number; closed: number } | null): WinStats {
  const stats: WinStats = { won: 0, closed: 0, bySource: new Map(), byAd: new Map() }
  const bump = (map: Map<string, Count>, key: string, label: string, won: boolean, n: number) => {
    const c = map.get(key) ?? { won: 0, closed: 0, label }
    c.closed += n
    if (won) c.won += n
    map.set(key, c)
  }
  for (const r of rows) {
    const n = typeof r.n === 'number' && Number.isFinite(r.n) && r.n > 0 ? Math.floor(r.n) : 1
    stats.closed += n
    if (r.won) stats.won += n
    const source = (r.source ?? '').trim().toLowerCase()
    if (source) bump(stats.bySource, source, sourceLabel(source), r.won, n)
    if (r.ad_id) {
      const name = adName(r.ad_name)
      bump(stats.byAd, r.ad_id, name ? `Leads from the ad "${name}"` : 'Leads from this ad', r.won, n)
    }
  }
  if (totals && Number.isFinite(totals.closed) && Number.isFinite(totals.won) && totals.closed >= stats.closed && totals.won >= 0 && totals.won <= totals.closed) {
    stats.won = Math.floor(totals.won)
    stats.closed = Math.floor(totals.closed)
  }
  return stats
}

const pct = (x: number) => `${Math.round(x * 100)}%`

/** The learned reason for one lead, or null when there is nothing (yet) to say. */
export function learnedPoints(stats: WinStats | null, lead: { source: string | null; adId: string | null }): PointsReason | null {
  if (!stats || stats.closed < MIN_CLOSED) return null
  const p = stats.won / stats.closed
  if (p <= 0 || p >= 1) return null
  const ad = lead.adId ? stats.byAd.get(lead.adId) : undefined
  const src = lead.source ? stats.bySource.get(lead.source.trim().toLowerCase()) : undefined
  const g = ad && ad.closed >= MIN_GROUP ? ad : src && src.closed >= MIN_GROUP ? src : null
  if (!g) return null
  const rate = (g.won + SMOOTH * p) / (g.closed + SMOOTH)
  const raw = Math.round(LEARN_MAX * Math.log2(rate / p))
  const points = Math.max(-LEARN_MAX, Math.min(LEARN_MAX, raw))
  if (Math.abs(points) < MIN_POINTS) return null
  return { points, text: `${g.label} win ${points > 0 ? 'more' : 'less'} often here: ${g.won} of ${g.closed} (${pct(g.won / g.closed)}) vs ${pct(p)} overall` }
}
