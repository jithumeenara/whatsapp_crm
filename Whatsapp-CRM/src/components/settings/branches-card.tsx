'use client';

/**
 * Settings → Channels → Branches (owners and admins): name the offices or
 * shops, rename them and switch them off. A branch is never deleted — a
 * switched-off branch's leads show as "Unassigned" in the Branch report.
 * Each WhatsApp number then picks its branch (BranchPicker below).
 *
 * apiFetch so "saved" shows only after the server says so (rule 7); the
 * buttons lock while a request runs (rule 6).
 */

import { useState } from 'react';
import { toast } from 'sonner';
import { Building2, Check, Loader2, Pencil, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { apiFetch, errorText } from '@/lib/api-fetch';

export interface BranchItem { id: string; name: string; is_active: boolean }

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function BranchesCard({ branches, onChanged }: Readonly<{ branches: BranchItem[]; onChanged: () => void | Promise<void> }>) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  async function add() {
    if (busy || !name.trim()) return;
    setBusy('new');
    try {
      await apiFetch('/api/branches', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ name }) });
      setName('');
      toast.success('Branch added.');
      await onChanged();
    } catch (err) {
      console.error('[branches] add failed:', err);
      toast.error(errorText(err, 'Could not add the branch.'));
    } finally {
      setBusy(null);
    }
  }

  async function patch(id: string, body: { name?: string; is_active?: boolean }, done: string) {
    if (busy) return;
    setBusy(id);
    try {
      await apiFetch(`/api/branches/${id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(body) });
      setEditing(null);
      toast.success(done);
      await onChanged();
    } catch (err) {
      console.error('[branches] save failed:', err);
      toast.error(errorText(err, 'Could not save the branch.'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="branches-title" className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3 sm:px-5">
        <Building2 className="h-4 w-4 text-slate-500" aria-hidden="true" />
        <h3 id="branches-title" className="text-[14px] font-semibold text-slate-800">Branches</h3>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600 tabular-nums">{branches.length}</span>
      </header>
      <div className="space-y-3 p-4 sm:p-5">
        <p className="text-[12.5px] leading-relaxed text-slate-600">
          Have more than one office or shop? Add them here, then choose a branch for each WhatsApp number below. Leads that come in on a number count for its branch in Reports.
        </p>
        {branches.length === 0 ? (
          <p className="rounded-xl bg-slate-50 px-3 py-2.5 text-[12.5px] text-slate-600">No branches yet. Add your first one below.</p>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {branches.map((b) => (
              <li key={b.id} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2">
                {editing === b.id ? (
                  <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={(e) => { e.preventDefault(); void patch(b.id, { name: draft }, 'Name saved.'); }}>
                    <label htmlFor={`branch-name-${b.id}`} className="sr-only">Branch name</label>
                    <Input id={`branch-name-${b.id}`} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={80} autoFocus className="h-9 min-w-0 flex-1" />
                    <Button type="submit" size="icon-sm" variant="ghost" aria-label="Save name" disabled={busy === b.id}><Check className="h-4 w-4" aria-hidden="true" /></Button>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label="Cancel" onClick={() => setEditing(null)}><X className="h-4 w-4" aria-hidden="true" /></Button>
                  </form>
                ) : (
                  <>
                    <span className={`min-w-0 flex-1 truncate text-[13.5px] font-medium ${b.is_active ? 'text-slate-800' : 'text-slate-400 line-through'}`} title={b.name}>{b.name}</span>
                    <Button size="icon-xs" variant="ghost" aria-label={`Rename ${b.name}`} onClick={() => { setEditing(b.id); setDraft(b.name); }}>
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                    </Button>
                    <label className="flex items-center gap-2 text-[12px] text-slate-600">
                      {busy === b.id && <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                      <Switch checked={b.is_active} disabled={busy !== null} aria-label={`${b.name} is on`}
                        onCheckedChange={(on: boolean) => void patch(b.id, { is_active: on }, on ? 'Branch switched on.' : 'Branch switched off.')} />
                      {b.is_active ? 'On' : 'Off'}
                    </label>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label htmlFor="new-branch" className="sr-only">New branch name</label>
          <Input id="new-branch" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Branch name, for example Kochi" className="h-9 min-w-0 flex-1 basis-48" />
          <Button type="submit" size="sm" disabled={busy !== null || !name.trim()}>
            {busy === 'new' ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Plus aria-hidden="true" />}
            Add branch
          </Button>
        </form>
        <p className="text-[11.5px] text-slate-500">Switching a branch off never deletes anything. Its leads show as Unassigned in the Branch report.</p>
      </div>
    </section>
  );
}

/** The branch of one WhatsApp number (or one lead): a plain select that saves on change. */
export function BranchPicker({
  label, value, branches, disabled, onPick, emptyLabel = 'No branch',
}: Readonly<{ label: string; value: string | null; branches: BranchItem[]; disabled?: boolean; onPick: (id: string | null) => void; emptyLabel?: string }>) {
  const options = branches.filter((b) => b.is_active || b.id === value);
  return (
    <label className="flex min-w-0 items-center gap-2 text-[12px] text-slate-600">
      <span className="shrink-0">{label}</span>
      <select
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => onPick(e.target.value || null)}
        className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 text-[13px] text-slate-800 focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60"
      >
        <option value="">{emptyLabel}</option>
        {options.map((b) => <option key={b.id} value={b.id}>{b.name}{b.is_active ? '' : ' (off)'}</option>)}
      </select>
    </label>
  );
}
