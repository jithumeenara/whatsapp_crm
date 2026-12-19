"use client"

/**
 * The knowledge half of the AI Quality page: what customers ask that the
 * knowledge base cannot answer (content gaps, one-click "Add a Q&A"),
 * Q&A drafted from good staff chats (approve, edit, dismiss), how each
 * topic is doing, entries nobody uses or that are about to expire, and
 * entries that disagree with each other.
 *
 * Shown to owner, admin and supervisor. For anybody else the data route
 * answers 403 and this renders nothing at all.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import {
  AlertTriangle, CalendarClock, CheckCircle2, FileQuestion, Flag, Loader2, Lightbulb, PackageOpen, Plus, Sparkles,
} from "lucide-react"
import { apiFetch, ApiError, errorText } from "@/lib/api-fetch"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import { EmptyState } from "@/components/ui/empty-state"
import { ErrorBanner } from "@/components/ui/error-banner"
import { ValidityCard } from "./validity-card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

interface Gap {
  label: string
  examples: string[]
  total: number
  answered: number
  weak: number
  handovers: number
  last_asked: string
  reasons: string[]
}
interface Health { label: string; total: number; resolution_rate: number; handover_rate: number }
interface Disagreement {
  a: { entryId: string; entryName: string; snippet: string }
  b: { entryId: string; entryName: string; snippet: string }
  differing: string[]
}
interface Insights {
  gaps: Gap[]
  health: Health[]
  unused: Array<{ id: string; name: string; kind: string }>
  expiring: Array<{ id: string; name: string; effective_until: string }>
  disagreements: Disagreement[]
  wrong_answer_flags: number
  unused_days: number
  expiring_days: number
}
interface Suggestion { id: string; question: string; answer: string; conversation_id: string | null; created_at: string; source?: string }

const pct = (n: number) => `${Math.round(n * 100)}%`

const REASON_LABEL: Record<string, string> = {
  low_confidence: "not sure enough",
  unsupported_details: "details not in the knowledge",
}

function Section({ title, hint, icon, children }: { title: string; hint?: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="flex items-center gap-2 text-[16px] font-bold text-slate-900">
          <span aria-hidden="true" className="text-slate-400">{icon}</span>
          {title}
        </h2>
        {hint && <span className="text-[12px] text-slate-500">{hint}</span>}
      </div>
      {children}
    </section>
  )
}

export function KnowledgeSections({ days }: { days: number }) {
  const [data, setData] = useState<Insights | null>(null)
  const [denied, setDenied] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError("")
    try {
      const res = await apiFetch(`/api/ai-knowledge/insights?days=${days}`, { cache: "no-store" })
      const body = (await res.json()) as Insights
      if (seq === loadSeq.current) setData(body)
    } catch (err) {
      if (seq !== loadSeq.current) return
      if (err instanceof ApiError && err.status === 403) { setDenied(true); return }
      console.error("[ai-quality] knowledge insights failed:", err)
      setError(errorText(err, "Could not load the knowledge figures."))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [days])

  useEffect(() => { void load() }, [load])

  if (denied) return null
  if (loading && !data) {
    return <div className="mt-8 flex items-center gap-2 text-[13px] text-slate-500" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading knowledge figures…</div>
  }
  if (error && !data) return <div className="mt-8"><ErrorBanner message={error} onRetry={() => void load()} /></div>
  if (!data) return null

  return (
    <>
      <GapInbox gaps={data.gaps} onChanged={load} />
      <Suggestions onChanged={load} />
      <ValidityCard onChanged={load} />
      <TopicHealth health={data.health} flags={data.wrong_answer_flags} />
      <EntryHealth data={data} />
      <Disagreements items={data.disagreements} />
    </>
  )
}

/* ------------------------------------------------------------------ */

function GapInbox({ gaps, onChanged }: { gaps: Gap[]; onChanged: () => void }) {
  const [adding, setAdding] = useState<Gap | null>(null)
  return (
    <Section
      title="Content gaps"
      hint="Questions the assistant answered weakly or passed to a person, grouped by topic"
      icon={<FileQuestion className="h-4 w-4" />}
    >
      {gaps.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
          <EmptyState
            icon={<CheckCircle2 />}
            title="No gaps found"
            description="Nothing in this period was answered weakly or handed over for lack of knowledge."
          />
        </div>
      ) : (
        <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.06)]">
          {gaps.map((g, i) => (
            <li key={`${g.label}-${i}`} className="flex flex-wrap items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="break-words text-[13.5px] font-medium text-slate-800">{g.label}</p>
                {g.examples.length > 0 && (
                  <p className="mt-0.5 break-words text-[12px] text-slate-500">Also asked: {g.examples.join(" · ")}</p>
                )}
                <p className="mt-1 text-[12px] tabular-nums text-slate-500">
                  Asked {g.total} time{g.total === 1 ? "" : "s"}
                  {g.handovers > 0 && ` · ${g.handovers} passed to a person`}
                  {g.weak > 0 && ` · ${g.weak} answered weakly`}
                  {g.reasons.length > 0 && ` · ${g.reasons.map((r) => REASON_LABEL[r] ?? r).join(", ")}`}
                </p>
              </div>
              <Button variant="outline" size="sm" className="min-h-9" onClick={() => setAdding(g)}>
                <Plus aria-hidden="true" /> Add a Q&amp;A
              </Button>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <QaDialog
          title="Add a Q&A"
          description="The assistant will use this answer for questions like this one. Check the wording before saving."
          initialQuestion={adding.label}
          initialAnswer=""
          saveLabel="Add Q&A"
          onClose={() => setAdding(null)}
          onSave={async (question, answer) => {
            await apiFetch("/api/ai-knowledge/insights/qa", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ question, answer }),
            })
            toast.success("Q&A added. The assistant learns it within a minute.")
            setAdding(null)
            onChanged()
          }}
        />
      )}
    </Section>
  )
}

