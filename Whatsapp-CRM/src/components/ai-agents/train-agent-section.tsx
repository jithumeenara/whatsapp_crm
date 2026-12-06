'use client'

/**
 * "Train your agent": what the business tells an AI agent about itself.
 * Reusable for every agent — pass the agent's key.
 *
 * The built-in rules (limits, opt-outs, working hours, never a price or a
 * promise) cannot be seen or changed here, and nothing written here can
 * override them. Nothing is saved until Save; "Saved" shows only after the
 * server confirms; a line that asks to break a built-in rule is flagged
 * after saving and the agent ignores it.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { GraduationCap, History, Loader2, Plus, X } from 'lucide-react'
import { ApiError, apiFetch, errorText } from '@/lib/api-fetch'
import { useConfirm } from '@/hooks/use-confirm'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import {
  DEFAULT_PROFILE, LANGUAGE_LABEL, LIMITS, REPLY_LANGUAGES, TONES, TONE_LABEL,
  type IndustryTemplate, type LockedConflict, type ReplyLanguage, type Tone, type TrainingSnapshot,
} from '@/lib/ai-agents/profile'

interface VersionRow {
  version: number
  created_at: string
  summary: string
}

type Draft = TrainingSnapshot

/** Fired after a restore so the alerts block of the same agent re-reads the profile. */
export const PROFILE_CHANGED = 'ai-agent-profile-changed'

const FIELD = 'mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60'

const draftOf = (p: Partial<Draft> | undefined): Draft => ({
  industry: p?.industry ?? DEFAULT_PROFILE.industry,
  tone: p?.tone ?? DEFAULT_PROFILE.tone,
  reply_language: p?.reply_language ?? DEFAULT_PROFILE.reply_language,
  instructions: p?.instructions ?? '',
  qualification_questions: Array.isArray(p?.qualification_questions) ? p.qualification_questions : [],
  hot_rules: Array.isArray(p?.hot_rules) ? p.hot_rules : [],
  focus_products: Array.isArray(p?.focus_products) ? p.focus_products : [],
  never_say: Array.isArray(p?.never_say) ? p.never_say : [],
})

function ListEditor({ id, label, hint, items, max, maxChars, placeholder, disabled, onChange }: {
  id: string
  label: string
  hint: string
  items: string[]
  max: number
  maxChars: number
  placeholder: string
  disabled: boolean
  onChange: (next: string[]) => void
}) {
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className="text-[12px] font-medium text-slate-600">{label}</legend>
      <p className="mt-0.5 text-[11px] text-slate-400">{hint}</p>
      <ul className="mt-1.5 space-y-1.5">
        {items.map((it, i) => (
          <li key={i} className="flex items-center gap-1.5">
            <input
              name={`${id}-${i}`}
              autoComplete="off"
              aria-label={`${label}, item ${i + 1}`}
              value={it}
              maxLength={maxChars}
              placeholder={placeholder}
              onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))}
              className="h-10 min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60"
            />
            <button
              type="button"
              aria-label={`Remove ${label} item ${i + 1}`}
              onClick={() => onChange(items.filter((_, j) => j !== i))}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-50 hover:text-slate-600 focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:outline-none disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      {items.length < max ? (
        <button
          type="button"
          onClick={() => onChange([...items, ''])}
          aria-label={`Add ${label.toLowerCase()}`}
          className="mt-1.5 inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-semibold text-primary hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:outline-none disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add
        </button>
      ) : (
        <p className="mt-1.5 text-[11px] text-slate-400">You can add up to {max}.</p>
      )}
    </fieldset>
  )
}

