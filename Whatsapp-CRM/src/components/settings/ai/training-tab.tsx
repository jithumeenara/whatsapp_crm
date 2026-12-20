'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  FileText, MessageSquare, Link2, StickyNote, Database, Sheet, Plus, Search, Filter,
  Loader2, RefreshCw, Trash2, MoreHorizontal, CheckCircle2, AlertTriangle, Clock,
  EyeOff, ChevronLeft, ChevronRight, Upload, X, Sparkles, Lock, Users, ShieldCheck,
  Pencil, Bot,
} from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SearchModelSetting } from './search-model-setting';
import { GoogleSheetChooser } from '@/components/shared/google-sheet-chooser';
import { GoogleSheetsIcon } from '@/components/shared/google-icons';
import { pickGoogleSpreadsheet } from '@/lib/google/picker-client';
import { ApiError, apiFetch, errorText } from '@/lib/api-fetch';
import { UPLOAD_ACCEPT, UPLOAD_HINT, MAX_UPLOAD_BYTES, MAX_IMAGE_BYTES, MB, uploadSizeProblem } from '@/lib/ai/knowledge-insights/upload-limits';
import { EntryChunks, EntryVersions, VERSIONED_KINDS } from './entry-chunks-versions';
import {
  AiButton, AiCard, AiCardHeader, AiIconTile, AiBadge, AiInput, AiTextarea, AiLabel, AiHint, AiNotice,
  AiMenu, AiMenuTrigger, AiMenuContent, AiMenuItem, AiMenuSeparator,
  AiModal, AiModalHeader, AiModalBody, AiModalFooter, AiSegmented,
} from './ui-kit';
import { SitePagesPicker } from './site-pages-picker';

/**
 * Screen 4 — the knowledge base, backed by real rows
 * (ai_knowledge_items) rather than the two JSON blobs this used to be.
 *
 * Five ways in (type a Q&A pair, upload a document, sync a web page,
 * paste notes, connect a Data Store table), one table out, and the
 * retrieval settings that decide how any of it reaches a reply.
 */

