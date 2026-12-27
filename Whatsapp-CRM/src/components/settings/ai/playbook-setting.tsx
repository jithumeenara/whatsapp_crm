'use client';

/**
 * "Industry playbook" (conversation-intelligence plan, S4; lib/ai/playbook.ts).
 * Pick the kind of business, adjust the ready-made playbook, switch it on.
 * One item per line in every list; the server cleans and caps everything.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Compass } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Action = string;
interface Item { key: string; label: string }
interface FirstStep { when: string; first: string; further: string; urgent: string }
interface Playbook {
  goal: string;
  find_out: Item[];
  buying_signals: string[];
  conversion: { action: Action; label: string };
  tone: string;
  escalate_when: string[];
  avoid: string[];
  glossary: Array<{ term: string; meaning: string }>;
  first_steps?: FirstStep[];
}
interface View {
  enabled: boolean;
  preset: string | null;
  playbook: Playbook | null;
  ready: boolean;
  suggested: string;
  presets: Array<{ id: string; label: string; playbook: Playbook }>;
  actions: Action[];
}

/** The editor keeps lists as text, one item per line. */
interface Draft {
  goal: string;
  findOut: string;
  signals: string;
  action: Action;
  actionLabel: string;
  tone: string;
  escalate: string;
  avoid: string;
  glossary: string;
  firstSteps: FirstStep[];
}

/** Rows of "when the customer… → start with…" (rebuild phase 3); the server caps them too. */
const MAX_FIRST_STEPS = 8;
const EMPTY_STEP: FirstStep = { when: '', first: '', further: '', urgent: '' };

const ACTION_LABEL: Record<string, string> = {
  booking: 'Booking',
  visit: 'Visit',
  quotation: 'Quotation',
  admission: 'Admission',
  order: 'Order',
  test_drive: 'Test drive',
  reservation: 'Reservation',
  callback: 'Call back',
};

const SELECT =
  'w-full min-h-9 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[12.5px] text-slate-800 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30';

function toDraft(p: Playbook): Draft {
  return {
    goal: p.goal,
    findOut: p.find_out.map((i) => i.label).join('\n'),
    signals: p.buying_signals.join('\n'),
    action: p.conversion.action,
    actionLabel: p.conversion.label,
    tone: p.tone,
    escalate: p.escalate_when.join('\n'),
    avoid: p.avoid.join('\n'),
    glossary: p.glossary.map((g) => `${g.term}: ${g.meaning}`).join('\n'),
    firstSteps: (p.first_steps ?? []).map((r) => ({ ...r })),
  };
}

const split = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);

function fromDraft(d: Draft, keysFrom: Playbook | null) {
  const known = new Map((keysFrom?.find_out ?? []).map((i) => [i.label, i.key]));
  return {
    goal: d.goal,
    // A line kept from before keeps its key, so memory still matches it.
    find_out: split(d.findOut).map((label) => (known.has(label) ? { key: known.get(label), label } : { label })),
    buying_signals: split(d.signals),
    conversion: { action: d.action, label: d.actionLabel },
    tone: d.tone,
    escalate_when: split(d.escalate),
    avoid: split(d.avoid),
    glossary: split(d.glossary).flatMap((l) => {
      const at = l.indexOf(':');
      return at > 0 ? [{ term: l.slice(0, at).trim(), meaning: l.slice(at + 1).trim() }] : [];
    }),
    // A row needs both "when" and "start with"; a half-filled row is dropped.
    first_steps: d.firstSteps
      .map((r) => ({ when: r.when.trim(), first: r.first.trim(), further: r.further.trim(), urgent: r.urgent.trim() }))
      .filter((r) => r.when && r.first),
  };
}

