"use client"

/**
 * The suggested next step (S6, lib/ai/next-step.ts), already checked in
 * code: one line, why, and a note when a follow-up needs an approved
 * template. Shared by the Inbox "AI notes" card and the lead page. Text only.
 */

export type NextStepData = {
  action: string
  text: string
  reason: string
  needsTemplate: boolean
  at: string
}

export function NextStepLine({ step, observe }: { step: NextStepData; observe?: boolean }) {
  return (
    <div className="min-w-0 space-y-0.5 text-[12px] text-slate-700">
      <p className="break-words">
        <span className="text-slate-400">Next step: </span>
        <span className="font-medium">{step.text}</span>
        {observe && <span className="text-[11px] text-slate-400"> (suggestion only)</span>}
      </p>
      {step.reason && <p className="break-words text-[11.5px] leading-relaxed text-slate-500">{step.reason}</p>}
    </div>
  )
}
