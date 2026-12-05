"use client"

/**
 * Comments settings (admin+): moderation rules, saved replies, the reply
 * target, AI read and keyboard shortcuts. A new rule always starts in
 * "Observe" — it records what it would do; switch it to "Act" after a week.
 */

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Trash2, Plus, Eye, Zap, X, AlertTriangle, UserPlus } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

interface Rule {
  id: string; name: string; enabled: boolean; mode: "observe" | "act"
  conditions: Record<string, unknown>; actions: Record<string, unknown>; runs_7d?: number; observed_7d?: number
  matched_7d?: number; failed_7d?: number; recent?: RecentRun[]
}
interface RecentRun { at: string; action: string; observed: boolean; ok: boolean; who: string | null; text: string; channel: string; has_contact: boolean }
interface SavedReply { id: string; title: string; body: string; personal: boolean }
interface Settings { sla_minutes: number; ai_read: boolean; shortcuts: boolean }

const ACTION_WORD: Record<string, string> = { hide: "hide", done: "mark done", label: "label", assign: "assign", reply: "public reply", dm: "private message", lead: "make lead", ai_public: "AI public reply", ai_private: "AI private message", wa_bridge: "WhatsApp offer" }
const usesAi = (r: Pick<Rule, "conditions">) => (Array.isArray(r.conditions.intents) && r.conditions.intents.length > 0) || (Array.isArray(r.conditions.sentiments) && r.conditions.sentiments.length > 0)
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`
}

const TEMPLATES: Array<{ name: string; conditions: Record<string, unknown>; actions: Record<string, unknown> }> = [
  { name: "Scam and crypto links", conditions: { has_link: true, keywords: ["crypto", "bitcoin", "earn money", "investment", "forex", "loan approved"], match: "contains" }, actions: { hide: true } },
  { name: "Abuse", conditions: { intents: ["abuse"], min_confidence: 0.75 }, actions: { hide: true, label: "abuse" } },
  { name: "AI answers questions (checked)", conditions: { intents: ["question", "price", "registration"], min_confidence: 0.6 }, actions: { ai_reply: { public: true, private: true } } },
  { name: "Interested comments → lead", conditions: { intents: ["price", "registration"], min_confidence: 0.6 }, actions: { dm: "Hi! Thanks for asking — sharing the details with you here 📩", lead: true, label: "lead" } },
  { name: "Interested comments → WhatsApp", conditions: { intents: ["price", "registration"], min_confidence: 0.6 }, actions: { dm: "Hi! Thanks for asking — happy to share the details.", wa_bridge: true, lead: true, label: "lead" } },
  { name: "Price question → private message", conditions: { intents: ["price"], min_confidence: 0.6 }, actions: { dm: "Hi! Sending you the fee details here 📩", reply: ["Sent you a message 📩", "ഞങ്ങൾ നിങ്ങൾക്ക് മെസ്സേജ് അയച്ചിട്ടുണ്ട് 📩"] } },
]

function describe(r: Rule): string {
  const c = r.conditions, a = r.actions
  const when: string[] = []
  if (Array.isArray(c.keywords) && c.keywords.length) when.push(`words: ${(c.keywords as string[]).slice(0, 3).join(", ")}${(c.keywords as string[]).length > 3 ? "…" : ""}`)
  if (c.has_link) when.push("has a link")
  if (c.has_phone) when.push("has a phone number")
  if (Array.isArray(c.intents) && c.intents.length) when.push(`AI: ${(c.intents as string[]).join(", ")}`)
  if (Array.isArray(c.sentiments) && c.sentiments.length) when.push(`AI: ${(c.sentiments as string[]).join(", ")}`)
  if (c.channel) when.push(String(c.channel))
  if (c.ads === "only") when.push("ads only")
  if (c.first_comment) when.push("first comment")
  const then: string[] = []
  if (a.hide) then.push("hide")
  if (a.done) then.push("mark done")
  if (a.label) then.push(`label “${a.label}”`)
  if (Array.isArray(a.reply) && a.reply.length) then.push("public reply")
  if (a.dm) then.push("private message")
  if (a.assign_to) then.push("assign")
  if (a.lead) then.push("make lead")
  if (a.wa_bridge) then.push("offer WhatsApp")
  const ai = a.ai_reply as { public?: boolean; private?: boolean } | undefined
  if (ai?.public || ai?.private) then.push(`AI ${[ai.public && "public reply", ai.private && "private message"].filter(Boolean).join(" + ")} (only when nothing was blocked)`)
  return `When ${when.join(" and ") || "—"} → ${then.join(", ") || "—"}`
}

export function CommentsSettings({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<"rules" | "replies" | "general">("rules")
  const [rules, setRules] = useState<Rule[] | null>(null)
  const [replies, setReplies] = useState<SavedReply[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState<Rule | null>(null)
  // New rule form
  const [name, setName] = useState("")
  const [keywords, setKeywords] = useState("")
  const [hasLink, setHasLink] = useState(false)
  const [intent, setIntent] = useState("")
  const [actHide, setActHide] = useState(false)
  const [actReply, setActReply] = useState("")
  const [actDm, setActDm] = useState("")
  const [actLabel, setActLabel] = useState("")
  const [actLead, setActLead] = useState(false)
  const [actWa, setActWa] = useState(false)
  const [actAiPublic, setActAiPublic] = useState(false)
  const [actAiPrivate, setActAiPrivate] = useState(false)
  const [comments7d, setComments7d] = useState(0)
  // New saved reply
  const [rTitle, setRTitle] = useState("")
  const [rBody, setRBody] = useState("")

  const load = useCallback(async () => {
    try {
      const [r, s, g] = await Promise.all([
        apiFetch("/api/social/comments/rules").then((x) => x.json()),
        apiFetch("/api/social/comments/saved-replies").then((x) => x.json()),
        apiFetch("/api/social/comments/settings").then((x) => x.json()),
      ])
      setRules(Array.isArray(r.rules) ? r.rules : [])
      setComments7d(typeof r.comments_7d === "number" ? r.comments_7d : 0)
      setReplies(Array.isArray(s.replies) ? s.replies : [])
      setSettings(g as Settings)
    } catch (err) {
      console.error("[comments-settings] load failed:", err)
      toast.error(errorText(err, "Could not load comment settings."))
      setRules([])
    }
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  async function call(fn: () => Promise<unknown>, ok: string) {
    if (busy) return
    setBusy(true)
    try { await fn(); toast.success(ok); await load() } catch (err) { console.error("[comments-settings]", err); toast.error(errorText(err, "That did not work.")) } finally { setBusy(false) }
  }
  const body = (b: unknown, method = "POST"): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })

  function addRule(t?: (typeof TEMPLATES)[number]) {
    const payload = t ?? {
      name,
      conditions: {
        ...(keywords.trim() ? { keywords: keywords.split(",").map((k) => k.trim()).filter(Boolean), match: "contains" } : {}),
        ...(hasLink ? { has_link: true } : {}),
        ...(intent ? { intents: [intent] } : {}),
      },
      actions: {
        ...(actHide ? { hide: true } : {}),
        ...(actReply.trim() ? { reply: actReply.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 3) } : {}),
        ...(actDm.trim() ? { dm: actDm.trim() } : {}),
        ...(actLabel.trim() ? { label: actLabel.trim() } : {}),
        ...(actLead ? { lead: true } : {}),
        ...(actWa ? { wa_bridge: true } : {}),
        ...(actAiPublic || actAiPrivate ? { ai_reply: { ...(actAiPublic ? { public: true } : {}), ...(actAiPrivate ? { private: true } : {}) } } : {}),
      },
    }
    void call(async () => {
      await apiFetch("/api/social/comments/rules", body(payload))
      setName(""); setKeywords(""); setHasLink(false); setIntent(""); setActHide(false); setActReply(""); setActDm(""); setActLabel(""); setActLead(false); setActWa(false); setActAiPublic(false); setActAiPrivate(false)
    }, "Rule added — it observes first.")
  }

  const tabs = [["rules", "Rules"], ["replies", "Saved replies"], ["general", "Reply target & AI"]] as const

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="cs-title" className="fixed inset-0 z-50 flex items-stretch justify-end bg-black/30" onClick={onClose}>
      <div className="flex h-full w-full max-w-xl flex-col bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-slate-200 px-5 py-4">
          <h2 id="cs-title" className="text-[15px] font-semibold text-slate-900">Comment settings</h2>
          <Button variant="ghost" size="icon-sm" className="ml-auto" onClick={onClose} aria-label="Close"><X className="h-4 w-4" aria-hidden="true" /></Button>
        </div>
        <div role="tablist" aria-label="Settings" className="flex gap-1 border-b border-slate-100 px-4 pt-2">
          {tabs.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
              className={`border-b-2 px-3 py-2 text-[12.5px] font-semibold ${tab === k ? "border-indigo-500 text-slate-900" : "border-transparent text-slate-500"}`}>{label}</button>
          ))}
        </div>

        <div className="scroll-styled min-h-0 flex-1 overflow-y-auto p-5">
          {tab === "rules" && (
            <div className="space-y-4">
              <p className="text-[12px] leading-relaxed text-slate-500">A rule acts on each new comment that meets all its conditions. New rules <strong>observe</strong> first (they only record what they would do); switch one to <strong>Act</strong> once its results look right. Rules never delete, and anything they hide can be undone from the Hidden tab.</p>
              {rules === null ? <p className="text-[12px] text-slate-400">Loading…</p> : rules.length === 0 ? <p className="text-[12px] text-slate-500">No rules yet. Start from a template below.</p> : (
                <ul className="space-y-2">
                  {rules.map((r) => (
                    <li key={r.id} className="rounded-xl border border-slate-200 p-3">
                      <div className="flex items-center gap-2">
                        <p className="min-w-0 flex-1 truncate text-[13px] font-semibold text-slate-800">{r.name}</p>
                        <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${r.mode === "act" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>{r.mode === "act" ? "Acting" : "Observing"}</span>
                        <Switch checked={r.enabled} aria-label={`Rule ${r.name} on`} onCheckedChange={(v) => void call(() => apiFetch(`/api/social/comments/rules?id=${r.id}`, body({ ...r, enabled: v }, "PATCH")), v ? "Rule on." : "Rule off.")} />
                      </div>
                      <p className="mt-1 text-[11.5px] text-slate-500">{describe(r)}</p>
                      {usesAi(r) && settings && !settings.ai_read && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900" role="status">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1">This rule uses the AI reading, but AI read is off — it can never match.</span>
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void call(() => apiFetch("/api/social/comments/settings", body({ ai_read: true }, "PUT")), "AI read on.")}>Turn on AI read</Button>
                        </div>
                      )}
                      {r.mode === "observe" && (
                        <p className="mt-1.5 text-[11.5px] text-amber-800">Observing: it only records what it would do and changes nothing. Choose “Start acting” when the matches below look right.</p>
                      )}
                      {r.actions.lead === true && !r.actions.dm && (
                        <p className="mt-1.5 text-[11.5px] text-slate-600">Only people who have already messaged you can become leads. Add a private message to this rule to reach the others.</p>
                      )}
                      <p className="mt-1.5 text-[11px] text-slate-500 tabular-nums">
                        This week: matched {r.matched_7d ?? 0} of {comments7d} new comment{comments7d === 1 ? "" : "s"}
                        {(r.failed_7d ?? 0) > 0 && <span className="text-rose-700"> · {r.failed_7d} could not be done</span>}
                      </p>
                      {(r.matched_7d ?? 0) === 0 && comments7d > 0 && Array.isArray(r.conditions.keywords) && r.conditions.keywords.length > 0 && (
                        <p className="mt-1 text-[11px] text-slate-500">Nothing matched yet. Try shorter words, and add the Malayalam and Manglish spellings people really type (fees, ഫീസ്, fee ethra).</p>
                      )}
                      {Array.isArray(r.recent) && r.recent.length > 0 && (
                        <details className="mt-1.5">
                          <summary className="cursor-pointer text-[11.5px] font-semibold text-indigo-700">{r.mode === "act" ? "What it did lately" : "What it would have done"}</summary>
                          <ul className="mt-1.5 space-y-1.5">
                            {r.recent.map((x) => (
                              <li key={`${x.at}-${x.action}`} className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11.5px]">
                                <p className="flex flex-wrap items-center gap-x-1.5 text-slate-700">
                                  <span className="break-all font-semibold">{x.who ?? "Someone"}</span>
                                  <span className="text-slate-500">· {ago(x.at)}</span>
                                  <span className={x.observed ? "text-amber-800" : x.ok ? "text-emerald-700" : "text-rose-700"}>
                                    · {x.observed ? `would ${ACTION_WORD[x.action] ?? x.action}` : x.ok ? ACTION_WORD[x.action] ?? x.action : `${ACTION_WORD[x.action] ?? x.action} failed`}
                                  </span>
                                  {x.action === "lead" && !x.has_contact && !r.actions.dm && <span className="text-slate-500">· not a contact yet</span>}
                                </p>
                                {x.text && <p className="mt-0.5 line-clamp-2 break-words text-slate-600">{x.text}</p>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                      <div className="mt-2 flex gap-1.5">
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void call(() => apiFetch(`/api/social/comments/rules?id=${r.id}`, body({ ...r, mode: r.mode === "act" ? "observe" : "act" }, "PATCH")), r.mode === "act" ? "Rule back to observing." : "Rule now acts.")}>
                          {r.mode === "act" ? <><Eye className="h-3.5 w-3.5" aria-hidden="true" />Observe only</> : <><Zap className="h-3.5 w-3.5" aria-hidden="true" />Start acting</>}
                        </Button>
                        <Button size="sm" variant="ghost" className="text-rose-700" onClick={() => setDeleting(r)}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />Remove</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Templates</p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {TEMPLATES.map((t) => <Button key={t.name} size="sm" variant="outline" disabled={busy} onClick={() => addRule(t)}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{t.name}</Button>)}
                </div>
              </div>
              <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3">
                <legend className="px-1 text-[12px] font-semibold text-slate-700">New rule</legend>
                <label className="block text-[12px] text-slate-600">Name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]" /></label>
                <label className="block text-[12px] text-slate-600">Words (comma between; Malayalam and Manglish too)<input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="fees, ഫീസ്, fee ethra" className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]" /></label>
                <label className="flex items-center gap-2 text-[12px] text-slate-600"><input type="checkbox" checked={hasLink} onChange={(e) => setHasLink(e.target.checked)} />Has a link</label>
                <label className="block text-[12px] text-slate-600">AI reading{settings && !settings.ai_read && <span className="text-amber-800"> — AI read is off; turn it on under “Reply target &amp; AI”</span>}
                  <select value={intent} onChange={(e) => setIntent(e.target.value)} className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]">
                    <option value="">Any</option>{["question", "price", "registration", "complaint", "praise", "spam", "abuse"].map((i) => <option key={i} value={i}>{i}</option>)}
                  </select>
                </label>
                <p className="pt-1 text-[12px] font-semibold text-slate-700">Then</p>
                <label className="flex items-center gap-2 text-[12px] text-slate-600"><input type="checkbox" checked={actHide} onChange={(e) => setActHide(e.target.checked)} />Hide the comment</label>
                <label className="block text-[12px] text-slate-600">Public reply (one per line, up to 3 — picked in turn)<textarea value={actReply} onChange={(e) => setActReply(e.target.value)} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 px-2 py-1 text-[13px]" /></label>
                <label className="block text-[12px] text-slate-600">Private message (once per person a day, within 7 days)<textarea value={actDm} onChange={(e) => setActDm(e.target.value)} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 px-2 py-1 text-[13px]" /></label>
                <fieldset className="space-y-1 rounded-lg bg-slate-50 p-2">
                  <legend className="px-1 text-[12px] font-medium text-slate-700">AI answer from your knowledge</legend>
                  <label className="flex items-center gap-2 text-[12px] text-slate-600"><input type="checkbox" checked={actAiPublic} onChange={(e) => setActAiPublic(e.target.checked)} />AI public reply</label>
                  <label className="flex items-center gap-2 text-[12px] text-slate-600"><input type="checkbox" checked={actAiPrivate} onChange={(e) => setActAiPrivate(e.target.checked)} />AI private message</label>
                  <span className="block text-[11px] text-slate-500">Sent only when every price, date and time in it is found in your knowledge and the AI is confident; otherwise it is left for a person. Needs the AI assistant set up.</span>
                </fieldset>
                <label className="flex items-start gap-2 text-[12px] text-slate-600"><input type="checkbox" className="mt-0.5" checked={actLead} onChange={(e) => setActLead(e.target.checked)} />
                  <span><UserPlus className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />Make a lead (one open lead per person; goes to New leads with the reason). Strangers need the private message above first.</span>
                </label>
                <label className="flex items-start gap-2 text-[12px] text-slate-600"><input type="checkbox" className="mt-0.5" checked={actWa} onChange={(e) => setActWa(e.target.checked)} />
                  <span>Offer WhatsApp (continue on WhatsApp with a code). The private message gets a WhatsApp link with a one-time code; when the person writes with it, both chats become one contact. Needs a connected WhatsApp number.</span>
                </label>
                <label className="block text-[12px] text-slate-600">Label<input value={actLabel} onChange={(e) => setActLabel(e.target.value)} maxLength={30} className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]" /></label>
                <Button size="sm" disabled={busy || !name.trim()} onClick={() => addRule()}><Plus className="h-3.5 w-3.5" aria-hidden="true" />Add rule</Button>
              </fieldset>
            </div>
          )}

          {tab === "replies" && (
            <div className="space-y-3">
              <ul className="space-y-1.5">
                {replies.map((r) => (
                  <li key={r.id} className="flex items-start gap-2 rounded-lg border border-slate-200 p-2.5">
                    <div className="min-w-0 flex-1"><p className="text-[12.5px] font-semibold text-slate-800">{r.title}{r.personal && <span className="ml-1 text-[10.5px] font-normal text-slate-400">· only you</span>}</p><p className="truncate text-[12px] text-slate-500">{r.body}</p></div>
                    <Button size="icon-sm" variant="ghost" aria-label={`Remove ${r.title}`} disabled={busy} onClick={() => void call(() => apiFetch(`/api/social/comments/saved-replies?id=${r.id}`, { method: "DELETE" }), "Removed.")}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></Button>
                  </li>
                ))}
              </ul>
              <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3">
                <legend className="px-1 text-[12px] font-semibold text-slate-700">New saved reply (shared with the team)</legend>
                <label className="block text-[12px] text-slate-600">Short name<input value={rTitle} onChange={(e) => setRTitle(e.target.value)} maxLength={40} placeholder="നന്ദി" className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]" /></label>
                <label className="block text-[12px] text-slate-600">Text<textarea value={rBody} onChange={(e) => setRBody(e.target.value)} maxLength={1000} rows={3} className="mt-1 w-full rounded-lg border border-slate-200 px-2 py-1 text-[13px]" /></label>
                <Button size="sm" disabled={busy || !rTitle.trim() || !rBody.trim()} onClick={() => void call(async () => { await apiFetch("/api/social/comments/saved-replies", body({ title: rTitle, body: rBody })); setRTitle(""); setRBody("") }, "Saved reply added.")}>Add</Button>
              </fieldset>
            </div>
          )}

          {tab === "general" && settings && (
            <div className="space-y-4">
              <label className="block text-[12.5px] text-slate-700">Reply target (within working hours)
                <select value={settings.sla_minutes} onChange={(e) => void call(() => apiFetch("/api/social/comments/settings", body({ sla_minutes: Number(e.target.value) }, "PUT")), "Reply target saved.")}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-2 text-[13px]">
                  {[30, 60, 120, 240, 480, 1440].map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : m < 1440 ? `${m / 60} hours` : "1 day"}</option>)}
                </select>
                <span className="mt-1 block text-[11.5px] text-slate-500">Waiting time turns amber at half of it and red once it passes.</span>
              </label>
              <div className="flex items-start justify-between gap-3">
                <div><p className="text-[12.5px] font-medium text-slate-800">AI read of new comments</p><p className="text-[11.5px] text-slate-500">Marks each new comment positive / neutral / negative and question, price, registration, complaint, spam… One small AI call per comment, counted in your AI limit. Needs a Gemini key.</p></div>
                <Switch checked={settings.ai_read} aria-label="AI read of new comments" onCheckedChange={(v) => void call(() => apiFetch("/api/social/comments/settings", body({ ai_read: v }, "PUT")), v ? "AI read on." : "AI read off.")} />
              </div>
              <div className="flex items-start justify-between gap-3">
                <div><p className="text-[12.5px] font-medium text-slate-800">Single-key shortcuts</p><p className="text-[11.5px] text-slate-500">j/k, r, e… on the Comments screen. Turn off if they get in the way of a screen reader or voice control.</p></div>
                <Switch checked={settings.shortcuts} aria-label="Single-key shortcuts" onCheckedChange={(v) => void call(() => apiFetch("/api/social/comments/settings", body({ shortcuts: v }, "PUT")), v ? "Shortcuts on." : "Shortcuts off.")} />
              </div>
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog open={deleting !== null} title="Remove this rule?" description="It stops acting on new comments. Comments it already handled stay as they are." confirmLabel="Remove" variant="destructive"
        onCancel={() => setDeleting(null)} onConfirm={() => { const r = deleting; setDeleting(null); if (r) void call(() => apiFetch(`/api/social/comments/rules?id=${r.id}`, { method: "DELETE" }), "Rule removed.") }} />
    </div>
  )
}