/** A small form dialog used for adding a gap's Q&A and for editing a suggestion. */
function QaDialog({
  title, description, initialQuestion, initialAnswer, saveLabel, onClose, onSave,
}: {
  title: string
  description: string
  initialQuestion: string
  initialAnswer: string
  saveLabel: string
  onClose: () => void
  onSave: (question: string, answer: string) => Promise<void>
}) {
  const [question, setQuestion] = useState(initialQuestion)
  const [answer, setAnswer] = useState(initialAnswer)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const locked = useRef(false)

  async function submit() {
    if (locked.current) return
    if (!question.trim() || !answer.trim()) { setError("A Q&A needs both a question and an answer."); return }
    locked.current = true
    setBusy(true)
    setError("")
    try {
      await onSave(question.trim(), answer.trim())
    } catch (err) {
      console.error("[ai-quality] save Q&A failed:", err)
      setError(errorText(err, "Could not save that."))
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(v) => { if (!v && !busy) onClose() }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="qa-question" className="text-[12.5px] font-medium text-slate-700">Question</label>
            <Input id="qa-question" autoComplete="off" value={question} maxLength={1000} onChange={(e) => setQuestion(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="qa-answer" className="text-[12.5px] font-medium text-slate-700">Answer</label>
            <Textarea id="qa-answer" autoComplete="off" rows={6} value={answer} maxLength={5000} onChange={(e) => setAnswer(e.target.value)} placeholder="What the assistant should say" />
          </div>
          {error && <ErrorBanner message={error} />}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>
            {busy && <Loader2 className="animate-spin" aria-hidden="true" />} {saveLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ------------------------------------------------------------------ */

function Suggestions({ onChanged }: { onChanged: () => void }) {
  const [items, setItems] = useState<Suggestion[] | null>(null)
  const [error, setError] = useState("")
  const [finding, setFinding] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [editing, setEditing] = useState<Suggestion | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch("/api/ai-knowledge/insights/suggestions", { cache: "no-store" })
      const body = (await res.json()) as { suggestions: Suggestion[] }
      if (seq === loadSeq.current) setItems(body.suggestions ?? [])
    } catch (err) {
      console.error("[ai-quality] suggestions failed:", err)
      if (seq === loadSeq.current) { setError(errorText(err, "Could not load the suggestions.")); setItems([]) }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function find() {
    if (finding) return
    setFinding(true)
    setError("")
    try {
      const res = await apiFetch("/api/ai-knowledge/insights/suggestions", { method: "POST" })
      const body = (await res.json()) as { created: number; searched: number }
      toast.success(
        body.searched === 0 ? "No finished staff chats to look at yet."
          : body.created === 0 ? `Looked at ${body.searched} chat${body.searched === 1 ? "" : "s"}. Nothing general enough to suggest.`
          : `${body.created} suggestion${body.created === 1 ? "" : "s"} ready to review.`,
      )
      await load()
    } catch (err) {
      console.error("[ai-quality] find suggestions failed:", err)
      setError(errorText(err, "Could not look for suggestions."))
    } finally {
      setFinding(false)
    }
  }

  async function decide(s: Suggestion, action: "approve" | "dismiss", edited?: { question: string; answer: string }) {
    if (busyId) return
    setBusyId(s.id)
    try {
      await apiFetch(`/api/ai-knowledge/insights/suggestions/${s.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...(edited ?? {}) }),
      })
      setItems((cur) => (cur ?? []).filter((x) => x.id !== s.id))
      toast.success(action === "approve" ? "Q&A added" : "Dismissed")
      if (action === "approve") onChanged()
    } catch (err) {
      console.error("[ai-quality] decide failed:", err)
      toast.error(errorText(err, "Could not save that."))
      throw err
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Section
      title="Q&A drafted from your team's chats"
      hint="Names, phone numbers and personal amounts are removed before the AI reads anything"
      icon={<Sparkles className="h-4 w-4" />}
    >
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Button variant="outline" className="min-h-9" onClick={find} disabled={finding}>
          {finding ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Sparkles aria-hidden="true" />} Find suggestions
        </Button>
        <span className="text-[12px] text-slate-500">Reads up to 12 finished chats your team answered. Uses a little of your AI budget.</span>
      </div>
      {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
      {items === null ? (
        <div className="flex items-center gap-2 text-[13px] text-slate-500" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…</div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
          <EmptyState icon={<Lightbulb />} title="No suggestions waiting" description="Press Find suggestions to draft Q&A from chats your team answered well." />
        </div>
      ) : (
        <ul className="space-y-3">
          {items.map((s) => (
            <li key={s.id} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-[0_1px_4px_rgba(0,0,0,0.06)]">
              {s.source === "owner_answer" && <span className="mb-2 inline-block rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">Owner&apos;s answer</span>}
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Question</p>
              <p className="break-words text-[13.5px] font-medium text-slate-800">{s.question}</p>
              <p className="mt-2 text-[11px] font-medium uppercase tracking-wide text-slate-400">Answer</p>
              <p className="whitespace-pre-wrap break-words text-[13px] text-slate-700">{s.answer}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button className="min-h-9" onClick={() => void decide(s, "approve").catch(() => {})} disabled={!!busyId}>
                  {busyId === s.id && <Loader2 className="animate-spin" aria-hidden="true" />} Approve
                </Button>
                <Button variant="outline" className="min-h-9" onClick={() => setEditing(s)} disabled={!!busyId}>Edit</Button>
                <Button variant="ghost" className="min-h-9" onClick={() => void decide(s, "dismiss").catch(() => {})} disabled={!!busyId}>Dismiss</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <QaDialog
          title="Edit, then approve"
          description="Fix anything that is not right. Approving adds it to the knowledge base."
          initialQuestion={editing.question}
          initialAnswer={editing.answer}
          saveLabel="Approve"
          onClose={() => setEditing(null)}
          onSave={async (question, answer) => {
            await decide(editing, "approve", { question, answer })
            setEditing(null)
          }}
        />
      )}
    </Section>
  )
}

/* ------------------------------------------------------------------ */

function TopicHealth({ health, flags }: { health: Health[]; flags: number }) {
  return (
    <Section
      title="Knowledge health by topic"
      hint={`${flags} ${flags === 1 ? "reply" : "replies"} flagged as wrong in this period`}
      icon={<Flag className="h-4 w-4" />}
    >
      {health.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
          <EmptyState title="Not enough questions yet" description="A topic shows here once it has been asked at least twice." />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-slate-100 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.06)]">
          <table className="w-full min-w-[420px] text-[13px]">
            <thead>
              <tr className="border-b border-slate-100 text-[11.5px] uppercase tracking-wide text-slate-400">
                <th scope="col" className="px-4 py-3 text-left font-semibold">Topic</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Asked</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Answered</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Passed on</th>
              </tr>
            </thead>
            <tbody>
              {health.map((h, i) => (
                <tr key={`${h.label}-${i}`} className="border-b border-slate-50 last:border-0">
                  <td className="max-w-[260px] break-words px-4 py-2.5 text-slate-800">{h.label}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{h.total}</td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-900">{pct(h.resolution_rate)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{pct(h.handover_rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}

function EntryHealth({ data }: { data: Insights }) {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Section title="Expiring soon" hint={`Ending within ${data.expiring_days} days`} icon={<CalendarClock className="h-4 w-4" />}>
        {data.expiring.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
            <EmptyState title="Nothing expiring" description="No entry has an end date in the next two weeks." />
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-100 bg-white">
            {data.expiring.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]">
                <span className="min-w-0 break-words text-slate-800">{e.name}</span>
                <span className="shrink-0 tabular-nums text-amber-700">{new Date(e.effective_until).toLocaleDateString()}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Never used" hint={`Not quoted in the last ${data.unused_days} days`} icon={<PackageOpen className="h-4 w-4" />}>
        {data.unused.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
            <EmptyState title="Every entry is being used" description="Entries added in the last month are not counted yet." />
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-100 bg-white">
            {data.unused.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]">
                <span className="min-w-0 break-words text-slate-800">{e.name}</span>
                <span className="shrink-0 text-[11.5px] uppercase text-slate-400">{e.kind}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}

function Disagreements({ items }: { items: Disagreement[] }) {
  return (
    <Section title="Check these: they disagree" hint="Same question, different numbers or dates" icon={<AlertTriangle className="h-4 w-4" />}>
      {items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
          <EmptyState icon={<CheckCircle2 />} title="No disagreements found" description="No two entries answer the same question with different figures." />
        </div>
      ) : (
        <ul className="space-y-3">
          {items.map((d, i) => (
            <li key={i} className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
              <p className="text-[12px] font-semibold text-amber-900">Differing figures: {d.differing.join(", ")}</p>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                {[d.a, d.b].map((side, j) => (
                  <div key={j} className="min-w-0 rounded-lg bg-white p-3 ring-1 ring-amber-100">
                    <p className="break-words text-[12.5px] font-semibold text-slate-800">{side.entryName}</p>
                    <p className="mt-1 break-words text-[12px] text-slate-600">{side.snippet}</p>
                  </div>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}