export function PlaybookSetting() {
  const [view, setView] = useState<View | null>(null);
  const [preset, setPreset] = useState<string>('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const id = useId();

  const apply = useCallback((v: View) => {
    setView(v);
    const chosen = v.preset ?? v.suggested;
    setPreset(chosen);
    const base = v.playbook ?? v.presets.find((p) => p.id === chosen)?.playbook ?? null;
    setDraft(base ? toDraft(base) : null);
  }, []);

  const load = useCallback(async () => {
    try {
      apply((await (await apiFetch('/api/ai-config/playbook', { cache: 'no-store' })).json()) as View);
    } catch (err) {
      console.error('[playbook-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the playbook.'));
    }
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  if (!view) return null;

  const presetPlaybook = view.presets.find((p) => p.id === preset)?.playbook ?? null;
  // The stored copy only belongs to the preset it was saved with.
  const savedCopy = view.preset === preset ? view.playbook : null;

  function choosePreset(next: string) {
    setPreset(next);
    const p = view!.presets.find((x) => x.id === next)?.playbook;
    if (p) setDraft(toDraft(view!.preset === next && view!.playbook ? view!.playbook : p));
  }

  async function save(enabled: boolean, withDraft: boolean) {
    if (saving) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/playbook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          preset: preset || null,
          playbook: withDraft && draft ? fromDraft(draft, savedCopy ?? presetPlaybook) : savedCopy,
        }),
      });
      apply((await res.json()) as View);
      setEditing(false);
      toast.success(withDraft ? 'Playbook saved' : enabled ? 'Playbook turned on' : 'Playbook turned off');
    } catch (err) {
      console.error('[playbook-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save the playbook.'));
    } finally {
      setSaving(false);
    }
  }

  const setStep = (i: number, key: keyof FirstStep, value: string) =>
    setDraft((d) => (d ? { ...d, firstSteps: d.firstSteps.map((r, j) => (j === i ? { ...r, [key]: value } : r)) } : d));

  const field = (key: Exclude<keyof Draft, 'firstSteps'>) => ({
    value: draft?.[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft((d) => (d ? { ...d, [key]: e.target.value } : d)),
    disabled: saving,
  });

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Compass className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p id={`${id}-title`} className="text-[13px] font-medium text-slate-800">Industry playbook</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                How your business wants an enquiry moved forward: the details worth finding out, the signs a customer
                is ready, and the step to offer. Details the customer already gave are never asked again.
              </p>
            </div>
            <Switch
              aria-labelledby={`${id}-title`}
              checked={view.enabled}
              disabled={saving || !view.ready}
              // While editing, the switch saves the edits too, so none are lost.
              onCheckedChange={(on) => void save(on, editing)}
              className="mt-0.5"
            />
          </div>
          {!view.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}

          <label htmlFor={`${id}-preset`} className="mt-3 block text-[12px] font-medium text-slate-700">Kind of business</label>
          <select
            id={`${id}-preset`}
            className={`${SELECT} mt-1`}
            value={preset}
            disabled={saving}
            onChange={(e) => choosePreset(e.target.value)}
          >
            {view.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}{p.id === view.suggested ? ' (suggested)' : ''}
              </option>
            ))}
          </select>
          {preset !== (view.preset ?? '') && (
            <p className="mt-1 text-[11.5px] text-slate-500">Save to use this kind of business.</p>
          )}

          {draft && !editing && (
            <div className="mt-3 space-y-1 text-[11.5px] leading-relaxed text-slate-600">
              <p><span className="font-medium text-slate-700">Goal:</span> {draft.goal}</p>
              <p><span className="font-medium text-slate-700">Step to offer:</span> {draft.actionLabel}</p>
              <p className="break-words"><span className="font-medium text-slate-700">Finds out:</span> {split(draft.findOut).join(' · ')}</p>
              {draft.firstSteps.length > 0 && (
                <p className="break-words">
                  <span className="font-medium text-slate-700">Where it starts:</span>{' '}
                  {draft.firstSteps.map((r) => `${r.when} → ${r.first}`).join(' · ')}
                </p>
              )}
            </div>
          )}

          {draft && editing && (
            <div className="mt-3 space-y-3">
              <div>
                <label htmlFor={`${id}-goal`} className="block text-[12px] font-medium text-slate-700">Goal</label>
                <Textarea id={`${id}-goal`} rows={2} maxLength={300} className="mt-1 text-[12.5px]" {...field('goal')} />
              </div>
              <div>
                <label htmlFor={`${id}-find`} className="block text-[12px] font-medium text-slate-700">Details to find out, in order (one per line, up to 8)</label>
                <Textarea id={`${id}-find`} rows={4} className="mt-1 text-[12.5px]" {...field('findOut')} />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${id}-action`} className="block text-[12px] font-medium text-slate-700">Step to offer</label>
                  <select id={`${id}-action`} className={`${SELECT} mt-1`} value={draft.action} disabled={saving}
                    onChange={(e) => setDraft((d) => (d ? { ...d, action: e.target.value } : d))}>
                    {view.actions.map((a) => <option key={a} value={a}>{ACTION_LABEL[a] ?? a}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor={`${id}-action-label`} className="block text-[12px] font-medium text-slate-700">As the customer sees it</label>
                  <Input id={`${id}-action-label`} maxLength={80} className="mt-1 text-[12.5px]" {...field('actionLabel')} />
                </div>
              </div>
              <div>
                <label htmlFor={`${id}-signals`} className="block text-[12px] font-medium text-slate-700">Signs they are ready (one per line)</label>
                <Textarea id={`${id}-signals`} rows={3} className="mt-1 text-[12.5px]" {...field('signals')} />
              </div>
              <div>
                <label htmlFor={`${id}-tone`} className="block text-[12px] font-medium text-slate-700">Tone</label>
                <Input id={`${id}-tone`} maxLength={200} className="mt-1 text-[12.5px]" {...field('tone')} />
              </div>
              <div>
                <label htmlFor={`${id}-escalate`} className="block text-[12px] font-medium text-slate-700">Bring in the team when (one per line)</label>
                <Textarea id={`${id}-escalate`} rows={3} className="mt-1 text-[12.5px]" {...field('escalate')} />
              </div>
              <div>
                <label htmlFor={`${id}-avoid`} className="block text-[12px] font-medium text-slate-700">Never (one per line)</label>
                <Textarea id={`${id}-avoid`} rows={2} className="mt-1 text-[12.5px]" {...field('avoid')} />
              </div>
              <fieldset className="space-y-2">
                <legend className="text-[12px] font-medium text-slate-700">Where to start (up to {MAX_FIRST_STEPS})</legend>
                <p className="text-[11.5px] leading-relaxed text-slate-500">
                  For a kind of request, the step your business takes first. The assistant points further only when the
                  customer asks. Example: a common symptom → a general consultation first.
                </p>
                {draft.firstSteps.map((r, i) => (
                  <div key={i} className="space-y-2 rounded-lg bg-white p-2.5 ring-1 ring-slate-200">
                    <div>
                      <label htmlFor={`${id}-fs-when-${i}`} className="block text-[11.5px] font-medium text-slate-700">When the customer…</label>
                      <Textarea id={`${id}-fs-when-${i}`} name={`fs-when-${i}`} autoComplete="off" rows={2} maxLength={160} className="mt-1 text-[12.5px]" value={r.when} disabled={saving} onChange={(e) => setStep(i, 'when', e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor={`${id}-fs-first-${i}`} className="block text-[11.5px] font-medium text-slate-700">Start with</label>
                      <Textarea id={`${id}-fs-first-${i}`} name={`fs-first-${i}`} autoComplete="off" rows={2} maxLength={160} className="mt-1 text-[12.5px]" value={r.first} disabled={saving} onChange={(e) => setStep(i, 'first', e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor={`${id}-fs-further-${i}`} className="block text-[11.5px] font-medium text-slate-700">Go further when (optional)</label>
                      <Textarea id={`${id}-fs-further-${i}`} name={`fs-further-${i}`} autoComplete="off" rows={2} maxLength={160} className="mt-1 text-[12.5px]" value={r.further} disabled={saving} onChange={(e) => setStep(i, 'further', e.target.value)} />
                    </div>
                    <div>
                      <label htmlFor={`${id}-fs-urgent-${i}`} className="block text-[11.5px] font-medium text-slate-700">Urgent if (optional)</label>
                      <Textarea id={`${id}-fs-urgent-${i}`} name={`fs-urgent-${i}`} autoComplete="off" rows={2} maxLength={160} className="mt-1 text-[12.5px]" value={r.urgent} disabled={saving} onChange={(e) => setStep(i, 'urgent', e.target.value)} />
                    </div>
                    <Button size="sm" variant="ghost" disabled={saving} aria-label={`Remove situation ${i + 1}`}
                      onClick={() => setDraft((d) => (d ? { ...d, firstSteps: d.firstSteps.filter((_, j) => j !== i) } : d))}>
                      Remove
                    </Button>
                  </div>
                ))}
                {draft.firstSteps.length < MAX_FIRST_STEPS && (
                  <Button size="sm" variant="outline" disabled={saving}
                    onClick={() => setDraft((d) => (d ? { ...d, firstSteps: [...d.firstSteps, { ...EMPTY_STEP }] } : d))}>
                    Add a situation
                  </Button>
                )}
              </fieldset>
              <div>
                <label htmlFor={`${id}-glossary`} className="block text-[12px] font-medium text-slate-700">Words your customers use (word: meaning, one per line)</label>
                <Textarea id={`${id}-glossary`} rows={3} className="mt-1 text-[12.5px]" {...field('glossary')} />
              </div>
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {editing ? (
              <>
                <Button size="sm" disabled={saving || !view.ready} onClick={() => void save(view.enabled, true)}>
                  {saving ? 'Saving…' : 'Save playbook'}
                </Button>
                <Button size="sm" variant="outline" disabled={saving} onClick={() => presetPlaybook && setDraft(toDraft(presetPlaybook))}>
                  Reset to ready-made
                </Button>
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setEditing(false); apply(view); }}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="outline" disabled={saving || !draft} onClick={() => setEditing(true)}>
                  Edit playbook
                </Button>
                {preset !== (view.preset ?? '') && (
                  <Button size="sm" disabled={saving || !view.ready} onClick={() => void save(view.enabled, false)}>
                    {saving ? 'Saving…' : 'Save'}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
