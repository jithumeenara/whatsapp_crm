'use client';

/**
 * "Read the message first" — rebuild phase 2 (lib/ai/turn-understand.ts,
 * turn-decide.ts, turn-practice.ts). Before replying, a small AI call reads
 * what the customer wants and how they feel, and code picks one plan: answer,
 * ask one thing, offer the next step, calm an angry customer and offer a
 * colleague, or treat it as an emergency.
 *
 * Off / Practice / On. Practice keeps the plan beside each reply
 * (Inbox → Sources) without changing the reply; On lets the plan steer the
 * reply. Turn On after a week of Practice looks right.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Brain } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Mode = 'off' | 'observe' | 'act';
type State = { mode: Mode; ready: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Replies work as they do today.' },
  {
    value: 'observe',
    label: 'Practice',
    hint: 'Each AI reply also shows what the new way would have done (Inbox → Sources). Replies are not changed. Adds a small cost per message.',
  },
  {
    value: 'act',
    label: 'On',
    hint: 'Replies follow the plan, and an emergency or a request for a person reaches the team. Turn on only after a week of Practice looks right.',
  },
];

export function UnderstandSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/understand', { cache: 'no-store' })).json()) as State);
      setFailed(false);
    } catch (err) {
      console.error('[understand-setting] load failed:', err);
      setFailed(true);
      toast.error(errorText(err, 'Could not load the "Read the message first" setting.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function change(mode: Mode) {
    if (saving || !state || mode === state.mode) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/understand', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setState((await res.json()) as State);
      toast.success(mode === 'off' ? '"Read the message first" turned off' : mode === 'act' ? '"Read the message first" is on' : '"Read the message first" is practising');
    } catch (err) {
      console.error('[understand-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  // Not loaded: say so and offer to try again, so the card can be found
  // without a reload (review 2026-12-27).
  if (!state) {
    if (!failed) return null;
    return (
      <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
        <p className="text-[13px] font-medium text-slate-800">Read the message first (new)</p>
        <p className="mt-0.5 text-[11.5px] text-slate-500">
          This setting could not be loaded.{' '}
          <button type="button" onClick={() => void load()} className="min-h-11 font-medium text-indigo-700 underline underline-offset-2">
            Try again
          </button>
        </p>
      </div>
    );
  }
  const value = state.mode;

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Brain className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="understand-setting-label" className="text-[13px] font-medium text-slate-800">Read the message first (new)</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            Before replying, the AI reads what the customer wants and how they feel, and the system picks one
            plan: just answer, ask one thing, offer the next step, calm an angry customer and offer a colleague,
            or treat it as an emergency. Try it in Practice for a week before it changes any reply.
          </p>
          {!state.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}
          <RadioGroup
            aria-labelledby="understand-setting-label"
            value={value}
            onValueChange={(v) => void change(v as Mode)}
            disabled={saving}
            className="mt-3 gap-2.5"
          >
            {OPTIONS.map((o) => (
              <label key={o.value} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl px-1 py-1.5">
                <RadioGroupItem value={o.value} disabled={saving || (!state.ready && o.value !== 'off')} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-medium text-slate-800">{o.label}</span>
                  <span className="block text-[11.5px] leading-relaxed text-slate-500">{o.hint}</span>
                </span>
              </label>
            ))}
          </RadioGroup>
        </div>
      </div>
    </div>
  );
}
