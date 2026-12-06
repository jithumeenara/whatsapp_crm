'use client';

/**
 * Two read-only helpers for the Training tab's entry dialog:
 *
 *  - EntryChunks: the pieces the entry is cut into for the assistant, so
 *    nobody has to guess why a long text answers badly.
 *  - EntryVersions: the last 20 saved contents of a text, document or Q&A
 *    entry, with Restore (the dialog is admin-only already). Restore
 *    keeps what is there now as a version first, then writes the chosen
 *    one back through the ordinary PATCH route, so the usual rules apply.
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, History, Loader2, RotateCcw, Scissors } from 'lucide-react';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { AiButton, AiHint, AiNotice } from './ui-kit';

interface Chunk { n: number; title: string; text: string; characters: number }
interface VersionStub { id: string; created_at: string; name: string | null; preview: string | null }

export const VERSIONED_KINDS = new Set(['qa', 'text', 'document']);

export function EntryChunks({ itemId }: { itemId: string }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ loading: boolean; error: string; total: number; chunks: Chunk[] } | null>(null);
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!open || state) return;
    const seq = ++loadSeq.current;
    apiFetch(`/api/ai-knowledge/insights/chunks?id=${itemId}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { total?: number; chunks?: Chunk[] }) => {
        if (seq === loadSeq.current) setState({ loading: false, error: '', total: d.total ?? 0, chunks: d.chunks ?? [] });
      })
      .catch((err) => {
        console.error('[training] chunks failed:', err);
        if (seq === loadSeq.current) setState({ loading: false, error: errorText(err, 'Could not load the pieces.'), total: 0, chunks: [] });
      });
  }, [open, state, itemId]);

  return (
    <div className="rounded-xl ring-1 ring-slate-200/90">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-[13px] font-medium text-slate-700"
      >
        <Scissors className="h-4 w-4 text-slate-400" aria-hidden="true" />
        <span className="flex-1">How the assistant sees this entry</span>
        <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="space-y-2 border-t border-slate-100 p-3">
          {!state || state.loading ? (
            <div className="flex items-center gap-2 text-[12.5px] text-slate-500" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading the pieces…
            </div>
          ) : state.error ? (
            <AiNotice tone="error">{state.error}</AiNotice>
          ) : state.chunks.length === 0 ? (
            <AiHint>Nothing to show yet. This entry has no text of its own.</AiHint>
          ) : (
            <>
              <AiHint>
                {state.total} piece{state.total === 1 ? '' : 's'}. The assistant is given the pieces that match a question, not the whole entry.
                {state.total > state.chunks.length ? ` Showing the first ${state.chunks.length}.` : ''}
              </AiHint>
              <ol className="max-h-64 space-y-1.5 overflow-auto">
                {state.chunks.map((c) => (
                  <li key={c.n} className="rounded-lg bg-slate-50 px-2.5 py-2">
                    <p className="text-[11px] text-slate-400">Piece {c.n} · {c.characters.toLocaleString('en-IN')} characters</p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-slate-700">{c.text}</p>
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function EntryVersions({
  itemId, kind, onRestored,
}: { itemId: string; kind: string; onRestored: () => void }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<VersionStub[] | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!open || versions) return;
    const seq = ++loadSeq.current;
    apiFetch(`/api/ai-knowledge/versions?item_id=${itemId}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { versions?: VersionStub[] }) => { if (seq === loadSeq.current) setVersions(d.versions ?? []); })
      .catch((err) => {
        console.error('[training] versions failed:', err);
        if (seq === loadSeq.current) { setError(errorText(err, 'Could not load earlier versions.')); setVersions([]); }
      });
  }, [open, versions, itemId]);

  async function restore(id: string) {
    if (busyId) return;
    setBusyId(id);
    setError('');
    try {
      const full = await apiFetch(`/api/ai-knowledge/versions?item_id=${itemId}&version_id=${id}`, { cache: 'no-store' }).then((r) => r.json());
      const v = full.version as { name: string | null; question: string | null; answer: string | null; content: string | null };
      // What is there now is kept first, so a restore can itself be undone.
      await apiFetch('/api/ai-knowledge/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_id: itemId }),
      });
      await apiFetch(`/api/ai-knowledge/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(v.name ? { name: v.name } : {}),
          ...(kind === 'qa' ? { question: v.question ?? '', answer: v.answer ?? '' } : { content: v.content ?? '' }),
        }),
      });
      onRestored();
    } catch (err) {
      console.error('[training] restore failed:', err);
      setError(errorText(err, 'Could not restore that version.'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="rounded-xl ring-1 ring-slate-200/90">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-[13px] font-medium text-slate-700"
      >
        <History className="h-4 w-4 text-slate-400" aria-hidden="true" />
        <span className="flex-1">Earlier versions</span>
        <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="space-y-2 border-t border-slate-100 p-3">
          {error && <AiNotice tone="error">{error}</AiNotice>}
          {!versions ? (
            <div className="flex items-center gap-2 text-[12.5px] text-slate-500" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
            </div>
          ) : versions.length === 0 ? (
            <AiHint>No earlier versions yet. One is kept each time you save a change. The last 20 are kept.</AiHint>
          ) : (
            <ul className="max-h-64 space-y-1.5 overflow-auto">
              {versions.map((v) => (
                <li key={v.id} className="flex items-start gap-2 rounded-lg bg-slate-50 px-2.5 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] text-slate-400">{new Date(v.created_at).toLocaleString()}</p>
                    <p className="line-clamp-2 break-words text-[12px] text-slate-700">{v.preview || v.name || '(empty)'}</p>
                  </div>
                  <AiButton tone="ghost" onClick={() => restore(v.id)} disabled={!!busyId}>
                    {busyId === v.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
                    Restore
                  </AiButton>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
