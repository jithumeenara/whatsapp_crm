'use client';

/**
 * "Next step" (S6; lib/ai/next-step.ts): the one best thing to do next in
 * each chat — ask a missing detail, offer the business's step, or leave
 * them be — proposed by the AI and checked in code. Off / Observe / Guide
 * replies. Needs conversation memory on.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Footprints } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { MEMORY_MODE_CHANGED } from './memory-setting';

type Mode = 'off' | 'observe' | 'act';
type State = { mode: Mode; memoryOn: boolean; ready: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Not suggested.' },
  { value: 'observe', label: 'Observe', hint: 'Shown to staff in AI notes and on the lead page. Replies are not changed.' },
  {
    value: 'act',
    label: 'Guide replies',
    hint: 'Also tells the next AI reply what to do after answering — one detail to ask, or one offer. What the customer just said still comes first.',
  },
];

export function NextStepSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/next-step', { cache: 'no-store' })).json()) as State);
    } catch (err) {
      console.error('[next-step-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the next-step setting.'));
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
      const res = await apiFetch('/api/ai-config/next-step', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setState((await res.json()) as State);
      toast.success(mode === 'off' ? 'Next step turned off' : mode === 'observe' ? 'Next step: observing' : 'Next step guides replies');
    } catch (err) {
      console.error('[next-step-setting] save failed:', err);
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
        <Footprints className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="next-step-setting-label" className="text-[13px] font-medium text-slate-800">Next step</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            The one best thing to do next in each chat: ask for a missing detail, offer your next step (a visit, a booking, a
            quotation), or leave them be. Checked against your playbook, the lead's temperature and your hours — never pushed
            on someone who only asked, or said no. Read together with the conversation notes, at no extra cost.
          </p>
          {!state.ready ? (
            <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>
          ) : !state.memoryOn ? (
            <p className="mt-1 text-[11.5px] text-amber-700">Switch on Conversation memory first (Observe is enough).</p>
          ) : null}
          <RadioGroup
            aria-labelledby="next-step-setting-label"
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
