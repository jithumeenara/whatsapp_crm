"use client"

import type { ComponentType } from "react"
import { Megaphone, Info, ImageIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"

/**
 * Shared pieces for the Instagram and Facebook post cards: numbers that
 * show "—" when Meta did not give them (never a made-up 0), and the ad
 * badge / numbers for promoted posts.
 */

export interface PostAd {
  ad_count: number
  active: boolean
  spend: number | null
  reach: number | null
  clicks: number | null
  impressions: number | null
  currency: string | null
}

export interface AdOnlyPost extends PostAd {
  key: string
  name: string | null
  text: string | null
  picture: string | null
}

export interface AdsInfo { status: "ok" | "not_connected" | "error"; message: string | null }

export const DASH = "—"

/** 1234 → "1.2K"; null → "—". */
export function count(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return DASH
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M"
  if (v >= 10_000) return (v / 1_000).toFixed(1).replace(/\.0$/, "") + "K"
  return v.toLocaleString()
}

export function money(v: number | null | undefined, currency: string | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return DASH
  if (currency && /^[A-Z]{3}$/.test(currency)) {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 2 }).format(v) } catch { /* unknown code */ }
  }
  return v.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

/** Sum of the numbers Meta gave; "—" when it gave none. */
export function total<T>(rows: T[], pick: (r: T) => number | null | undefined): number | null {
  let seen = false
  let sum = 0
  for (const r of rows) {
    const v = pick(r)
    if (typeof v === "number" && Number.isFinite(v)) { seen = true; sum += v }
  }
  return seen ? sum : null
}

export function MetricCell({ icon: Icon, label, value, title }: { icon: ComponentType<{ className?: string }>; label: string; value: number | null | undefined; title?: string }) {
  const missing = typeof value !== "number"
  return (
    <div className="flex min-w-0 items-center gap-1" title={missing ? (title ?? `${label}: not given by Meta`) : `${label}: ${value.toLocaleString()}`}>
      <Icon className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      <span className={`truncate text-[12px] font-semibold tabular-nums ${missing ? "text-slate-400" : "text-slate-800"}`}>{count(value)}</span>
      <span className="sr-only">{label}</span>
    </div>
  )
}

export function AdBadge({ ad }: { ad: PostAd }) {
  return (
    <Badge className="bg-amber-50 text-amber-800 text-[10.5px] font-semibold">
      <Megaphone aria-hidden="true" />
      {ad.active ? "Ad running" : "Promoted"}
    </Badge>
  )
}

/** Spend / reach / clicks for a promoted post, in one compact strip. */
export function AdStrip({ ad }: { ad: PostAd }) {
  return (
    <div className="mt-2 rounded-lg border border-amber-100 bg-amber-50 px-2.5 py-1.5 text-[11.5px] text-amber-900">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
        <span><span className="text-amber-800">Spend</span> <strong className="font-semibold">{money(ad.spend, ad.currency)}</strong></span>
        <span><span className="text-amber-800">Reach</span> <strong className="font-semibold">{count(ad.reach)}</strong></span>
        <span><span className="text-amber-800">Clicks</span> <strong className="font-semibold">{count(ad.clicks)}</strong></span>
      </div>
    </div>
  )
}

export function AdDetail({ ad }: { ad: PostAd }) {
  const rows: Array<[string, string]> = [
    ["Spend", money(ad.spend, ad.currency)],
    ["Reach", count(ad.reach)],
    ["Clicks", count(ad.clicks)],
    ["Impressions", count(ad.impressions)],
  ]
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <p className="text-[12px] font-semibold text-slate-600">Ads</p>
        <AdBadge ad={ad} />
        <span className="text-[11px] text-slate-500">{ad.ad_count === 1 ? "1 ad" : `${ad.ad_count} ads`}, lifetime</span>
      </div>
      <dl className="grid grid-cols-2 gap-2">
        {rows.map(([label, value]) => (
          <div key={label} className="rounded-lg bg-amber-50 px-3 py-2">
            <dt className="text-[11px] text-amber-800">{label}</dt>
            <dd className="text-[14px] font-semibold tabular-nums text-slate-900">{value}</dd>
          </div>
        ))}
      </dl>
      {ad.ad_count > 1 && <p className="mt-1.5 text-[11px] text-slate-500">Reach is added up across the ads, so one person can be counted more than once.</p>}
    </div>
  )
}

/** A plain note about ads (none connected, or Meta refused) and post insights. */
export function SocialNotes({ ads, insightsNote }: { ads: AdsInfo | null | undefined; insightsNote: string | null | undefined }) {
  const notes = [insightsNote, ads?.message].filter((x): x is string => typeof x === "string" && x.length > 0)
  if (notes.length === 0) return null
  return (
    <div className="space-y-1.5">
      {notes.map((note) => (
        <p key={note} className="flex items-start gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-[12px] text-slate-600">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          <span className="min-w-0">{note}</span>
        </p>
      ))}
    </div>
  )
}

/** Ads whose post is not among the posts listed (ad-only posts, or older boosted posts). */
export function AdOnlyList({ items }: { items: AdOnlyPost[] }) {
  if (items.length === 0) return null
  return (
    <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="border-b border-slate-100 px-4 py-3">
        <h3 className="text-[14px] font-semibold text-slate-800">Other ads</h3>
        <p className="text-[11.5px] text-slate-500">Ads whose post is not in the list above: ad-only posts, or older posts you boosted. Lifetime numbers.</p>
      </div>
      <ul className="divide-y divide-slate-100">
        {items.map((a) => (
          <li key={a.key} className="flex gap-3 px-4 py-3">
            {a.picture ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={a.picture} alt="" width={48} height={48} loading="lazy" className="h-12 w-12 shrink-0 rounded-lg border border-slate-100 object-cover" />
            ) : (
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-slate-100" aria-hidden="true">
                <ImageIcon className="h-4 w-4 text-slate-400" />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 truncate text-[13px] font-medium text-slate-800">{a.name ?? "Untitled ad"}</p>
                <AdBadge ad={a} />
              </div>
              {a.text && <p className="mt-0.5 line-clamp-2 break-words text-[12px] text-slate-600">{a.text}</p>}
              <AdStrip ad={a} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
