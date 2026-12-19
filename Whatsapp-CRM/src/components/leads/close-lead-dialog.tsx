'use client'

import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Loader2, Trophy, ThumbsDown, Sparkles } from 'lucide-react'
import { optionText } from '@/lib/leads/label-icon'

function cn(...c: (string | boolean | undefined | null)[]) { return c.filter(Boolean).join(' ') }

interface PipelineStageLite { id: string; name: string; stage_type: string; color: string }
interface PipelineLite { id: string; name: string; stages: PipelineStageLite[] }
interface ReasonLite { icon: string; label: string }

export interface CloseLeadResult {
  outcome: 'won' | 'lost'
  remarks: string
  /** The reason picked from the business's list, when one was. */
  reasonKey?: string
  /** The Deal's amount, when added to a pipeline. */
  dealValue?: number
  pipelineId?: string
  stageId?: string
  /** Only meaningful when pipelineId/stageId are set — the Deal's own
   *  name, editable here instead of silently reusing the lead's title. */
  dealTitle?: string
}

interface CloseLeadDialogProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  onConfirm: (result: CloseLeadResult) => Promise<void>
  /** Seeds the Deal Name field when "Add to Pipeline" is turned on. */
  leadTitle?: string
  /** Whose lead this is. Used to find the assistant's outstanding
   *  judgement about this person, so it can be corrected here — see the
   *  note on the block below. */
  contactId?: string | null
}