export interface KnowledgeItem {
  id: string;
  kind: 'qa' | 'document' | 'website' | 'text' | 'database' | 'sheet' | 'chatbot';
  name: string;
  source: string;
  audience: string;
  description: string | null;
  question: string | null;
  answer: string | null;
  source_url: string | null;
  source_ref: string | null;
  /** A table of people's submissions: never given to customers. */
  customer_blocked?: boolean;
  status: string;
  last_error: string | null;
  last_synced_at: string | null;
  effective_from: string | null;
  effective_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface TrainingTabProps {
  knowledgeBaseEnabled: boolean;
  onKnowledgeBaseEnabledChange: (v: boolean) => void;
  retrievalMode: string;
  onRetrievalModeChange: (v: string) => void;
  maxContextResults: number;
  onMaxContextResultsChange: (v: number) => void;
  autoSyncWebsite: boolean;
  onAutoSyncWebsiteChange: (v: boolean) => void;
  semanticSearchAvailable: boolean;
  /** Persists the settings above (the page's shared save). */
  onSaveSettings: () => Promise<boolean>;
  savingSettings: boolean;
  /** Rendered under Training Settings in the right-hand rail. The
   *  behaviour settings live here rather than in a full-width block
   *  below the grid, which left the rail ending short beside a very
   *  tall knowledge table. */
  rail?: ReactNode;
}

type AddKind = 'qa' | 'document' | 'website' | 'text' | 'database' | 'sheet' | 'chatbot';

const SOURCE_CARDS: Array<{ kind: AddKind; label: string; blurb: string; Icon: typeof FileText; tint: string }> = [
  { kind: 'document', label: 'Documents', blurb: 'Upload files, PDFs, policies, etc.', Icon: FileText, tint: 'bg-[#EEF0FF] text-[#4A5CE8]' },
  { kind: 'qa', label: 'Q&A Pairs', blurb: 'Add common questions and answers.', Icon: MessageSquare, tint: 'bg-emerald-50 text-emerald-700' },
  { kind: 'website', label: 'Website', blurb: 'Sync from your website URLs.', Icon: Link2, tint: 'bg-violet-50 text-violet-600' },
  { kind: 'text', label: 'Text / Notes', blurb: 'Add custom instructions and context.', Icon: StickyNote, tint: 'bg-amber-50 text-amber-700' },
  { kind: 'database', label: 'Database', blurb: 'Connect to your data (optional).', Icon: Database, tint: 'bg-rose-50 text-rose-700' },
  { kind: 'sheet', label: 'Google Sheet', blurb: 'Keep the sheet; the bot re-reads it.', Icon: Sheet, tint: 'bg-sky-50 text-sky-700' },
  { kind: 'chatbot', label: 'Chatbot', blurb: 'Let the assistant answer from a bot you built.', Icon: Bot, tint: 'bg-teal-50 text-teal-700' },
];

const KIND_LABEL: Record<string, string> = {
  qa: 'Q&A',
  document: 'Document',
  website: 'Website',
  text: 'Text',
  database: 'Database',
  sheet: 'Google Sheet',
  chatbot: 'Chatbot',
};

const PAGE_SIZE = 8;

/** Who an entry may be said to. 'internal' is the boundary the customer
 *  reply path enforces — such an entry is never loaded into a
 *  customer-facing prompt at all, so it cannot be quoted back. */
const AUDIENCES = [
  { value: 'customer', label: 'Customers', hint: 'Safe to say to a customer on any channel.' },
  { value: 'internal', label: 'Staff only', hint: 'Never sent to a customer. Admin Test can still find it.' },
  { value: 'both', label: 'Both', hint: 'Used in customer replies and internal answers.' },
] as const;

/**
 * Says out loud when an entry is being skipped for a date.
 *
 * Its status still reads "trained", because it is — it is embedded and
 * correct, it simply isn't true yet or isn't true any more. Without this
 * the table shows a healthy row while the assistant refuses to mention
 * it, and the obvious conclusion is that the assistant is broken.
 */
function ValidityPill({
  from,
  until,
  now,
}: {
  from: string | null;
  until: string | null;
  /** Taken once when the list loaded. Reading the clock during render
   *  makes the same row disagree with itself between paints. */
  now: number;
}) {
  if (!from && !until) return null;
  const startsAt = from ? new Date(from).getTime() : null;
  const endsAt = until ? new Date(until).getTime() : null;

  if (endsAt !== null && endsAt < now) {
    return (
      <span className="rounded-lg bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">
        Lapsed {formatDate(until)}
      </span>
    );
  }
  if (startsAt !== null && startsAt > now) {
    return (
      <span className="rounded-lg bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700">
        From {formatDate(from)}
      </span>
    );
  }
  if (endsAt !== null) {
    return (
      <span className="rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
        Until {formatDate(until)}
      </span>
    );
  }
  return null;
}

function AudiencePill({ audience, blocked }: { audience: string; blocked?: boolean }) {
  if (blocked) {
    return (
      <AiBadge tone="amber">
        <Lock className="h-3 w-3" />
        <span title="This holds people's own details — registrations, form entries or a list of phone numbers — so customers are never given it.">
          Staff only · people&apos;s details
        </span>
      </AiBadge>
    );
  }
  if (audience === 'internal') {
    return (
      <AiBadge tone="amber">
        <Lock className="h-3 w-3" />
        Staff only
      </AiBadge>
    );
  }
  if (audience === 'both') {
    return (
      <AiBadge tone="indigo">
        <Users className="h-3 w-3" />
        Both
      </AiBadge>
    );
  }
  return (
    <AiBadge tone="slate">
      <MessageSquare className="h-3 w-3" />
      Customers
    </AiBadge>
  );
}

function StatusPill({ status, error }: { status: string; error: string | null }) {
  if (status === 'trained') {
    return (
      <AiBadge tone="emerald">
        <CheckCircle2 className="h-3.5 w-3.5" />
        Trained
      </AiBadge>
    );
  }
  if (status === 'failed') {
    return (
      <span title={error ?? undefined}>
        <AiBadge tone="rose">
          <AlertTriangle className="h-3.5 w-3.5" />
          Failed
        </AiBadge>
      </span>
    );
  }
  if (status === 'disabled') {
    return (
      <AiBadge tone="slate">
        <EyeOff className="h-3.5 w-3.5" />
        Disabled
      </AiBadge>
    );
  }
  return (
    <AiBadge tone="amber">
      <Clock className="h-3.5 w-3.5" />
      Not trained
    </AiBadge>
  );
}

/** One control in the settings row. The fixed control height is what
 *  keeps the four columns aligned when their labels and hints wrap to
 *  different numbers of lines. */
function SettingBlock({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col rounded-xl bg-slate-50/70 p-3.5 ring-1 ring-slate-200/60">
      <AiLabel className="mb-2">{label}</AiLabel>
      {children}
      <AiHint className="mt-2">{hint}</AiHint>
    </div>
  );
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
}

export function TrainingTab(props: TrainingTabProps) {
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  // Stamped when a page of results arrives, so "lapsed" is decided once
  // per load rather than freshly on every re-render.
  const [loadedAt, setLoadedAt] = useState(() => Date.now());
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [audienceFilter, setAudienceFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');

  const [addKind, setAddKind] = useState<AddKind | null>(null);
  const [editing, setEditing] = useState<KnowledgeItem | null>(null);
  /** The entry waiting for "Delete it?" to be confirmed. */
  const [deleting, setDeleting] = useState<KnowledgeItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [training, setTraining] = useState(false);
  const [trainResult, setTrainResult] = useState('');
  // Account-wide, from the API. The warning below used to count the
  // rows on the current page, so it under-reported the moment the
  // knowledge base outgrew one page — and read "0 untrained" while a
  // later page was full of them.
  const [statusCounts, setStatusCounts] = useState<Record<string, number>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setListError('');
    try {
      const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
      if (query.trim()) params.set('q', query.trim());
      if (kindFilter) params.set('kind', kindFilter);
      if (audienceFilter) params.set('audience', audienceFilter);
      const res = await fetch(`/api/ai-knowledge?${params}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load the knowledge base.');
      setItems(data.items ?? []);
      setLoadedAt(Date.now());
      setTotal(data.total ?? 0);
      setStatusCounts(data.status_counts ?? {});
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Could not load the knowledge base.');
    } finally {
      setLoading(false);
    }
  }, [page, query, kindFilter, audienceFilter]);

  useEffect(() => {
    // Debounced so typing in the search box doesn't fire a request per
    // keystroke; filter/page changes go through the same path.
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const untrained = (statusCounts.pending ?? 0) + (statusCounts.failed ?? 0);
  const trained = statusCounts.trained ?? 0;

  async function runTraining() {
    setTraining(true);
    setTrainResult('');
    try {
      const res = await fetch('/api/ai-knowledge/sync', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Training failed.');
      // "0 embedded" was the message for the most common outcome of
      // all — everything already done — and it reads like a failure.
      if (!data.embedded && !data.failed && !data.deleted) {
        setTrainResult(
          trained > 0
            ? `Already up to date — all ${trained} ${trained === 1 ? 'entry is' : 'entries are'} searchable by meaning.`
            : 'Already up to date — nothing new to train on.',
        );
      } else {
        const bits: string[] = [];
        if (data.embedded) bits.push(`${data.embedded} newly embedded`);
        if (data.deleted) bits.push(`${data.deleted} removed`);
        if (data.failed) {
          // The reason, not just the number. Quota and timeout read very
          // differently to somebody deciding whether to press it again.
          bits.push(
            data.firstError
              ? `${data.failed} failed — ${data.firstError}`
              : `${data.failed} failed`,
          );
        }
        setTrainResult(bits.join(' · '));
      }
      await load();
    } catch (err) {
      setTrainResult(err instanceof Error ? err.message : 'Training failed.');
    } finally {
      setTraining(false);
    }
  }

  async function updateItem(id: string, body: Record<string, unknown>) {
    const res = await fetch(`/api/ai-knowledge/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) setListError(data.error ?? 'Update failed.');
    await load();
  }

  /** Delete only after the person confirms in the dialog; locked while it runs. */
  async function deleteItem(id: string) {
    if (deletingBusy) return;
    setDeletingBusy(true);
    try {
      const res = await fetch(`/api/ai-knowledge/${id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Could not delete (${res.status}).`);
      setDeleting(null);
      await load();
    } catch (err) {
      console.error('[training] delete failed:', err);
      setListError(err instanceof Error ? err.message : 'Could not delete that entry.');
      setDeleting(null);
    } finally {
      setDeletingBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="min-w-0 space-y-5">
        {/* ── Sources ── */}
        <AiCard className="p-5 sm:p-6">
          <AiCardHeader
            title={<span className="text-[16px] tracking-[-0.015em]">AI Training</span>}
            subtitle="Add your business knowledge so AI gives accurate and relevant answers."
            action={
              <AiButton onClick={runTraining} disabled={training}>
                {training ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                Train now
              </AiButton>
            }
          />

          {trainResult && (
            <AiNotice tone={trainResult.includes('failed') ? 'warning' : 'info'} className="mt-3">
              {trainResult}
            </AiNotice>
          )}
          {untrained > 0 && !training && (
            <AiNotice tone="warning" icon={<Clock className="h-3.5 w-3.5" />} className="mt-3">
              {untrained} {untrained === 1 ? 'entry is' : 'entries are'} saved but not embedded yet — they&apos;re still
              used by keyword matching, and &ldquo;Train now&rdquo; makes them searchable by meaning.
            </AiNotice>
          )}

          <div className="mt-4 grid grid-cols-1 gap-2.5 xs:grid-cols-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-5">
            {SOURCE_CARDS.map(({ kind, label, blurb, Icon, tint }) => (
              <button
                key={kind}
                type="button"
                onClick={() => setAddKind(kind)}
                className="group flex items-center gap-3 rounded-2xl bg-white p-3.5 text-left ring-1 ring-slate-200/70 transition-all duration-150 hover:ring-[#5B6CF9]/35 hover:shadow-[0_8px_20px_-12px_rgba(15,23,42,0.35)] xs:flex-col xs:items-start xs:gap-0 motion-safe:hover:-translate-y-0.5 motion-safe:active:translate-y-0"
              >
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset ring-white/0 ${tint}`}>
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-semibold text-slate-800 xs:mt-2.5">{label}</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">{blurb}</span>
                </span>
              </button>
            ))}
          </div>
        </AiCard>

        {/* ── Knowledge base table ── */}
        <AiCard>
          <div className="p-5 pb-4 sm:p-6 sm:pb-4">
            <AiCardHeader
              title="Knowledge Base"
              subtitle="Manage the information used by your AI assistant."
              action={
                <AiMenu>
                  <AiMenuTrigger className="inline-flex h-9 select-none items-center gap-2 rounded-xl bg-gradient-to-b from-[#6B7BFF] to-[#5B6CF9] px-4 text-[13px] font-semibold text-white shadow-[0_1px_2px_rgba(15,23,42,0.08),0_6px_16px_-6px_rgba(91,108,249,0.65)] outline-none transition-all duration-150 hover:from-[#5F70FB] hover:to-[#4E5FEE] focus-visible:ring-2 focus-visible:ring-[#5B6CF9]/35 focus-visible:ring-offset-2 motion-safe:active:translate-y-px">
                    <Plus className="h-4 w-4" />
                    Add Content
                  </AiMenuTrigger>
                  <AiMenuContent>
                    {SOURCE_CARDS.map(({ kind, label, blurb, Icon }) => (
                      <AiMenuItem
                        key={kind}
                        onClick={() => setAddKind(kind)}
                        icon={<Icon className="h-4 w-4" />}
                        title={label}
                        description={blurb}
                      />
                    ))}
                  </AiMenuContent>
                </AiMenu>
              }
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 px-5 pb-4 sm:px-6">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <AiInput
                value={query}
                onChange={(e) => { setQuery(e.target.value); setPage(1); }}
                placeholder="Search content…"
                className="h-9 pl-9"
              />
            </div>
            <Select value={audienceFilter || 'all'} onValueChange={(v) => { setAudienceFilter(!v || v === 'all' ? '' : v); setPage(1); }}>
              <SelectTrigger className="h-9 w-full min-w-[130px] rounded-xl border-slate-200 text-[13px] sm:w-[150px]">
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-slate-400" />
                  <SelectValue />
                </span>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Any audience</SelectItem>
                {AUDIENCES.map((a) => (
                  <SelectItem key={a.value} value={a.value}>{a.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={kindFilter || 'all'} onValueChange={(v) => { setKindFilter(!v || v === 'all' ? '' : v); setPage(1); }}>
              <SelectTrigger className="h-9 w-full min-w-[130px] rounded-xl border-slate-200 text-[13px] sm:w-[150px]">
                <span className="flex items-center gap-1.5">
                  <Filter className="h-3.5 w-3.5 text-slate-400" />
                  <SelectValue />
                </span>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                {Object.entries(KIND_LABEL).map(([k, label]) => (
                  <SelectItem key={k} value={k}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {listError && <AiNotice tone="error" className="mx-6 mb-4">{listError}</AiNotice>}

          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse">
              <thead>
                <tr className="border-y border-slate-100 bg-slate-50/70 text-left">
                  {['Name', 'Type', 'Audience', 'Updated', 'Status', ''].map((h) => (
                    <th key={h} className="px-5 py-2.5 text-[11.5px] font-semibold text-slate-500 sm:px-6">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {loading && (
                  <tr>
                    <td colSpan={6} className="px-6 py-10 text-center">
                      <Loader2 className="mx-auto h-5 w-5 animate-spin text-[#4A5CE8]" />
                    </td>
                  </tr>
                )}
                {!loading && items.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-6 py-10 text-center text-[13px] text-slate-500">
                      {query || kindFilter ? 'Nothing matches that.' : 'No knowledge added yet — start with one of the five sources above.'}
                    </td>
                  </tr>
                )}
                {!loading && items.map((item) => (
                  <tr key={item.id} className="border-b border-slate-50 transition-colors last:border-0 hover:bg-slate-50/60">
                    <td className="max-w-[260px] px-6 py-3">
                      <p className="truncate text-[13px] font-medium text-slate-800" title={item.name}>{item.name}</p>
                      {item.description && (
                        <p className="truncate text-[11px] text-slate-500" title={item.description}>{item.description}</p>
                      )}
                      {item.source_url && (
                        <p className="truncate text-[11px] text-slate-400" title={item.source_url}>{item.source_url}</p>
                      )}
                      {item.status === 'failed' && item.last_error && (
                        <p className="truncate text-[11px] text-rose-500" title={item.last_error}>{item.last_error}</p>
                      )}
                    </td>
                    <td className="px-6 py-3">
                      <span className="rounded-lg bg-slate-100 px-2 py-0.5 text-[11.5px] font-medium text-slate-600">
                        {KIND_LABEL[item.kind] ?? item.kind}
                      </span>
                    </td>
                    <td className="px-6 py-3"><AudiencePill audience={item.audience} blocked={item.customer_blocked} /></td>
                    <td className="px-6 py-3 text-[12.5px] text-slate-500">{formatDate(item.last_synced_at ?? item.updated_at)}</td>
                    <td className="px-6 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusPill status={item.status} error={item.last_error} />
                        <ValidityPill from={item.effective_from} until={item.effective_until} now={loadedAt} />
                      </div>
                    </td>
                    <td className="px-6 py-3 text-right">
                      <AiMenu>
                        <AiMenuTrigger
                          aria-label="Entry actions"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 outline-none transition-colors hover:bg-slate-100 hover:text-slate-600 focus-visible:ring-2 focus-visible:ring-[#5B6CF9]/35 data-[popup-open]:bg-slate-100 data-[popup-open]:text-slate-700"
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </AiMenuTrigger>
                        <AiMenuContent className="min-w-[200px]">
                          {/* First, because it is the one somebody looks
                              for. Until now a Q&A pair could be deleted
                              and re-typed but never corrected — a typo in
                              an answer meant losing the entry. */}
                          <AiMenuItem
                            onClick={() => setEditing(item)}
                            icon={<Pencil className="h-4 w-4" />}
                            title="Edit"
                            description={
                              item.kind === 'qa'
                                ? 'Change the question or answer'
                                : REMOTE_KINDS.has(item.kind)
                                  ? 'See its text, rename it, or change what it is for'
                                  : 'Change the text, name or purpose'
                            }
                          />
                          <AiMenuSeparator />
                          {REMOTE_KINDS.has(item.kind) && (
                            <AiMenuItem
                              onClick={() => updateItem(item.id, { resync: true })}
                              icon={<RefreshCw className="h-4 w-4" />}
                              title="Re-sync now"
                              description="Fetch the latest content"
                            />
                          )}
                          {AUDIENCES.filter((a) => a.value !== item.audience).map((a) => (
                            <AiMenuItem
                              key={a.value}
                              onClick={() => updateItem(item.id, { audience: a.value })}
                              icon={a.value === 'internal' ? <Lock className="h-4 w-4" /> : <Users className="h-4 w-4" />}
                              title={`Move to ${a.label}`}
                              description={a.hint}
                            />
                          ))}
                          <AiMenuSeparator />
                          <AiMenuItem
                            onClick={() => updateItem(item.id, { status: item.status === 'disabled' ? 'pending' : 'disabled' })}
                            icon={<EyeOff className="h-4 w-4" />}
                            title={item.status === 'disabled' ? 'Re-enable' : 'Disable'}
                            description={item.status === 'disabled' ? 'Use it in replies again' : 'Keep it, stop using it'}
                          />
                          <AiMenuSeparator />
                          <AiMenuItem
                            onClick={() => setDeleting(item)}
                            icon={<Trash2 className="h-4 w-4" />}
                            title="Delete"
                            tone="danger"
                          />
                        </AiMenuContent>
                      </AiMenu>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
            <p className="text-[12px] text-slate-500">
              {total === 0 ? 'No entries' : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total}`}
            </p>
            <div className="flex items-center gap-1">
              <AiButton
                tone="outline" size="sm"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="w-8 px-0"
                aria-label="Previous page"
              >
                <ChevronLeft className="h-4 w-4" />
              </AiButton>
              <span className="px-2 text-[12.5px] font-medium tabular-nums text-slate-700">{page} / {totalPages}</span>
              <AiButton
                tone="outline" size="sm"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="w-8 px-0"
                aria-label="Next page"
              >
                <ChevronRight className="h-4 w-4" />
              </AiButton>
            </div>
          </div>
        </AiCard>
      </div>

      {/* ── Training Settings — one full-width row ──
          Four independent controls, so they sit side by side rather than
          stacked in a column: the whole group is readable at a glance and
          each one gets room for its explanation underneath. */}
      <AiCard className="p-5 sm:p-6">
        <AiCardHeader
          title="Training Settings"
          subtitle="Control how your data is used by the AI."
          action={
            <AiButton onClick={props.onSaveSettings} disabled={props.savingSettings} tone="outline">
              {props.savingSettings ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Save settings
            </AiButton>
          }
        />

        <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <SettingBlock
            label="Use knowledge base"
            hint="AI will search your data before answering."
          >
            <div className="flex h-9 items-center">
              <Switch checked={props.knowledgeBaseEnabled} onCheckedChange={props.onKnowledgeBaseEnabledChange} />
            </div>
          </SettingBlock>

          <SettingBlock
            label="Retrieval mode"
            hint={
              props.semanticSearchAvailable
                ? 'Semantic Search also matches exact words and codes. "Meaning only" never does: if nothing is found by meaning, the AI says so instead of guessing from words.'
                : 'Semantic search needs a Gemini key — keyword matching is used until one is saved.'
            }
          >
            <Select value={props.retrievalMode} onValueChange={(v) => v && props.onRetrievalModeChange(v)}>
              <SelectTrigger className="h-9 w-full rounded-xl border-slate-200 text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Semantic Search (Recommended)</SelectItem>
                <SelectItem value="semantic">Meaning only (no word matching)</SelectItem>
                <SelectItem value="keyword">Keyword matching</SelectItem>
              </SelectContent>
            </Select>
          </SettingBlock>

          <SettingBlock label="Max context results" hint="Relevant chunks included in each prompt.">
            <Select
              value={String(props.maxContextResults)}
              onValueChange={(v) => v && props.onMaxContextResultsChange(Number(v))}
            >
              <SelectTrigger className="h-9 w-full rounded-xl border-slate-200 text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[3, 5, 8, 10, 15, 20].map((n) => (
                  <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingBlock>

          <SettingBlock label="Auto-sync website" hint="Re-fetch website entries daily.">
            <div className="flex h-9 items-center">
              <Switch checked={props.autoSyncWebsite} onCheckedChange={props.onAutoSyncWebsiteChange} />
            </div>
          </SettingBlock>
        </div>

        <SearchModelSetting available={props.semanticSearchAvailable} />
      </AiCard>

      {props.rail}

      {addKind && (
        <AddContentDialog
          kind={addKind}
          onClose={() => setAddKind(null)}
          onAdded={() => { setAddKind(null); setPage(1); load(); }}
        />
      )}

      {editing && (
        <EditContentDialog
          item={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); }}
        />
      )}

      {/* Deleting removes the entry and what the assistant learnt from it,
          so it is never one click: the app's own confirm popup first. */}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this knowledge entry?"
        description={
          deleting
            ? `“${deleting.name}” will be removed and the assistant will stop using it. This cannot be undone — to keep it but stop using it, choose Disable instead.`
            : undefined
        }
        confirmLabel={deletingBusy ? 'Deleting…' : 'Delete'}
        cancelLabel="Keep it"
        variant="destructive"
        onCancel={() => { if (!deletingBusy) setDeleting(null); }}
        onConfirm={() => { if (deleting) void deleteItem(deleting.id); }}
      />
    </div>
  );
}

/**
 * Correcting an entry that is already there.
 *
 * The gap this fills: every other action on a knowledge entry existed —
 * re-sync it, move it between audiences, disable it, delete it — and the
 * obvious one did not. A Q&A pair with a typo in the answer could only
 * be thrown away and typed again, which also threw away the embedding
 * it had already paid for.
 *
 * What can be changed depends on where the entry came from, and the
 * dialog says so rather than offering a box that will be overwritten.
 * A website or sheet entry's *content* belongs to the source; editing it
 * here would be undone by the next re-sync, so only its name, purpose,
 * audience and validity are editable. Everything else — a typed Q&A, an
 * uploaded document, a pasted note — is this app's own copy and fully
 * editable.
 *
 * Saving a change to indexed text sends the entry back to "Not trained",
 * which the API does on its own: the old embedding described the old
 * words, and leaving it in place would mean the assistant kept finding
 * the entry by a sentence nobody can read any more.
 */
function EditContentDialog({
  item,
  onClose,
  onSaved,
}: {
  item: KnowledgeItem;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(item.name ?? '');
  const [question, setQuestion] = useState(item.question ?? '');
  const [answer, setAnswer] = useState(item.answer ?? '');
  const [content, setContent] = useState('');
  /** The text as loaded, so an untouched box is not sent (and does not re-train). */
  const [loadedContent, setLoadedContent] = useState<string | null>(null);
  const [contentError, setContentError] = useState('');
  const [description, setDescription] = useState(item.description ?? '');
  const [audience, setAudience] = useState(item.audience ?? 'customer');
  const [effectiveFrom, setEffectiveFrom] = useState(toDateInput(item.effective_from));
  const [effectiveUntil, setEffectiveUntil] = useState(toDateInput(item.effective_until));
  const [busy, setBusy] = useState<null | 'save' | 'resync'>(null);
  const [error, setError] = useState('');

  /** Content is owned by the source for these, and would be overwritten
   *  by the next re-sync: shown, not edited. */
  const contentIsRemote = REMOTE_KINDS.has(item.kind);
  const hasBody = item.kind !== 'qa';

  // The list does not carry the text (it can be 200,000 characters), so
  // the full entry is read when the dialog opens.
  useEffect(() => {
    if (!hasBody) return;
    let live = true;
    fetch(`/api/ai-knowledge/${item.id}`, { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error ?? `Could not load the text (${res.status}).`);
        const text = typeof data?.item?.content === 'string' ? data.item.content : '';
        if (!live) return;
        setContent(text);
        setLoadedContent(text);
      })
      .catch((err) => {
        console.error('[training] load entry failed:', err);
        if (live) setContentError(err instanceof Error ? err.message : 'Could not load the text.');
      });
    return () => { live = false; };
  }, [item.id, hasBody]);

  async function save() {
    if (item.kind === 'qa' && (!question.trim() || !answer.trim())) {
      setError('A Q&A entry needs both a question and an answer.');
      return;
    }
    const contentChanged = hasBody && !contentIsRemote && loadedContent !== null && content !== loadedContent;
    if (contentChanged && !content.trim()) {
      setError('The text cannot be empty. Delete the entry instead if it is no longer needed.');
      return;
    }
    if (busy) return;
    setBusy('save');
    setError('');
    try {
      // Keep what is stored now as an earlier version, so Restore can bring
      // it back. A failure here must not block the save itself.
      if (VERSIONED_KINDS.has(item.kind)) {
        await apiFetch('/api/ai-knowledge/versions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ item_id: item.id }),
        }).catch((err) => console.error('[training] version not kept:', err));
      }
      const res = await fetch(`/api/ai-knowledge/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim() || undefined,
          ...(item.kind === 'qa' ? { question: question.trim(), answer: answer.trim() } : {}),
          ...(contentChanged ? { content } : {}),
          description: description.trim(),
          audience,
          effective_from: effectiveFrom || null,
          effective_until: effectiveUntil || null,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? `Could not save (${res.status}).`);
      onSaved();
    } catch (err) {
      console.error('[training] save entry failed:', err);
      setError(err instanceof Error ? err.message : 'Could not save that.');
    } finally {
      setBusy(null);
    }
  }

  async function resync() {
    if (busy) return;
    setBusy('resync');
    setError('');
    try {
      const res = await fetch(`/api/ai-knowledge/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resync: true, description: description.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? `Could not re-sync (${res.status}).`);
      onSaved();
    } catch (err) {
      console.error('[training] re-sync failed:', err);
      setError(err instanceof Error ? err.message : 'Could not re-sync.');
    } finally {
      setBusy(null);
    }
  }

  const bodyLabel = item.kind === 'document' ? 'Text read from the file' : 'Content';
  const preview = content.length > 4000 ? `${content.slice(0, 4000)}…` : content;

  return (
    <AiModal open onOpenChange={(v) => !v && onClose()} size="md">
      <div>
        <AiModalHeader
          icon={
            <AiIconTile tint="indigo" size="lg">
              <Pencil className="h-5 w-5" />
            </AiIconTile>
          }
          title="Edit entry"
          subtitle={
            contentIsRemote
              ? 'Its text comes from the source and is replaced on every re-sync. Change it at the source, then Re-sync now.'
              : 'Changing the text sends this back to Not trained, so the assistant re-reads it within a minute.'
          }
          onClose={onClose}
        />
        <AiModalBody className="space-y-4">
          <div className="space-y-1.5">
            <AiLabel>{item.kind === 'text' ? 'Title' : 'Name'}</AiLabel>
            <AiInput value={name} onChange={(e) => setName(e.target.value)} placeholder="What to call this entry" maxLength={200} />
          </div>

          {item.kind === 'qa' && (
            <>
              <div className="space-y-1.5">
                <AiLabel>Question</AiLabel>
                <AiTextarea rows={2} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="What a customer might ask" />
              </div>
              <div className="space-y-1.5">
                <AiLabel>Answer</AiLabel>
                <AiTextarea rows={5} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="What the assistant should say" />
              </div>
            </>
          )}

          {hasBody && (
            <div className="space-y-1.5">
              <AiLabel>{bodyLabel}</AiLabel>
              {contentError ? (
                <AiNotice tone="error" icon={<AlertTriangle className="h-4 w-4" />}>{contentError}</AiNotice>
              ) : loadedContent === null ? (
                <div className="flex h-40 items-center justify-center rounded-xl bg-slate-50 text-[12.5px] text-slate-500" role="status">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> Loading the text…
                </div>
              ) : contentIsRemote ? (
                <>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-3 text-[12px] leading-relaxed text-slate-700">{preview || 'Nothing has been read from the source yet.'}</pre>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <AiHint>{content.length.toLocaleString('en-IN')} characters, read from the source.</AiHint>
                    <AiButton tone="ghost" onClick={resync} disabled={!!busy}>
                      {busy === 'resync' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                      Re-sync now
                    </AiButton>
                  </div>
                </>
              ) : (
                <>
                  <AiTextarea rows={10} value={content} onChange={(e) => setContent(e.target.value)} placeholder="Paste the details the AI should know…" />
                  <AiHint>{content.length.toLocaleString('en-IN')} of 200,000 characters.</AiHint>
                </>
              )}
            </div>
          )}

          <KnowledgeMetaFields
            kind={item.kind}
            description={description}
            onDescription={setDescription}
            audience={audience}
            onAudience={setAudience}
            effectiveFrom={effectiveFrom}
            onEffectiveFrom={setEffectiveFrom}
            effectiveUntil={effectiveUntil}
            onEffectiveUntil={setEffectiveUntil}
          />

          <div className="space-y-2 border-t border-slate-100 pt-4">
            <EntryChunks itemId={item.id} />
            {VERSIONED_KINDS.has(item.kind) && <EntryVersions itemId={item.id} kind={item.kind} onRestored={onSaved} />}
          </div>

          {error && <AiNotice tone="error" icon={<AlertTriangle className="h-4 w-4" />}>{error}</AiNotice>}
        </AiModalBody>
        <AiModalFooter>
          <AiButton tone="ghost" onClick={onClose} disabled={!!busy}>Cancel</AiButton>
          <AiButton onClick={save} disabled={!!busy || (hasBody && !contentIsRemote && loadedContent === null && !contentError)}>
            {busy === 'save' && <Loader2 className="h-4 w-4 animate-spin" />}
            Save changes
          </AiButton>
        </AiModalFooter>
      </div>
    </AiModal>
  );
}

/** Kinds whose text is fetched from a source and re-fetched on every sync. */
const REMOTE_KINDS = new Set<string>(['website', 'database', 'sheet', 'chatbot']);

/**
 * "What is this for?", "Who can this be said to?" and "When is this true?"
 * — one set of fields, so adding and editing an entry look the same.
 */
function KnowledgeMetaFields({
  kind, description, onDescription, audience, onAudience,
  effectiveFrom, onEffectiveFrom, effectiveUntil, onEffectiveUntil,
}: {
  kind: string;
  description: string;
  onDescription: (v: string) => void;
  audience: string;
  onAudience: (v: string) => void;
  effectiveFrom: string;
  onEffectiveFrom: (v: string) => void;
  effectiveUntil: string;
  onEffectiveUntil: (v: string) => void;
}) {
  return (
    <>
      <div className="space-y-1.5 border-t border-slate-100 pt-4">
        <AiLabel>What is this for?</AiLabel>
        <AiInput
          value={description}
          onChange={(e) => onDescription(e.target.value)}
          maxLength={2000}
          placeholder={
            kind === 'database'
              ? 'e.g. Course fees per programme — use for any pricing question'
              : kind === 'chatbot'
                ? 'e.g. How to reach our campus — use for any question about location or directions'
                : 'e.g. Our 2026 fee structure for all courses'
          }
        />
        <AiHint>
          Sent to the AI alongside the content, so it knows what this entry <em>is</em> rather than guessing from a
          fragment of it. The single most useful thing you can add for tables of numbers.
        </AiHint>
      </div>

      <div className="space-y-1.5">
        <AiLabel>Who can this be said to?</AiLabel>
        <div className="grid gap-2 xs:grid-cols-3" role="radiogroup" aria-label="Who can this be said to?">
          {AUDIENCES.map((a) => (
            <button
              key={a.value}
              type="button"
              role="radio"
              aria-checked={audience === a.value}
              onClick={() => onAudience(a.value)}
              className={[
                'rounded-xl p-2.5 text-left ring-1 transition-all duration-150',
                audience === a.value
                  ? 'bg-[#4A5CE8]/[0.05] ring-[#5B6CF9]/30'
                  : 'bg-white ring-slate-200/70 hover:ring-slate-300',
              ].join(' ')}
            >
              <span className={`block text-[12.5px] font-semibold ${audience === a.value ? 'text-[#4A5CE8]' : 'text-slate-700'}`}>
                {a.label}
              </span>
              <span className="mt-0.5 block text-[10.5px] leading-snug text-slate-500">{a.hint}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <AiLabel>When is this true? <span className="font-normal text-slate-400">(optional)</span></AiLabel>
        <div className="grid gap-2 xs:grid-cols-2">
          <label className="space-y-1">
            <span className="block text-[10.5px] font-medium text-slate-500">Start using it</span>
            <AiInput type="date" value={effectiveFrom} onChange={(e) => onEffectiveFrom(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="block text-[10.5px] font-medium text-slate-500">Stop using it</span>
            <AiInput type="date" value={effectiveUntil} onChange={(e) => onEffectiveUntil(e.target.value)} />
          </label>
        </div>
        <AiHint>
          Outside these dates the assistant never sees this entry at all — it is
          filtered out before anything is sent to the model, so it cannot be quoted
          by accident. Use it for anything with a closing date: a programme that
          stops taking registrations, an offer that ends, a fee list for one term.
          Leave either side blank for no limit.
        </AiHint>
      </div>
    </>
  );
}

/** A stored timestamp as the YYYY-MM-DD a date input expects. Anything
 *  unparseable becomes an empty box rather than "Invalid Date". */
function toDateInput(value: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** One dialog, five shapes — each source needs different inputs but the
 *  same create/close/refresh cycle. */
function AddContentDialog({ kind, onClose, onAdded }: { kind: AddKind; onClose: () => void; onAdded: () => void }) {
  const [name, setName] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [tableId, setTableId] = useState('');
  const [description, setDescription] = useState('');
  const [audience, setAudience] = useState('customer');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveUntil, setEffectiveUntil] = useState('');
  const [tables, setTables] = useState<Array<{ id: string; name: string }>>([]);
  const [bots, setBots] = useState<Array<{ id: string; name: string; status?: string }>>([]);
  const [canStart, setCanStart] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Google's file picker is open over the dialog. */
  const [picking, setPicking] = useState(false);
  const [pickedName, setPickedName] = useState('');
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  /** Website: one page, or several pages picked from the sitemap. */
  const [wholeSite, setWholeSite] = useState<'page' | 'site'>('page');
  const [sitePages, setSitePages] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  /** Not while pages are being added: the run would go on unseen. */
  const close = () => { if (!progress) onClose(); };

  useEffect(() => {
    if (kind === 'database') {
      fetch('/api/data-tables')
        .then((r) => (r.ok ? r.json() : { tables: [] }))
        .then((d) => setTables(d.tables ?? d ?? []))
        .catch(() => {});
      return;
    }
    if (kind === 'chatbot') {
      fetch('/api/chatbot')
        .then((r) => (r.ok ? r.json() : { chatbots: [] }))
        .then((d) => setBots(d.chatbots ?? []))
        .catch(() => {});
    }
  }, [kind]);

  /** Adds the picked sitemap pages one at a time through the normal
   *  route, so each is read, checked and audited like a single page. */
  async function addSitePages() {
    const total = sitePages.length;
    if (total === 0) throw new Error('Find the pages and tick at least one.');
    const failed: string[] = [];
    let added = 0;
    let lastError: unknown = null;
    let limited = false;
    setProgress({ done: 0, total });
    for (const page of sitePages) {
      if (limited) break;
      try {
        await apiFetch('/api/ai-knowledge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'website',
            source_url: page,
            description: description.trim() || undefined,
            audience,
            effective_from: effectiveFrom || null,
            effective_until: effectiveUntil || null,
          }),
        });
        added += 1;
      } catch (err) {
        console.error('[training] site page not added:', page, err);
        failed.push(page);
        lastError = err;
        // Too many adds in a short time: stop, the rest would be refused too.
        limited = err instanceof ApiError && err.status === 429;
      }
      setProgress({ done: added + failed.length, total });
    }
    if (limited) {
      const rest = total - added;
      if (added === 0) throw new Error('Too many pages were added in a short time. Wait ten minutes and try again.');
      toast.warning(`${added} of ${total} pages added. Too many in a short time: wait ten minutes, then add the other ${rest}.`, { duration: 12000 });
      return;
    }
    if (added === 0) throw new Error(`None of the pages could be added: ${errorText(lastError, 'the website did not answer.')}`);
    if (failed.length > 0) {
      toast.warning(`${added} of ${total} pages added. ${failed.length} could not be read and were skipped.`, { duration: 10000 });
    } else {
      toast.success(`${added} ${added === 1 ? 'page' : 'pages'} added`);
    }
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (kind === 'website' && wholeSite === 'site') {
        await addSitePages();
      } else if (kind === 'document') {
        const file = fileRef.current?.files?.[0];
        if (!file) throw new Error('Choose a file first.');
        const tooBig = uploadSizeProblem(file.name, file.type, file.size);
        if (tooBig) throw new Error(tooBig);
        const form = new FormData();
        form.append('file', file);
        if (name.trim()) form.append('name', name.trim());
        if (description.trim()) form.append('description', description.trim());
        form.append('audience', audience);
        if (effectiveFrom) form.append('effective_from', effectiveFrom);
        if (effectiveUntil) form.append('effective_until', effectiveUntil);
        // apiFetch throws the server's own message on a 4xx/5xx, so a refused
        // file is never reported as uploaded.
        const res = await apiFetch('/api/ai-knowledge/upload', { method: 'POST', body: form });
        // A list of people is saved for staff only; the uploader is told why, in plain words.
        const saved = (await res.json().catch(() => null)) as { notice?: unknown } | null;
        if (typeof saved?.notice === 'string') toast.info(saved.notice, { duration: 15000 });
      } else {
        const res = await fetch('/api/ai-knowledge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind,
            name: name.trim() || undefined,
            question: question.trim() || undefined,
            answer: answer.trim() || undefined,
            content: content.trim() || undefined,
            source_url: url.trim() || undefined,
            source_ref: tableId || undefined,
            ai_can_start: kind === 'chatbot' ? canStart : undefined,
            description: description.trim() || undefined,
            audience,
            effective_from: effectiveFrom || null,
            effective_until: effectiveUntil || null,
          }),
        });
        if (res.status === 429) throw new Error('Too many pages added in the last ten minutes. Wait a few minutes and try again.');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Could not add that.');
      }
      onAdded();
    } catch (err) {
      console.error('[training] add entry failed:', err);
      setError(errorText(err, 'Could not add that.'));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const title = SOURCE_CARDS.find((c) => c.kind === kind)?.label ?? 'Add content';

  const card = SOURCE_CARDS.find((c) => c.kind === kind);

  return (
    <AiModal open onOpenChange={(v) => !v && close()} size="sm" yieldToOverlay={picking}>
      <div>
        <AiModalHeader
          icon={
            card ? (
              <AiIconTile size="lg" className={card.tint}>
                <card.Icon className="h-5 w-5" />
              </AiIconTile>
            ) : undefined
          }
          title={title}
          subtitle={
            kind === 'document' ? 'Upload a PDF, Word file, picture or text file — its text is extracted and stored.'
            : kind === 'qa' ? 'A question a customer might ask, and the answer the bot should give.'
            : kind === 'chatbot' ? 'What the bot says becomes something the assistant can answer from too.'
            : kind === 'website' && wholeSite === 'site' ? 'Each page is fetched once now, and can be re-synced any time.'
            : kind === 'website' ? 'The page is fetched once now, and can be re-synced any time.'
            : kind === 'sheet' ? 'Keep maintaining the sheet where it is. Re-sync to pull the current rows.'
            : kind === 'text' ? 'Paste notes, policies or instructions in your own words.'
            : 'Pick a Data Store table — its records become searchable knowledge.'
          }
          onClose={close}
        />

        <AiModalBody className="space-y-4">
          {kind === 'qa' && (
            <>
              <div className="space-y-1.5">
                <AiLabel>Question</AiLabel>
                <AiInput
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="What are your working hours?"
                />
              </div>
              <div className="space-y-1.5">
                <AiLabel>Answer</AiLabel>
                <AiTextarea
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  rows={4}
                  placeholder="We're open 9am to 6pm, Monday to Saturday."
                />
              </div>
            </>
          )}

          {kind === 'document' && (
            <>
              <div className="space-y-1.5">
                <AiLabel>File</AiLabel>
                <input
                  autoComplete="off"
                  ref={fileRef}
                  type="file"
                  accept={UPLOAD_ACCEPT}
                  className="w-full cursor-pointer rounded-xl px-3 py-2.5 text-[12.5px] text-slate-600 ring-1 ring-slate-200/90 transition-shadow hover:ring-slate-300 file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:bg-[#EEF0FF] file:px-3 file:py-1.5 file:text-[12px] file:font-semibold file:text-[#4A5CE8]"
                />
                <AiHint>{UPLOAD_HINT}. Up to {MAX_UPLOAD_BYTES / MB} MB, pictures up to {MAX_IMAGE_BYTES / MB} MB. Scanned PDFs and pictures are read by the AI, which needs a Gemini key in Settings.</AiHint>
              </div>
              <div className="space-y-1.5">
                <AiLabel>Name (optional)</AiLabel>
                <AiInput
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Defaults to the file name"
                />
              </div>
            </>
          )}

          {kind === 'sheet' && (
            <div className="space-y-2">
              {/* The CRM's own sheet list first; a pasted link still works. */}
              <button
                type="button"
                onClick={() => setPicking(true)}
                className="flex w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3 text-left transition-all hover:border-emerald-300 hover:shadow-sm"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50">
                  <GoogleSheetsIcon className="h-6 w-6" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-semibold text-slate-800">
                    {url && pickedName ? pickedName : 'Choose from my Google Sheets'}
                  </span>
                  <span className="block truncate text-[11.5px] text-slate-500">
                    {url && pickedName ? 'Chosen — private sheets work, no sharing needed' : 'Private sheets work — no public link needed'}
                  </span>
                </span>
                <span className="shrink-0 rounded-lg bg-slate-50 px-2.5 py-1 text-[11.5px] font-semibold text-slate-600">
                  {url && pickedName ? 'Change' : 'Browse'}
                </span>
              </button>
              {picking && (
                <GoogleSheetChooser
                  subtitle="Its rows become knowledge the assistant can quote"
                  returnTo="/settings"
                  onClose={() => setPicking(false)}
                  onPickInGoogle={async () => {
                    try {
                      const picked = await pickGoogleSpreadsheet()
                      if (picked) {
                        setUrl(picked.url)
                        setPickedName(picked.name)
                        if (!name.trim()) setName(picked.name)
                      }
                    } catch (err) {
                      console.error('[training] Google picker failed:', err)
                    } finally {
                      setPicking(false)
                    }
                  }}
                  onChosen={(picked) => {
                    setUrl(picked.url)
                    setPickedName(picked.name)
                    if (!name.trim()) setName(picked.name)
                  }}
                />
              )}
              <div className="flex items-center gap-3 py-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                <span className="h-px flex-1 bg-slate-200" /> or paste a link <span className="h-px flex-1 bg-slate-200" />
              </div>
              <AiInput
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value)
                  setPickedName('')
                }}
                placeholder="https://docs.google.com/spreadsheets/d/..."
                className="font-mono"
              />
              {/* Said before they hit Save, because an unshared sheet is
                  the failure everyone hits first and Google returns its
                  sign-in page rather than an error. */}
              <AiHint>
                A pasted link needs Share &rarr; General access &rarr; &ldquo;Anyone with the link&rdquo; &rarr; Viewer.
                The first row is read as column names; each row becomes one line the assistant can quote.
              </AiHint>
            </div>
          )}

          {kind === 'website' && (
            <div className="space-y-1.5">
              <AiSegmented
                value={wholeSite}
                onChange={(v) => { if (busy) return; setWholeSite(v); setSitePages([]); setError(''); }}
                options={[
                  { value: 'page', label: 'One page' },
                  { value: 'site', label: 'Whole website' },
                ]}
              />
              <AiLabel htmlFor="add-website-url">{wholeSite === 'site' ? 'Website address' : 'Page URL'}</AiLabel>
              <AiInput
                id="add-website-url"
                type="url"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={url}
                onChange={(e) => { setUrl(e.target.value); if (wholeSite === 'site') setSitePages([]); }}
                placeholder={wholeSite === 'site' ? 'https://www.example.com' : 'https://www.example.com/admissions'}
                className="font-mono"
                disabled={busy}
              />
              {wholeSite === 'site' ? (
                <>
                  <AiHint>
                    Pages are found from the website&apos;s sitemap (up to 50, same website only). Each page is added
                    as its own entry and re-synced like any other.
                  </AiHint>
                  <SitePagesPicker key={url.trim()} url={url} selected={sitePages} onSelected={setSitePages} disabled={busy} />
                </>
              ) : (
                <AiHint>Pages built entirely by JavaScript may return no readable text.</AiHint>
              )}
            </div>
          )}

          {kind === 'text' && (
            <>
              <div className="space-y-1.5">
                <AiLabel>Title</AiLabel>
                <AiInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Refund policy" />
              </div>
              <div className="space-y-1.5">
                <AiLabel>Content</AiLabel>
                <AiTextarea
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  rows={8}
                  placeholder="Paste the details the AI should know…"
                />
              </div>
            </>
          )}

          {kind === 'chatbot' && (
            <div className="space-y-1.5">
              <AiLabel>Chatbot</AiLabel>
              <Select value={tableId || null} onValueChange={(v) => v && setTableId(v)}>
                <SelectTrigger className="h-10 w-full rounded-xl border-slate-200 text-[13px]">
                  <SelectValue placeholder={bots.length ? 'Choose a chatbot' : 'No chatbots found'} />
                </SelectTrigger>
                <SelectContent>
                  {bots.map((b) => (
                    <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <AiHint>
                Everything the bot <em>says</em> — its messages, button and list labels, the questions it asks —
                becomes knowledge the assistant can answer from, so a customer who never types the trigger word
                still gets the answer. Its conditions, tags and saves are ignored. Re-read automatically when you
                edit the bot.
              </AiHint>

              <label className="mt-2 flex items-start gap-2.5 rounded-xl bg-slate-50/70 p-3 ring-1 ring-slate-200/60">
                <Switch checked={canStart} onCheckedChange={setCanStart} />
                <span className="text-[12px] leading-relaxed text-slate-700">
                  Also let the assistant <strong>run</strong> this bot
                  <span className="mt-0.5 block text-[11.5px] text-slate-500">
                    When a customer asks for exactly what this bot does, they get the real thing — its buttons,
                    map links and images — instead of a written answer. The bot then takes over the conversation
                    until it finishes. Leave this off for a bot that collects payments or personal details.
                  </span>
                </span>
              </label>
            </div>
          )}

          {kind === 'database' && (
            <div className="space-y-1.5">
              <AiLabel>Data Store table</AiLabel>
              <Select value={tableId || null} onValueChange={(v) => v && setTableId(v)}>
                <SelectTrigger className="h-10 w-full rounded-xl border-slate-200 text-[13px]">
                  <SelectValue placeholder={tables.length ? 'Choose a table' : 'No tables found'} />
                </SelectTrigger>
                <SelectContent>
                  {tables.map((t) => (
                    <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <AiHint>
                Records are read once now and whenever you re-sync — up to 500 rows. Password-type fields are never
                included.
              </AiHint>
            </div>
          )}

          <KnowledgeMetaFields
            kind={kind}
            description={description}
            onDescription={setDescription}
            audience={audience}
            onAudience={setAudience}
            effectiveFrom={effectiveFrom}
            onEffectiveFrom={setEffectiveFrom}
            effectiveUntil={effectiveUntil}
            onEffectiveUntil={setEffectiveUntil}
          />

          {error && (
            <AiNotice tone="error" icon={<X className="h-3.5 w-3.5" />}>{error}</AiNotice>
          )}
        </AiModalBody>

        <AiModalFooter className="justify-end">
          <AiButton tone="outline" onClick={close} disabled={!!progress}>Cancel</AiButton>
          <AiButton onClick={submit} disabled={busy || (kind === 'website' && wholeSite === 'site' && sitePages.length === 0)}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : kind === 'document' ? <Upload className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {progress
              ? `Adding ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
              : kind === 'website' && wholeSite === 'site'
                ? `Add ${sitePages.length} ${sitePages.length === 1 ? 'page' : 'pages'}`
                : 'Add'}
          </AiButton>
        </AiModalFooter>
      </div>
    </AiModal>
  );
}
