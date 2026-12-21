'use client';

/**
 * "Lead temperature" (S5; lib/ai/temperature.ts): enquiry → interested →
 * qualified → hot, or not interested, with the customer's own words as
 * evidence. Off / Observe / Set lead score. Needs conversation memory on.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Gauge } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { MEMORY_MODE_CHANGED } from './memory-setting';

type Mode = 'off' | 'observe' | 'act';
type State = { mode: Mode; memoryOn: boolean; ready: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Not read.' },
  { value: 'observe', label: 'Observe', hint: 'Shown in AI notes and on the lead page. Scores stay as they are.' },
  {
    value: 'act',
    label: 'Set lead score',
    hint: 'Also moves the lead to Hot, Warm or Cold, and notes why on its timeline. A score someone chose by hand is never changed.',
  },
];

export function TemperatureSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/temperature', { cache: 'no-store' })).json()) as State);
    } catch (err) {
      console.error('[temperature-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the lead temperature setting.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  // Memory switched on or off in the card above: "Switch on Conversation
  // memory first" must not stay until the page is reloaded.
  useEffect(() => {
    const again = () => { void load(); };
    window.addEventListener(MEMORY_MODE_CHANGED, again);
    return () => window.removeEventListener(MEMORY_MODE_CHANGED, again);
  }, [load]);

  async function change(mode: Mode) {
    if (saving || !state || mode === state.mode) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/temperature', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setState((await res.json()) as State);
      toast.success(mode === 'off' ? 'Lead temperature turned off' : mode === 'observe' ? 'Lead temperature: observing' : 'Lead temperature sets lead scores');
    } catch (err) {
      console.error('[temperature-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  if (!state) return null;
  const blocked = !state.ready || !state.memoryOn;

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="temperature-setting-label" className="text-[13px] font-medium text-slate-800">Lead temperature</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            How far along each customer is — enquiry, interested, qualified, hot or not interested — with their own words
            as proof. A chat with questions only is never marked hot. Read together with the conversation notes, at no extra cost.
          </p>
          {!state.ready ? (
            <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>
          ) : !state.memoryOn ? (
            <p className="mt-1 text-[11.5px] text-amber-700">Switch on Conversation memory first (Observe is enough).</p>
          ) : null}
          <RadioGroup
            aria-labelledby="temperature-setting-label"
            value={state.mode}
            onValueChange={(v) => void change(v as Mode)}
            disabled={saving}
            className="mt-3 gap-2.5"
          >
            {OPTIONS.map((o) => (
              <label key={o.value} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl px-1 py-1.5">
                <RadioGroupItem value={o.value} disabled={saving || (blocked && o.value !== 'off')} className="mt-0.5" />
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
