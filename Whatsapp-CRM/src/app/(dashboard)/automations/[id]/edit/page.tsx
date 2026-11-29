"use client"

/**
 * Edit an automation in the same drag-and-drop builder it was made in.
 *
 * This page used to be a name-and-description form, so an automation
 * built step by step could not be changed afterwards (reported live,
 * 2026-11-29). The builder saves with PATCH when it has an id, and the
 * API replaces the trigger and steps.
 */

import { useEffect, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import { AlertCircle, ArrowLeft, Loader2 } from "lucide-react"
import { AutomationBuilder, type BuilderInitial } from "@/components/automations/automation-builder"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { builderInitialFromApi } from "@/lib/automations/builder-from-api"

export default function AutomationEditPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const [initial, setInitial] = useState<BuilderInitial | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setInitial(null)
    setError(null)
    apiFetch(`/api/automations/${encodeURIComponent(id)}`)
      .then((r) => r.json())
      .then((body) => {
        if (!live) return
        const seed = builderInitialFromApi(body)
        if (seed) setInitial(seed)
        else setError("This automation could not be found.")
      })
      .catch((err) => {
        console.error("[automation-edit] load failed:", err)
        if (live) setError(errorText(err, "Could not load the automation."))
      })
    return () => { live = false }
  }, [id])

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <AlertCircle className="h-6 w-6 text-rose-500" aria-hidden="true" />
        <p className="text-[14px] text-slate-700">{error}</p>
        <button
          type="button"
          onClick={() => router.push("/automations")}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to automations
        </button>
      </div>
    )
  }

  if (!initial) {
    return (
      <div className="flex h-full items-center justify-center" role="status" aria-label="Loading automation">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" aria-hidden="true" />
      </div>
    )
  }

  // key: a different automation id starts a fresh builder state.
  return <AutomationBuilder key={initial.id} initial={initial} />
}
