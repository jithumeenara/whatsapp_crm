/**
 * Per-number self-check and cost for the numbers overview: is this
 * server's Meta app subscribed to the number's WABA (do webhooks arrive),
 * does the saved access still work and until when, and what Meta charged
 * for the number in 30 days (pricing_analytics). Kept apart from
 * number-health.ts. Cached 5 minutes; every part fails soft to null.
 */

import { META_API_BASE } from '@/lib/whatsapp/meta-api'

const TTL_MS = 5 * 60_000


export interface NumberChecks {
  /** This server's Meta app is subscribed to the number's WABA (webhooks arrive). null = could not check. */
  webhook_subscribed: boolean | null
  /** When the saved access stops working; null = never expires or unknown. */
  token_expires_at: string | null
  token_valid: boolean | null
  /** Meta's charges for this number over the last 30 days, in the WABA's currency. */
  cost_30d: number | null
  currency: string | null
}

const checksCache = new Map<string, { at: number; value: NumberChecks }>()

async function getJson(url: string, token: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(8000) })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return res.ok && data && !data.error ? data : null
  } catch {
    return null
  }
}

/** Sum of `cost` over pricing_analytics data points, however Meta nests them. */
export function sumCost(pa: unknown): number | null {
  const data = (pa as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return null
  let total = 0
  let any = false
  for (const block of data) {
    const points = (block as { data_points?: unknown })?.data_points
    if (!Array.isArray(points)) continue
    for (const p of points) {
      const c = (p as { cost?: unknown })?.cost
      if (typeof c === 'number' && Number.isFinite(c)) { total += c; any = true }
    }
  }
  return any ? Math.round(total * 100) / 100 : null
}

/**
 * Does Meta send this number's messages here, does the saved access still
 * work (and until when), and what did Meta charge for it in 30 days.
 * Cached 5 minutes; every part fails soft to null. Never returns a token.
 */
export async function numberChecks(args: {
  phoneNumberId: string; wabaId: string | null; displayPhone: string | null; token: string
  app: { appId: string; appSecret: string } | null; fresh?: boolean
}): Promise<NumberChecks> {
  const key = args.phoneNumberId
  const hit = checksCache.get(key)
  if (!args.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value
  const out: NumberChecks = { webhook_subscribed: null, token_expires_at: null, token_valid: null, cost_30d: null, currency: null }
  const waba = args.wabaId && /^\d{5,30}$/.test(args.wabaId) ? args.wabaId : null
  if (waba && args.app) {
    const subs = await getJson(`${META_API_BASE}/${waba}/subscribed_apps`, args.token)
    if (subs && Array.isArray(subs.data)) {
      out.webhook_subscribed = (subs.data as Array<{ whatsapp_business_api_data?: { id?: string } }>).some((a) => a?.whatsapp_business_api_data?.id === args.app!.appId)
    }
  }
  if (args.app) {
    const dbg = await getJson(`${META_API_BASE}/debug_token?input_token=${encodeURIComponent(args.token)}`, `${args.app.appId}|${args.app.appSecret}`)
    const d = (dbg?.data ?? null) as { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number } | null
    if (d) {
      out.token_valid = d.is_valid === true
      const exp = typeof d.expires_at === 'number' && d.expires_at > 0 ? d.expires_at : null
      out.token_expires_at = exp ? new Date(exp * 1000).toISOString() : null
    }
  }
  const phone = (args.displayPhone ?? '').replace(/\D/g, '')
  if (waba && phone.length >= 8) {
    const end = Math.floor(Date.now() / 1000)
    const start = end - 30 * 24 * 3600
    const fields = `currency,pricing_analytics.start(${start}).end(${end}).granularity(DAILY).phone_numbers(["${phone}"])`
    const pa = await getJson(`${META_API_BASE}/${waba}?fields=${encodeURIComponent(fields)}`, args.token)
    if (pa) {
      out.cost_30d = sumCost(pa.pricing_analytics)
      out.currency = typeof pa.currency === 'string' ? pa.currency.slice(0, 8) : null
    }
  }
  checksCache.set(key, { at: Date.now(), value: out })
  return out
}