export function TrainAgentSection({ agentKey, canEdit }: { agentKey: string; canEdit: boolean }) {
  const confirm = useConfirm()
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft>(draftOf(undefined))
  const [savedDraft, setSavedDraft] = useState<Draft>(draftOf(undefined))
  const [version, setVersion] = useState(0)
  const [conflicts, setConflicts] = useState<LockedConflict[]>([])
  const [templates, setTemplates] = useState<IndustryTemplate[]>([])
  const [templateKey, setTemplateKey] = useState('')
  const [versions, setVersions] = useState<VersionRow[]>([])
  const [saving, setSaving] = useState(false)
  const [restoring, setRestoring] = useState<number | null>(null)
  const [justSaved, setJustSaved] = useState(false)
  /** A save was refused because someone else saved newer wording; the draft stays as typed. */
  const [newerExists, setNewerExists] = useState(false)
  const loadSeq = useRef(0)

  const apply = useCallback((p: Partial<Draft>, v: number, c: LockedConflict[]) => {
    const d = draftOf(p)
    setDraft(d)
    setSavedDraft(d)
    setVersion(v)
    setConflicts(Array.isArray(c) ? c : [])
    setNewerExists(false)
  }, [])

  const loadVersions = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/versions`)
      const j = (await res.json()) as { versions?: VersionRow[] }
      setVersions(Array.isArray(j.versions) ? j.versions : [])
    } catch (err) {
      console.error('[train-agent] versions failed', err)
    }
  }, [agentKey])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const [p, t] = await Promise.all([
        apiFetch(`/api/ai-agents/${agentKey}/profile`).then((r) => r.json() as Promise<{ profile?: Partial<Draft>; version?: number; conflicts?: LockedConflict[] }>),
        apiFetch(`/api/ai-agents/${agentKey}/templates`).then((r) => r.json() as Promise<{ templates?: IndustryTemplate[] }>),
      ])
      if (seq !== loadSeq.current) return
      apply(p.profile ?? {}, p.version ?? 0, p.conflicts ?? [])
      setTemplates(Array.isArray(t.templates) ? t.templates : [])
      setError(null)
      setLoaded(true)
      void loadVersions()
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[train-agent] load failed', err)
      setError(errorText(err, 'Could not load the training settings.'))
    }
  }, [agentKey, apply, loadVersions])

  useEffect(() => { void load() }, [load])

  const dirty = JSON.stringify(draft) !== JSON.stringify(savedDraft)
  const editable = canEdit && !saving && restoring === null

  // Leaving the page with unsaved wording would lose it.
  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => { setDraft((d) => ({ ...d, [key]: value })); setJustSaved(false) }

  async function applyTemplate() {
    const t = templates.find((x) => x.key === templateKey)
    if (!t) return
    const hasContent = draft.instructions.trim() || draft.hot_rules.length || draft.qualification_questions.length || draft.focus_products.length
    if (hasContent) {
      const ok = await confirm({
        title: 'Replace what you have written?',
        description: 'The template fills the fields below. Nothing is saved until you press Save, and you can discard.',
        confirmLabel: 'Use template',
      })
      if (!ok) return
    }
    setDraft((d) => ({
      ...d,
      industry: t.label,
      tone: t.tone,
      instructions: t.instructions,
      qualification_questions: [...t.qualification_questions],
      hot_rules: [...t.hot_rules],
      focus_products: [...t.focus_products],
    }))
    setJustSaved(false)
  }

  async function loadNewer() {
    if (dirty) {
      const ok = await confirm({
        title: 'Replace your changes?',
        description: 'Loading the newer version throws away what you typed here and has not saved.',
        confirmLabel: 'Load newer version',
        variant: 'destructive',
      })
      if (!ok) return
    }
    await load()
  }

  async function save() {
    if (saving || !dirty) return
    setSaving(true)
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // The version this screen showed: refused when someone saved newer training since.
          version,
          industry: draft.industry,
          tone: draft.tone,
          reply_language: draft.reply_language,
          instructions: draft.instructions,
          qualification_questions: draft.qualification_questions,
          hot_rules: draft.hot_rules,
          focus_products: draft.focus_products,
          never_say: draft.never_say,
        }),
      })
      const j = (await res.json()) as { profile: Partial<Draft>; version: number; conflicts: LockedConflict[] }
      apply(j.profile, j.version, j.conflicts)
      setJustSaved(true)
      toast.success('Agent instructions saved.')
      void loadVersions()
    } catch (err) {
      console.error('[train-agent] save failed', err)
      toast.error(errorText(err, 'Could not save. Nothing was changed.'))
      // Someone else saved first. The draft stays as typed; only "Load newer version" replaces it.
      if (err instanceof ApiError && err.status === 409) setNewerExists(true)
    } finally {
      setSaving(false)
    }
  }

  async function restore(v: number) {
    if (restoring !== null || saving) return
    const ok = await confirm({
      title: `Restore version ${v}?`,
      description: 'It is saved as a new version. Your current wording stays in the history.',
      confirmLabel: 'Restore',
    })
    if (!ok) return
    setRestoring(v)
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: v }),
      })
      const j = (await res.json()) as { profile: Partial<Draft>; version: number; conflicts: LockedConflict[] }
      apply(j.profile, j.version, j.conflicts)
      setJustSaved(true)
      toast.success(`Version ${v} restored as version ${j.version}.`)
      void loadVersions()
      // The alerts block reads the same stored row: let it re-read.
      window.dispatchEvent(new CustomEvent(PROFILE_CHANGED, { detail: { agentKey } }))
    } catch (err) {
      console.error('[train-agent] restore failed', err)
      toast.error(errorText(err, 'Could not restore. Nothing was changed.'))
    } finally {
      setRestoring(null)
    }
  }

  if (error && !loaded) {
    return <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-[12.5px] text-rose-700">{error}</div>
  }
  if (!loaded) return <div className="h-24 animate-pulse rounded-xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const idp = `train-${agentKey}`
  return (
    <section aria-labelledby={`${idp}-title`} className="rounded-xl border border-slate-200 p-3.5 sm:p-4">
      <h4 id={`${idp}-title`} className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
        <GraduationCap className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
        Train your agent
        {version > 0 && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">Version {version}</span>}
      </h4>
      <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">
        Tell the agent about your business. It follows this after its built-in rules and never lets it change sending limits, opt-outs, working hours or what it may promise.
      </p>
      {!canEdit && <p className="mt-2 text-[12px] text-slate-500">Only an owner or admin can change this.</p>}

      {canEdit && templates.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
          <label className="block min-w-0 flex-1">
            <span className="text-[12px] font-medium text-slate-600">Start from a template</span>
            <select value={templateKey} disabled={!editable} onChange={(e) => setTemplateKey(e.target.value)} className={FIELD}>
              <option value="">Choose your kind of business…</option>
              {templates.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
          </label>
          <Button type="button" variant="outline" disabled={!editable || !templateKey} onClick={() => void applyTemplate()} className="h-10 sm:mb-0">
            Fill the fields
          </Button>
        </div>
      )}

      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <label className="block min-w-0">
          <span className="text-[12px] font-medium text-slate-600">Type of business</span>
          <input
            name={`${idp}-industry`} autoComplete="off" value={draft.industry} maxLength={LIMITS.industry} disabled={!editable}
            onChange={(e) => set('industry', e.target.value)} placeholder="e.g. training institute" className={FIELD}
          />
        </label>
        <label className="block min-w-0">
          <span className="text-[12px] font-medium text-slate-600">Tone</span>
          <select value={draft.tone} disabled={!editable} onChange={(e) => set('tone', e.target.value as Tone)} className={FIELD}>
            {TONES.map((t) => <option key={t} value={t}>{TONE_LABEL[t]}</option>)}
          </select>
        </label>
        <label className="block min-w-0">
          <span className="text-[12px] font-medium text-slate-600">Reply language</span>
          <select value={draft.reply_language} disabled={!editable} onChange={(e) => set('reply_language', e.target.value as ReplyLanguage)} className={FIELD}>
            {REPLY_LANGUAGES.map((l) => <option key={l} value={l}>{LANGUAGE_LABEL[l]}</option>)}
          </select>
        </label>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <ListEditor
          id={`${idp}-hot`} label="A lead is hot when" hint="What the customer says or does that shows they are ready."
          items={draft.hot_rules} max={LIMITS.hot_rules.items} maxChars={LIMITS.hot_rules.chars} placeholder="e.g. Asks for a visit or a demo"
          disabled={!editable} onChange={(v) => set('hot_rules', v)}
        />
        <ListEditor
          id={`${idp}-questions`} label="Questions to find out" hint="What you want to know about every lead."
          items={draft.qualification_questions} max={LIMITS.questions.items} maxChars={LIMITS.questions.chars} placeholder="e.g. Which course do they want?"
          disabled={!editable} onChange={(v) => set('qualification_questions', v)}
        />
        <ListEditor
          id={`${idp}-focus`} label="Products or services to focus on" hint="What you most want to sell."
          items={draft.focus_products} max={LIMITS.focus_products.items} maxChars={LIMITS.focus_products.chars} placeholder="e.g. Weekend batch"
          disabled={!editable} onChange={(v) => set('focus_products', v)}
        />
        <ListEditor
          id={`${idp}-never`} label="Never say" hint="Words or phrases the agent must not use."
          items={draft.never_say} max={LIMITS.never_say.items} maxChars={LIMITS.never_say.chars} placeholder="e.g. cheap"
          disabled={!editable} onChange={(v) => set('never_say', v)}
        />
      </div>

      <label className="mt-4 block">
        <span className="flex items-center justify-between gap-3 text-[12px] font-medium text-slate-600">
          Notes about your business
          <span className={`tabular-nums text-[11px] ${draft.instructions.length > LIMITS.instructions ? 'text-rose-600' : 'text-slate-400'}`}>
            {draft.instructions.length} / {LIMITS.instructions}
          </span>
        </span>
        <Textarea
          name={`${idp}-instructions`} value={draft.instructions} disabled={!editable} rows={5}
          onChange={(e) => set('instructions', e.target.value)}
          placeholder="Who your customers are, how you like to talk to them, what to do next with a hot lead…"
          aria-invalid={draft.instructions.length > LIMITS.instructions}
          className="mt-1.5 min-h-28 text-[13px]"
        />
      </label>

      {conflicts.length > 0 && (
        <div role="alert" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[12.5px] text-amber-800">
          <p className="font-semibold">Some lines cannot be followed</p>
          <ul className="mt-1.5 space-y-1.5">
            {conflicts.map((c, i) => (
              <li key={i} className="min-w-0">
                <span className="block break-words">{c.field}: “{c.text}”</span>
                <span className="block text-amber-700">{c.warning}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {canEdit && newerExists && (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[12.5px] text-amber-800">
          <span className="mr-auto">Someone else saved newer wording. Your changes are still here and were not saved.</span>
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void loadNewer()}>Load newer version</Button>
        </div>
      )}

      {canEdit && (dirty || justSaved) && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {dirty ? (
            <>
              <span className="mr-auto text-[12px] text-slate-500">Unsaved changes</span>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setDraft(savedDraft)}>Discard</Button>
              <Button type="button" disabled={saving || draft.instructions.length > LIMITS.instructions} onClick={() => void save()}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {saving ? 'Saving…' : 'Save changes'}
              </Button>
            </>
          ) : (
            <span role="status" className="text-[12px] font-medium text-emerald-700">Saved</span>
          )}
        </div>
      )}

      <details className="group mt-4 rounded-xl border border-slate-200/80">
        <summary className="flex min-h-10 cursor-pointer items-center gap-2 px-3 text-[12.5px] font-semibold text-slate-700 focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:outline-none">
          <History className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
          Version history
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">{versions.length}</span>
        </summary>
        <div className="border-t border-slate-100 px-3 py-2">
          {versions.length === 0 ? (
            <p className="py-1 text-[12px] text-slate-500">Nothing saved yet. Each time you save, the version is kept here.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {versions.map((v) => (
                <li key={v.version} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] font-semibold text-slate-700">Version {v.version}{v.version === version ? ' (current)' : ''}</p>
                    <p className="break-words text-[11.5px] text-slate-500">
                      {new Date(v.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })} · {v.summary}
                    </p>
                  </div>
                  {canEdit && v.version !== version && (
                    <Button type="button" variant="outline" size="sm" disabled={restoring !== null || saving || dirty} onClick={() => void restore(v.version)} aria-label={`Restore version ${v.version}`}>
                      {restoring === v.version && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
                      Restore
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canEdit && dirty && versions.length > 0 && <p className="pb-1 text-[11px] text-slate-400">Save or discard your changes to restore a version.</p>}
        </div>
      </details>
    </section>
  )
}
