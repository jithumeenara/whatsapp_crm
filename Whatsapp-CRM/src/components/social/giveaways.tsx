"use client"

/**
 * Fair giveaways on the workspace's own Instagram / Facebook posts.
 * Draft (rules + live preview) → Close (entries frozen, seed hash
 * published) → Draw (winners, seed revealed, public proof link).
 * Viewers see everything; admins and owners create, close and draw.
 * The engine is src/lib/meta/giveaway.ts.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Copy, Gift, Lock, Plus, Shuffle, Trash2, ExternalLink, Pencil } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { REASON_WORDS, describeRules, type EntryReason, type GiveawayRules } from "@/lib/meta/giveaway-core"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { EmptyState } from "@/components/ui/empty-state"
import { ErrorBanner } from "@/components/ui/error-banner"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

interface Giveaway {
  id: string; channel: "instagram" | "facebook"; post_id: string; post_permalink: string | null; post_caption: string | null
  title: string; rules: GiveawayRules; starts_at: string; ends_at: string; winners_count: number
  status: "draft" | "closed" | "drawn"; public_token: string | null; seed_hash: string | null; seed: string | null
  entries_hash: string | null; entries_count: number | null; closed_at: string | null; drawn_at: string | null; created_at: string
}
interface Post { channel: "instagram" | "facebook"; post_id: string; caption: string | null; permalink: string | null; media: string | null; comments: number; last_at: string }
interface EntryRowView { display: string; at: string | null; eligible: boolean; reason: string | null }
interface Detail { giveaway: Giveaway; winners: Array<{ rank: number; display: string }>; timeline: Array<{ at: string; action: string; who: string | null; detail: Record<string, unknown> }> }

// ── Times in the business's zone (AGENTS rule 10) ─────────────────────────

function tzOffsetMs(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(date)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(date.getTime() / 1000) * 1000
}
/** "2026-11-29T10:00" typed as business time → ISO with its zone. */
function zonedLocalToIso(local: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
  if (!m) return null
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])
  return new Date(guess - tzOffsetMs(new Date(guess), tz)).toISOString()
}
function isoToZonedLocal(iso: string, tz: string): string {
  const d = new Date(iso)
  return new Date(d.getTime() + tzOffsetMs(d, tz)).toISOString().slice(0, 16)
}
function fmt(iso: string | null, tz: string): string {
  if (!iso) return "—"
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz })
}

const STATUS_WORD: Record<Giveaway["status"], string> = { draft: "Draft", closed: "Closed, not drawn", drawn: "Drawn" }
const ACTION_WORD: Record<string, string> = { created: "Created", updated: "Rules changed", closed: "Closed — entries frozen, seed hash published", drawn: "Drawn — seed revealed" }
const reasonWord = (r: string) => (r === "eligible" ? "qualify" : REASON_WORDS[r as EntryReason] ?? r)
const splitList = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean)

// ── The panel ─────────────────────────────────────────────────────────────

