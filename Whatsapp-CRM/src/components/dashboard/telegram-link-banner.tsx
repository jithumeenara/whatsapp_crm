"use client"

// A slim reminder for members who have not connected their own Telegram:
// "Get your lead alerts on Telegram — Connect". Shown only when the business
// has a Telegram bot, dismissible, and a dismissal is remembered for 7 days.

import { useEffect, useState } from "react"
import Link from "next/link"
import { BellRing, X } from "lucide-react"
import { apiFetch } from "@/lib/api-fetch"

const KEY = "telegram-link-banner-dismissed-at"
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

function dismissedRecently(): boolean {
  try {
    const at = Number(window.localStorage.getItem(KEY))
    return Number.isFinite(at) && at > 0 && Date.now() - at < WEEK_MS
  } catch {
    return false // storage can be blocked: show the banner
  }
}

export function TelegramLinkBanner() {
  const [show, setShow] = useState(false)
  const [broken, setBroken] = useState(false)

  useEffect(() => {
    if (dismissedRecently()) return
    let cancelled = false
    void (async () => {
      try {
        const res = await apiFetch("/api/me/telegram-link", { cache: "no-store" })
        const body = (await res.json()) as { status?: string; bot_connected?: boolean; last_error?: string | null }
        // Not connected, or connected but broken (the member blocked the bot): either way their alerts are not arriving.
        const isBroken = body.status === "linked" && Boolean(body.last_error)
        if (!cancelled) {
          setBroken(isBroken)
          setShow(body.bot_connected === true && (body.status !== "linked" || isBroken))
        }
      } catch (err) {
        // A reminder is a courtesy: no message on a failed check, but the console keeps the reason.
        console.error("[telegram-link-banner] check failed", err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (!show) return null

  function dismiss() {
    setShow(false)
    try {
      window.localStorage.setItem(KEY, String(Date.now()))
    } catch {
      /* not remembered: it will show again next visit */
    }
  }

  return (
    <div className="px-5 pt-3 lg:px-8">
      <div className="flex items-center gap-3 rounded-xl border border-indigo-100 bg-indigo-50 px-3 py-2 text-[12.5px] text-indigo-900" role="region" aria-label="Connect Telegram for lead alerts">
        <BellRing className="size-4 shrink-0 text-indigo-600" aria-hidden="true" />
        <p className="min-w-0 flex-1 break-words">
          <span className="font-semibold">{broken ? "Your Telegram alerts stopped." : "Get your lead alerts on Telegram."}</span>{" "}
          <span className="text-indigo-800/80">{broken ? "You blocked the bot or Telegram was reset. Reconnect to get them again." : "A message the moment a lead is given to you."}</span>
        </p>
        <Link href="/settings?tab=members" className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-[12px] font-semibold text-primary-foreground shadow-sm hover:opacity-90">
          {broken ? "Reconnect" : "Connect"}
        </Link>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss for a week"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-indigo-700 hover:bg-indigo-100"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
