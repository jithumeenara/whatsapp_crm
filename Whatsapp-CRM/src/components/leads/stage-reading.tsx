"use client"

/**
 * One lead-temperature reading (S5, lib/ai/temperature.ts): the stage, why,
 * and the customer's own words. Shared by the Inbox "AI notes" card and the
 * lead page. Text only — nothing rendered as HTML.
 */

export type StageReadingData = {
  stage: "enquiry" | "interested" | "qualified" | "hot" | "not_interested"
  reason: string
  evidence: string[]
  proposed: string | null
  at: string
}

const LABEL: Record<StageReadingData["stage"], string> = {
  enquiry: "Enquiry",
  interested: "Interested",
  qualified: "Qualified",
  hot: "Hot",
  not_interested: "Not interested",
}

const TONE: Record<StageReadingData["stage"], string> = {
  enquiry: "bg-slate-100 text-slate-700",
  interested: "bg-sky-50 text-sky-700",
  qualified: "bg-amber-50 text-amber-800",
  hot: "bg-rose-50 text-rose-700",
  not_interested: "bg-slate-100 text-slate-500",
}

export function StageReading({ reading, observe }: { reading: StageReadingData; observe?: boolean }) {
  const label = LABEL[reading.stage] ?? reading.stage
  return (
    <div className="min-w-0 space-y-1 text-[12px] text-slate-700">
      <p className="flex flex-wrap items-center gap-1.5">
        <span className="text-slate-400">Temperature:</span>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONE[reading.stage] ?? TONE.enquiry}`}>{label}</span>
        {observe && <span className="text-[11px] text-slate-400">(not applied)</span>}
      </p>
      {reading.reason && <p className="break-words text-[11.5px] leading-relaxed text-slate-500">{reading.reason}</p>}
      {reading.evidence.length > 0 && (
        <ul className="space-y-0.5">
          {reading.evidence.map((e) => (
            <li key={e} className="break-words text-[11px] italic text-slate-400">“{e}”</li>
          ))}
        </ul>
      )}
      {reading.proposed && (
        <p className="text-[11px] text-slate-400">
          The AI said {LABEL[reading.proposed as StageReadingData["stage"]] ?? reading.proposed}; lowered because the chat does not show enough yet.
        </p>
      )}
    </div>
  )
}