export function GiveawaysPanel() {
  const [items, setItems] = useState<Giveaway[] | null>(null)
  const [tz, setTz] = useState("Asia/Kolkata")
  const [canManage, setCanManage] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Giveaway | "new" | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch("/api/social/giveaways")
      const data = (await res.json()) as { giveaways?: Giveaway[]; timezone?: string; can_manage?: boolean }
      if (seq !== loadSeq.current) return
      setItems(Array.isArray(data.giveaways) ? data.giveaways : [])
      if (typeof data.timezone === "string") setTz(data.timezone)
      setCanManage(data.can_manage === true)
      setLoadError(null)
    } catch (err) {
      console.error("[giveaways] load:", err)
      if (seq === loadSeq.current) setLoadError(errorText(err, "Couldn't load giveaways."))
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one load on mount; load() sets state only after the response, guarded by loadSeq
    void load()
  }, [load])

  const saved = (g: Giveaway) => {
    setEditing(null)
    setOpenId(g.id)
    void load()
  }

  return (
    <section aria-labelledby="giveaways-title" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 id="giveaways-title" className="text-base font-semibold text-slate-900">Giveaways</h2>
          <p className="text-[12.5px] text-slate-600">Pick winners from a post’s comments by clear rules, with a public proof anyone can check.</p>
        </div>
        {canManage && !editing && (
          <Button size="sm" onClick={() => setEditing("new")}><Plus aria-hidden="true" /> New giveaway</Button>
        )}
      </div>

      {loadError && <ErrorBanner message={loadError} onRetry={() => void load()} />}

      {editing && (
        <GiveawayForm tz={tz} initial={editing === "new" ? null : editing} onCancel={() => setEditing(null)} onSaved={saved} />
      )}

      {items === null && !loadError && <p className="text-sm text-slate-500" role="status">Loading giveaways…</p>}
      {items !== null && items.length === 0 && !editing && (
        <EmptyState
          icon={<Gift />}
          title="No giveaways yet"
          description={canManage ? "Start one on a post that has comments. Winners are drawn fairly, with proof." : "An admin can start a giveaway on a post that has comments."}
        />
      )}

      <ul className="space-y-2">
        {(items ?? []).map((g) => (
          <li key={g.id} className="rounded-lg border border-slate-200 bg-white">
            <button
              type="button"
              aria-expanded={openId === g.id}
              onClick={() => setOpenId(openId === g.id ? null : g.id)}
              className="flex w-full min-w-0 items-start justify-between gap-3 rounded-lg p-3 text-left hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold text-slate-900">{g.title}</span>
                <span className="block text-[12.5px] text-slate-600">
                  {g.channel === "instagram" ? "Instagram" : "Facebook"} · {fmt(g.starts_at, tz)} – {fmt(g.ends_at, tz)}
                </span>
              </span>
              <Badge variant={g.status === "drawn" ? "default" : g.status === "closed" ? "secondary" : "outline"} className="shrink-0">{STATUS_WORD[g.status]}</Badge>
            </button>
            {openId === g.id && (
              <GiveawayDetail
                id={g.id}
                tz={tz}
                canManage={canManage}
                onEdit={(x) => { setEditing(x); setOpenId(null) }}
                onChanged={() => void load()}
                onDeleted={() => { setOpenId(null); void load() }}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

// ── Create / edit a draft ─────────────────────────────────────────────────

function GiveawayForm({ tz, initial, onCancel, onSaved }: { tz: string; initial: Giveaway | null; onCancel: () => void; onSaved: (g: Giveaway) => void }) {
  const [posts, setPosts] = useState<Post[] | null>(null)
  const [postsError, setPostsError] = useState<string | null>(null)
  const [post, setPost] = useState<{ channel: Post["channel"]; post_id: string } | null>(initial ? { channel: initial.channel, post_id: initial.post_id } : null)
  const [title, setTitle] = useState(initial?.title ?? "")
  const now = Date.now()
  const [startsAt, setStartsAt] = useState(isoToZonedLocal(initial?.starts_at ?? new Date(now).toISOString(), tz))
  const [endsAt, setEndsAt] = useState(isoToZonedLocal(initial?.ends_at ?? new Date(now + 7 * 864e5).toISOString(), tz))
  const [keywords, setKeywords] = useState(initial?.rules.keywords.join(", ") ?? "")
  const [minTags, setMinTags] = useState(String(initial?.rules.min_tags ?? 0))
  const [winners, setWinners] = useState(String(initial?.winners_count ?? 1))
  const [excluded, setExcluded] = useState(initial?.rules.exclude_handles.join(", ") ?? "")
  const [follower, setFollower] = useState(initial?.rules.require_follower ?? false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadPosts = useCallback(async () => {
    try {
      const res = await apiFetch("/api/social/giveaways/posts")
      const data = (await res.json()) as { posts?: Post[] }
      setPosts(Array.isArray(data.posts) ? data.posts : [])
      setPostsError(null)
    } catch (err) {
      console.error("[giveaways] posts:", err)
      setPostsError(errorText(err, "Couldn't load your posts."))
    }
  }, [])
  useEffect(() => { void loadPosts() }, [loadPosts])

  const save = async () => {
    if (saving) return
    setError(null)
    if (!post) { setError("Pick a post."); return }
    const s = zonedLocalToIso(startsAt, tz)
    const e = zonedLocalToIso(endsAt, tz)
    if (!s || !e) { setError("Set when the giveaway starts and ends."); return }
    const body = {
      channel: post.channel, post_id: post.post_id, title, starts_at: s, ends_at: e,
      winners_count: Number.parseInt(winners, 10),
      rules: { keywords: splitList(keywords), min_tags: Number.parseInt(minTags, 10) || 0, exclude_handles: splitList(excluded), require_follower: follower },
    }
    setSaving(true)
    try {
      const res = await apiFetch(initial ? `/api/social/giveaways/${initial.id}` : "/api/social/giveaways", {
        method: initial ? "PATCH" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      })
      const data = (await res.json()) as { giveaway: Giveaway }
      toast.success(initial ? "Giveaway saved" : "Giveaway created")
      onSaved(data.giveaway)
    } catch (err) {
      console.error("[giveaways] save:", err)
      setError(errorText(err, "Couldn't save the giveaway."))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      onSubmit={(ev) => { ev.preventDefault(); void save() }}
      className="min-w-0 space-y-4 rounded-lg border border-slate-200 bg-white p-3 sm:p-4"
      aria-labelledby="giveaway-form-title"
    >
      <h3 id="giveaway-form-title" className="text-sm font-semibold text-slate-900">{initial ? "Edit giveaway" : "New giveaway"}</h3>

      <fieldset className="min-w-0 space-y-2">
        <legend className="text-[13px] font-medium text-slate-800">Post</legend>
        {postsError && <ErrorBanner message={postsError} onRetry={() => void loadPosts()} />}
        {posts === null && !postsError && <p className="text-[12.5px] text-slate-500" role="status">Loading posts…</p>}
        {posts !== null && posts.length === 0 && <p className="text-[12.5px] text-slate-600">No post has comments yet. Comments arrive once Instagram or Facebook is connected.</p>}
        <div className="grid max-h-72 min-w-0 gap-2 overflow-y-auto sm:grid-cols-2">
          {(posts ?? []).map((p) => {
            const picked = post?.post_id === p.post_id && post.channel === p.channel
            return (
              <button
                key={`${p.channel}:${p.post_id}`}
                type="button"
                aria-pressed={picked}
                onClick={() => setPost({ channel: p.channel, post_id: p.post_id })}
                className={`flex min-w-0 items-center gap-2 rounded-md border p-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 ${picked ? "border-indigo-500 bg-indigo-50" : "border-slate-200 hover:bg-slate-50"}`}
              >
                {p.media
                  // eslint-disable-next-line @next/next/no-img-element -- Meta CDN thumbnail, already checked by safeImageUrl
                  ? <img src={p.media} alt="" width={44} height={44} className="size-11 shrink-0 rounded object-cover" loading="lazy" referrerPolicy="no-referrer" />
                  : <span aria-hidden="true" className="flex size-11 shrink-0 items-center justify-center rounded bg-slate-100 text-slate-400"><Gift className="size-4" /></span>}
                <span className="min-w-0">
                  <span className="line-clamp-2 break-words text-[12.5px] text-slate-800">{p.caption || "Post without a caption"}</span>
                  <span className="block text-[11.5px] text-slate-500">{p.channel === "instagram" ? "Instagram" : "Facebook"} · {p.comments} comments</span>
                </span>
              </button>
            )
          })}
        </div>
      </fieldset>

      <div className="space-y-1">
        <Label htmlFor="gw-title">Name</Label>
        <Input id="gw-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="Diwali giveaway…" autoComplete="off" />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <Label htmlFor="gw-start">Starts ({tz})</Label>
          <Input id="gw-start" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
        </div>
        <div className="min-w-0 space-y-1">
          <Label htmlFor="gw-end">Ends ({tz})</Label>
          <Input id="gw-end" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="gw-keywords">Keywords (optional)</Label>
        <Input id="gw-keywords" value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="done, entered, ചേർന്നു…" autoComplete="off" />
        <p className="text-[11.5px] text-slate-500">Separate with commas. A comment needs one of them; capitals don’t matter.</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <Label htmlFor="gw-tags">Friends to tag</Label>
          <Input id="gw-tags" type="number" inputMode="numeric" min={0} max={10} value={minTags} onChange={(e) => setMinTags(e.target.value)} />
          <p className="text-[11.5px] text-slate-500">Counts different @handles in one comment. Facebook tags often have no @, so use 0 there.</p>
        </div>
        <div className="min-w-0 space-y-1">
          <Label htmlFor="gw-winners">Winners</Label>
          <Input id="gw-winners" type="number" inputMode="numeric" min={1} max={100} value={winners} onChange={(e) => setWinners(e.target.value)} />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="gw-excluded">Staff who can’t win (optional)</Label>
        <Input id="gw-excluded" value={excluded} onChange={(e) => setExcluded(e.target.value)} placeholder="@anu.staff, @rahul_team" autoComplete="off" autoCapitalize="none" spellCheck={false} />
        <p className="text-[11.5px] text-slate-500">The business’s own account is always left out.</p>
      </div>

      <div className="flex items-start gap-3">
        <Switch id="gw-follower" checked={follower} onCheckedChange={(v: boolean) => setFollower(v)} />
        <div className="min-w-0">
          <Label htmlFor="gw-follower">Must be a verified follower</Label>
          <p className="text-[11.5px] text-slate-500">Needs the follow gate. A comment can’t show whether someone follows; without the follow gate, nobody qualifies under this rule.</p>
        </div>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button type="submit" disabled={saving}>{saving ? "Saving…" : initial ? "Save" : "Create draft"}</Button>
      </div>
    </form>
  )
}

// ── One giveaway: preview, close, draw, proof, timeline ───────────────────

function GiveawayDetail({ id, tz, canManage, onEdit, onChanged, onDeleted }: {
  id: string; tz: string; canManage: boolean
  onEdit: (g: Giveaway) => void; onChanged: () => void; onDeleted: () => void
}) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [entries, setEntries] = useState<{ rows: EntryRowView[]; counts: Record<string, number>; preview: boolean; page: number; page_size: number } | null>(null)
  const [entriesError, setEntriesError] = useState<string | null>(null)
  const [filter, setFilter] = useState<"all" | "eligible" | "excluded">("all")
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState<null | "close" | "draw" | "delete">(null)
  const [confirm, setConfirm] = useState<null | "close" | "draw" | "delete">(null)
  const seq = useRef(0)
  const entriesSeq = useRef(0)

  const loadDetail = useCallback(async () => {
    const s = ++seq.current
    try {
      const res = await apiFetch(`/api/social/giveaways/${id}`)
      const data = (await res.json()) as Detail
      if (s !== seq.current) return
      setDetail(data)
      setError(null)
    } catch (err) {
      console.error("[giveaways] detail:", err)
      if (s === seq.current) setError(errorText(err, "Couldn't load this giveaway."))
    }
  }, [id])

  const loadEntries = useCallback(async () => {
    const s = ++entriesSeq.current
    try {
      const res = await apiFetch(`/api/social/giveaways/${id}/entries?page=${page}&filter=${filter}`)
      const data = await res.json()
      if (s !== entriesSeq.current) return
      setEntries({ rows: Array.isArray(data.rows) ? data.rows : [], counts: data.counts ?? {}, preview: data.preview === true, page: data.page ?? 0, page_size: data.page_size ?? 50 })
      setEntriesError(null)
    } catch (err) {
      console.error("[giveaways] entries:", err)
      if (s === entriesSeq.current) setEntriesError(errorText(err, "Couldn't check the entries."))
    }
  }, [id, page, filter])

  useEffect(() => { void loadDetail() }, [loadDetail])
  useEffect(() => { void loadEntries() }, [loadEntries])

  const act = async (kind: "close" | "draw" | "delete") => {
    if (busy) return
    setConfirm(null)
    setBusy(kind)
    try {
      if (kind === "delete") {
        await apiFetch(`/api/social/giveaways/${id}`, { method: "DELETE" })
        toast.success("Draft deleted")
        onDeleted()
        return
      }
      await apiFetch(`/api/social/giveaways/${id}/${kind}`, { method: "POST" })
      toast.success(kind === "close" ? "Closed. Publish the seed hash now." : "Winners drawn")
      await Promise.all([loadDetail(), loadEntries()])
      onChanged()
    } catch (err) {
      console.error(`[giveaways] ${kind}:`, err)
      toast.error(errorText(err, kind === "draw" ? "Couldn't draw the winners." : kind === "close" ? "Couldn't close the giveaway." : "Couldn't delete the draft."))
      void loadDetail()
    } finally {
      setBusy(null)
    }
  }

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(`${what} copied`)
    } catch (err) {
      console.error("[giveaways] copy:", err)
      toast.error("Couldn't copy. Select the text and copy it yourself.")
    }
  }

  if (error) return <div className="border-t border-slate-100 p-3"><ErrorBanner message={error} onRetry={() => void loadDetail()} /></div>
  if (!detail) return <p className="border-t border-slate-100 p-3 text-[12.5px] text-slate-500" role="status">Loading…</p>

  const g = detail.giveaway
  const proofUrl = g.public_token && typeof window !== "undefined" ? `${window.location.origin}/g/${g.public_token}` : null
  const counts = entries?.counts ?? {}
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  const excludedKinds = Object.entries(counts).filter(([k]) => k !== "eligible").sort((a, b) => b[1] - a[1])
  const lastPage = entries ? Math.max(0, Math.ceil((filter === "eligible" ? counts.eligible ?? 0 : filter === "excluded" ? total - (counts.eligible ?? 0) : total) / entries.page_size) - 1) : 0

  return (
    <div className="min-w-0 space-y-4 border-t border-slate-100 p-3">
      <div className="space-y-1 text-[12.5px] text-slate-700">
        {g.post_permalink && (
          <a href={g.post_permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-indigo-700 underline underline-offset-2">
            Open the post <ExternalLink aria-hidden="true" className="size-3.5" />
          </a>
        )}
        {g.post_caption && <p className="line-clamp-2 break-words text-slate-500">{g.post_caption}</p>}
        <ul className="list-disc space-y-0.5 pl-5">
          {describeRules(g.rules).map((r) => <li key={r}>{r}</li>)}
          <li>{g.winners_count} {g.winners_count === 1 ? "winner" : "winners"}.</li>
        </ul>
        {g.rules.require_follower && <p className="text-amber-800">The follower rule reads the follow gate. Without it, nobody qualifies.</p>}
      </div>

      {/* Who qualifies */}
      <section aria-label="Entries" className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[13px] font-semibold text-slate-900">{entries?.preview ? "Preview — who qualifies now" : "Frozen entries"}</h4>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
            {(["all", "eligible", "excluded"] as const).map((f) => (
              <Button key={f} size="xs" variant={filter === f ? "secondary" : "ghost"} aria-pressed={filter === f} onClick={() => { setFilter(f); setPage(0) }}>
                {f === "all" ? "All" : f === "eligible" ? "Qualify" : "Excluded"}
              </Button>
            ))}
          </div>
        </div>
        {entriesError && <ErrorBanner message={entriesError} onRetry={() => void loadEntries()} />}
        {entries && (
          <>
            <p className="text-[12.5px] text-slate-700">
              <span className="font-semibold tabular-nums">{counts.eligible ?? 0}</span> of <span className="tabular-nums">{total}</span> people qualify
              {excludedKinds.length > 0 && <> · excluded: {excludedKinds.map(([k, n]) => `${reasonWord(k)} (${n})`).join(", ")}</>}
            </p>
            {entries.rows.length === 0 ? (
              <p className="text-[12.5px] text-slate-500">{total === 0 ? "No comments in the window yet." : "Nobody in this view."}</p>
            ) : (
              <ul className="divide-y divide-slate-100 rounded-md border border-slate-100">
                {entries.rows.map((r, i) => (
                  <li key={`${page}-${i}`} className="flex min-w-0 items-center justify-between gap-2 px-2 py-1.5 text-[12.5px]">
                    <span className="min-w-0 truncate text-slate-800">{r.display}</span>
                    <span className={`shrink-0 text-right ${r.eligible ? "text-emerald-700" : "text-slate-500"}`}>{r.eligible ? "qualifies" : reasonWord(r.reason ?? "unknown")}</span>
                  </li>
                ))}
              </ul>
            )}
            {lastPage > 0 && (
              <div className="flex items-center justify-end gap-2 text-[12.5px]">
                <Button size="xs" variant="outline" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>Previous</Button>
                <span className="tabular-nums text-slate-600">{page + 1} / {lastPage + 1}</span>
                <Button size="xs" variant="outline" disabled={page >= lastPage} onClick={() => setPage((p) => p + 1)}>Next</Button>
              </div>
            )}
          </>
        )}
      </section>

      {/* Proof */}
      {g.status !== "draft" && (
        <section aria-label="Proof" className="min-w-0 space-y-2 rounded-md bg-slate-50 p-3">
          <HashLine label="Seed hash — publish this now, before the draw" value={g.seed_hash} onCopy={copy} />
          <HashLine label="Entries hash" value={g.entries_hash} onCopy={copy} />
          {g.status === "drawn" && <HashLine label="Seed (revealed)" value={g.seed} onCopy={copy} />}
          {proofUrl && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <a href={proofUrl} target="_blank" rel="noopener noreferrer" className="min-w-0 break-all text-[12.5px] font-medium text-indigo-700 underline underline-offset-2">{proofUrl}</a>
              <Button size="xs" variant="outline" onClick={() => void copy(proofUrl, "Proof link")}><Copy aria-hidden="true" /> Copy proof link</Button>
            </div>
          )}
        </section>
      )}

      {g.status === "drawn" && (
        <section aria-label="Winners" className="space-y-1">
          <h4 className="text-[13px] font-semibold text-slate-900">Winners</h4>
          {detail.winners.length === 0 ? <p className="text-[12.5px] text-slate-500">No winners.</p> : (
            <ol className="space-y-0.5 text-[13px]">
              {detail.winners.map((w) => (
                <li key={w.rank} className="flex min-w-0 gap-2"><span className="w-5 shrink-0 tabular-nums text-slate-500">{w.rank}.</span><span className="min-w-0 break-words font-medium text-slate-900">{w.display}</span></li>
              ))}
            </ol>
          )}
        </section>
      )}

      {/* Actions */}
      {canManage && g.status !== "drawn" && (
        <div className="flex flex-wrap gap-2">
          {g.status === "draft" && (
            <>
              <Button size="sm" onClick={() => setConfirm("close")} disabled={busy !== null}><Lock aria-hidden="true" /> {busy === "close" ? "Closing…" : "Close entries"}</Button>
              <Button size="sm" variant="outline" onClick={() => onEdit(g)} disabled={busy !== null}><Pencil aria-hidden="true" /> Edit</Button>
              <Button size="sm" variant="destructive" onClick={() => setConfirm("delete")} disabled={busy !== null}><Trash2 aria-hidden="true" /> {busy === "delete" ? "Deleting…" : "Delete"}</Button>
            </>
          )}
          {g.status === "closed" && (
            <Button size="sm" onClick={() => setConfirm("draw")} disabled={busy !== null} aria-busy={busy === "draw"}><Shuffle aria-hidden="true" /> {busy === "draw" ? "Drawing…" : "Draw winners"}</Button>
          )}
        </div>
      )}

      {/* Timeline */}
      <section aria-label="Audit timeline" className="space-y-1">
        <h4 className="text-[13px] font-semibold text-slate-900">Timeline</h4>
        {detail.timeline.length === 0 ? <p className="text-[12.5px] text-slate-500">Nothing recorded yet.</p> : (
          <ol className="space-y-1 border-l border-slate-200 pl-3">
            {detail.timeline.map((t, i) => (
              <li key={i} className="min-w-0 text-[12.5px]">
                <span className="font-medium text-slate-800">{ACTION_WORD[t.action] ?? t.action}</span>
                <span className="text-slate-500"> · {fmt(t.at, tz)}{t.who ? ` · ${t.who}` : ""}</span>
                {t.action === "closed" && typeof t.detail.eligible === "number" && (
                  <span className="block text-slate-500">{t.detail.eligible} of {String(t.detail.checked ?? "?")} people qualified</span>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <ConfirmDialog
        open={confirm === "close"}
        title="Close entries?"
        description="Who qualifies is frozen now and can’t change. A secret seed is made and its hash shown, so you can publish it before the draw."
        confirmLabel="Close entries"
        onConfirm={() => void act("close")}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "draw"}
        title="Draw the winners?"
        description="This happens once. The winners and the seed become public on the proof page."
        confirmLabel="Draw winners"
        onConfirm={() => void act("draw")}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        title="Delete this draft?"
        description="The draft and its rules are removed. Comments are not touched."
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => void act("delete")}
        onCancel={() => setConfirm(null)}
      />
    </div>
  )
}

function HashLine({ label, value, onCopy }: { label: string; value: string | null; onCopy: (text: string, what: string) => Promise<void> }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="text-[12px] font-medium text-slate-700">{label}</p>
      <div className="flex min-w-0 items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-white px-2 py-1 font-mono text-[11.5px] text-slate-800">{value ?? "—"}</code>
        {value && (
          <Button size="icon-sm" variant="ghost" aria-label={`Copy ${label.split(" —")[0].toLowerCase()}`} onClick={() => void onCopy(value, label.split(" —")[0])}>
            <Copy aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  )
}