export function CloseLeadDialog({ open, onOpenChange, onConfirm, leadTitle, contactId }: CloseLeadDialogProps) {
  // No default: a preselected Won was confirmed by people who meant Lost,
  // and every such click is a false win in the reports.
  const [outcome, setOutcome] = useState<'won' | 'lost' | null>(null)
  const [dealValue, setDealValue] = useState('')
  const [reason, setReason] = useState('')
  const [reasons, setReasons] = useState<ReasonLite[]>([])
  const [remarks, setRemarks] = useState('')
  const [saving, setSaving] = useState(false)

  const [addToPipeline, setAddToPipeline] = useState(false)
  const [pipelines, setPipelines] = useState<PipelineLite[]>([])
  const [pipelineId, setPipelineId] = useState('')
  const [stageId, setStageId] = useState('')
  const [dealTitle, setDealTitle] = useState('')

  /**
   * The assistant's own verdict on this person, if it has one nobody
   * has answered yet.
   *
   * ── Why the question is asked here ─────────────────────────────────
   *
   * Closing a lead is the first moment anybody actually knows what it
   * was. When the message arrived the assistant was guessing and so was
   * the agent; by the time it closes, somebody has spoken to them. That
   * is a far better answer than the one available on the review tab,
   * and it costs one click on a screen that is already open.
   *
   * ── Why it is not "true lead / false lead" ─────────────────────────
   *
   * Because that conflates two different questions. A genuine enquiry
   * that chose a competitor is a real lead that was lost — and half the
   * agents asked "true or false?" would answer false, because it did
   * not buy. That would teach the assistant that enquiries which do not
   * convert are not enquiries, and it would start dismissing real ones.
   *
   * Won or lost is already captured above. This asks the other
   * question, and only that one.
   */
  const [judgementId, setJudgementId] = useState<string | null>(null)
  const [judgementSaidLead, setJudgementSaidLead] = useState<boolean | null>(null)
  const [reallyEnquiry, setReallyEnquiry] = useState<boolean | null>(null)

  useEffect(() => {
    if (!open) return
    setOutcome(null)
    setDealValue('')
    setReason('')
    setRemarks('')
    setAddToPipeline(false)
    setPipelineId('')
    setStageId('')
    setDealTitle(leadTitle ?? '')
    setJudgementId(null)
    setJudgementSaidLead(null)
    setReallyEnquiry(null)
    if (contactId) {
      fetch(`/api/judgements?scope=open&contact_id=${encodeURIComponent(contactId)}&limit=1`)
        .then((r) => r.json())
        .then((d) => {
          const first = Array.isArray(d.judgements) ? d.judgements[0] : null
          if (!first) return
          setJudgementId(first.id)
          setJudgementSaidLead(first.is_lead === true)
        })
        .catch(() => {})
    }
    fetch('/api/pipelines')
      .then((r) => r.json())
      .then((d) => setPipelines(Array.isArray(d.pipelines) ? d.pipelines : []))
      .catch(() => {})
    // Admin-configurable list (Settings → Leads → Close Enquiry Reasons)
    fetch('/api/leads/settings')
      .then((r) => r.json())
      .then((d) => setReasons(Array.isArray(d.close_enquiry_reasons) ? d.close_enquiry_reasons : []))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps -- leadTitle is a seed value, re-running on its every change would clobber in-progress edits
  }, [open])

  // Picking a reason seeds the remarks field (still freely editable) so
  // agents get a consistent starting point instead of typing from scratch.
  function selectReason(label: string) {
    setReason(label)
    if (!remarks.trim()) setRemarks(label)
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId)

  useEffect(() => {
    if (!selectedPipeline) return
    const match = selectedPipeline.stages.find((s) => s.stage_type === outcome)
    setStageId(match?.id ?? selectedPipeline.stages[0]?.id ?? '')
  }, [selectedPipeline, outcome])

  // Empty is allowed (the report then says the amount is missing); a
  // typed amount must be a real, non-negative number.
  const parsedValue = dealValue.trim() === '' ? undefined : Number(dealValue.replace(/,/g, ''))
  const valueInvalid = parsedValue !== undefined && (!Number.isFinite(parsedValue) || parsedValue < 0 || parsedValue > 9_999_999_999)
  const canConfirm = outcome !== null && !!remarks.trim() && !valueInvalid &&
    !(addToPipeline && (!pipelineId || !stageId || !dealTitle.trim()))

  const handleConfirm = async () => {
    if (!canConfirm || outcome === null) return
    setSaving(true)
    try {
      await onConfirm({
        outcome,
        remarks: remarks.trim(),
        reasonKey: reason || undefined,
        dealValue: addToPipeline ? parsedValue : undefined,
        pipelineId: addToPipeline ? pipelineId : undefined,
        stageId: addToPipeline ? stageId : undefined,
        dealTitle: addToPipeline ? dealTitle.trim() : undefined,
      })
      // After the close, and never allowed to block it. Somebody
      // closing a lead has finished a piece of work; a failing side
      // note must not make it look like it did not save.
      if (judgementId && reallyEnquiry !== null) {
        void fetch(`/api/judgements/${judgementId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            verdict: reallyEnquiry === judgementSaidLead ? 'agreed' : 'corrected',
            is_lead: reallyEnquiry,
          }),
        }).catch(() => {})
      }
      onOpenChange(false)
    } catch (err) {
      // The page already said why; the dialog stays open with what was typed.
      console.warn('[close lead] not closed:', err)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg bg-white p-0 overflow-hidden rounded-3xl gap-0">
        <DialogHeader
          className={cn(
            "px-6 pt-6 pb-5 transition-colors",
            outcome === "won" ? "bg-gradient-to-br from-emerald-50 to-white" : outcome === "lost" ? "bg-gradient-to-br from-rose-50 to-white" : "bg-white",
          )}
        >
          <DialogTitle className="flex items-center gap-2 text-[17px] font-bold text-slate-800">
            <Sparkles className={cn("h-4 w-4", outcome === "won" ? "text-emerald-500" : outcome === "lost" ? "text-rose-500" : "text-slate-400")} />
            Close enquiry
          </DialogTitle>
          <p className="text-[12px] text-slate-400 mt-0.5">Choose won or lost, then record why.</p>
        </DialogHeader>

        <div className="px-6 pb-6 pt-1 space-y-5">
          {/* Won / Lost */}
          <div className="grid grid-cols-2 gap-3">
            <button type="button" onClick={() => setOutcome('won')}
              className={cn(
                "flex flex-col items-center gap-2 rounded-2xl border-2 py-4 transition-all",
                outcome === 'won'
                  ? "border-emerald-500 bg-emerald-50 shadow-[0_0_0_4px_rgba(16,185,129,0.12)]"
                  : "border-slate-100 bg-white hover:border-emerald-200 hover:bg-emerald-50/40",
              )}>
              <div className={cn("flex h-11 w-11 items-center justify-center rounded-2xl", outcome === "won" ? "bg-emerald-500 text-white" : "bg-emerald-50 text-emerald-500")}>
                <Trophy className="h-5 w-5" />
              </div>
              <span className={cn("text-[13px] font-bold", outcome === "won" ? "text-emerald-700" : "text-slate-600")}>Won</span>
            </button>
            <button type="button" onClick={() => setOutcome('lost')}
              className={cn(
                "flex flex-col items-center gap-2 rounded-2xl border-2 py-4 transition-all",
                outcome === 'lost'
                  ? "border-rose-500 bg-rose-50 shadow-[0_0_0_4px_rgba(244,63,94,0.12)]"
                  : "border-slate-100 bg-white hover:border-rose-200 hover:bg-rose-50/40",
              )}>
              <div className={cn("flex h-11 w-11 items-center justify-center rounded-2xl", outcome === "lost" ? "bg-rose-500 text-white" : "bg-rose-50 text-rose-500")}>
                <ThumbsDown className="h-5 w-5" />
              </div>
              <span className={cn("text-[13px] font-bold", outcome === "lost" ? "text-rose-700" : "text-slate-600")}>Lost</span>
            </button>
          </div>

          {reasons.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Reason</label>
              <select value={reason} onChange={(e) => selectReason(e.target.value)}
                className="w-full h-10 rounded-xl border border-slate-200 bg-slate-50 px-3 text-[13px] text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-100 focus:border-indigo-400">
                <option value="">Select a reason…</option>
                {reasons.map((r) => <option key={r.label} value={r.label}>{optionText(r)}</option>)}
              </select>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
              {outcome === 'won' ? 'Closing notes' : outcome === 'lost' ? 'Reason for losing' : 'Notes'} <span className="text-rose-500">*</span>
            </label>
            <textarea autoComplete="off"
              className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-[13px] text-slate-800 min-h-[90px] resize-none focus:outline-none focus:ring-2 focus:ring-indigo-100 focus:border-indigo-400"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder={outcome === 'won' ? 'What closed this deal…' : outcome === 'lost' ? 'Why this enquiry is being lost…' : 'Choose won or lost first…'}
              autoFocus
            />
          </div>

          {/* Add to Pipeline */}
          <div className="rounded-2xl border border-slate-100 bg-slate-50/60 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-semibold text-slate-700">Add to pipeline</span>
              <button type="button" role="switch" aria-checked={addToPipeline}
                onClick={() => setAddToPipeline((v) => !v)}
                className={cn(
                  "relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors",
                  addToPipeline ? "bg-indigo-600" : "bg-slate-200",
                )}>
                <span className={cn(
                  "pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform",
                  addToPipeline ? "translate-x-4" : "translate-x-0",
                )} />
              </button>
            </div>
            {addToPipeline && (
              <div className="space-y-2">
                <input autoComplete="off"
                  type="text"
                  value={dealTitle}
                  onChange={(e) => setDealTitle(e.target.value)}
                  placeholder="Deal name…"
                  className="h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                />
                <input autoComplete="off"
                  type="text"
                  inputMode="decimal"
                  aria-label="Deal amount"
                  aria-invalid={valueInvalid}
                  value={dealValue}
                  onChange={(e) => setDealValue(e.target.value)}
                  placeholder="Amount (optional)"
                  className={cn(
                    "h-10 w-full rounded-xl border bg-white px-3 text-[13px] tabular-nums text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-100",
                    valueInvalid ? "border-rose-300" : "border-slate-200",
                  )}
                />
                {valueInvalid && <p role="alert" className="text-[11.5px] text-rose-600">Enter the amount as a number, for example 45000.</p>}
                <div className="grid grid-cols-2 gap-2">
                  <select value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}
                    className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-100">
                    <option value="">Select pipeline…</option>
                    {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <select value={stageId} onChange={(e) => setStageId(e.target.value)} disabled={!selectedPipeline}
                    className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:opacity-50">
                    <option value="">Select stage…</option>
                    {selectedPipeline?.stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Optional on purpose. Forced wrap-up codes get answered
              with whatever is nearest the cursor, and a poisoned
              measurement is worse than a missing one. */}
          {judgementId && (
            <div className="mt-3 rounded-2xl border border-violet-100 bg-violet-50/40 p-3.5">
              <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-700">
                <Sparkles className="h-3.5 w-3.5 text-violet-500" />
                Was this ever a real enquiry?
              </p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                Not whether it was won — that is above. Whether this person was a genuine
                enquiry at all. The assistant said{' '}
                <span className="font-medium text-slate-600">
                  {judgementSaidLead ? 'yes' : 'no'}
                </span>
                .
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {[
                  { value: true, label: 'Yes, a real enquiry' },
                  { value: false, label: 'No, it was not' },
                ].map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    onClick={() =>
                      setReallyEnquiry((cur) => (cur === opt.value ? null : opt.value))
                    }
                    className={cn(
                      'rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors',
                      reallyEnquiry === opt.value
                        ? 'bg-violet-600 text-white'
                        : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50',
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
                <span className="self-center text-[11px] text-slate-400">
                  or skip — it is not required
                </span>
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => onOpenChange(false)} disabled={saving}
              className="h-10 px-4 rounded-xl text-[13px] font-semibold text-slate-500 hover:bg-slate-100 disabled:opacity-50">
              Cancel
            </button>
            <button type="button" onClick={handleConfirm}
              disabled={saving || !canConfirm}
              className={cn(
                "h-10 px-5 rounded-xl text-[13px] font-bold text-white flex items-center gap-2 disabled:opacity-50 transition-colors",
                outcome === "won" ? "bg-emerald-500 hover:bg-emerald-600" : outcome === "lost" ? "bg-rose-500 hover:bg-rose-600" : "bg-slate-400",
              )}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Confirm close
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
