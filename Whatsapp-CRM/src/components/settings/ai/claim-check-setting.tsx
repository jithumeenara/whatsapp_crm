'use client';

/**
 * "Check what the reply says" (lib/ai/claim-check.ts). Before a reply goes,
 * a small AI call compares its statements about the business with the
 * business's own information and finds the ones that are not there
 * ("we provide packaged mineral water"). Practice shows them in
 * Inbox → Sources; On writes the reply once more without them.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ShieldCheck } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Mode = 'off' | 'observe' | 'act';
type State = { mode: Mode; ready: boolean; gemini?: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Replies work as they do today.' },
  {
    value: 'observe',
    label: 'Practice',
    hint: 'Each AI reply also shows any sentence not found in your information (Inbox → Sources). Replies are not changed. Adds a small cost per reply.',
  },
  {
    value: 'act',
    label: 'On',
    hint: 'A reply with such a sentence is written once more without it. Adds about a second to those replies. Turn on after a week of Practice looks right.',
  },
];

export function ClaimCheckSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/claim-check', { cache: 'no-store' })).json()) as State);
      setFailed(false);
    } catch (err) {
      console.error('[claim-check-setting] load failed:', err);
      setFailed(true);
      toast.error(errorText(err, 'Could not load the "Check what the reply says" setting.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function change(mode: Mode) {
    if (saving || !state || mode === state.mode) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/claim-check', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setState((await res.json()) as State);
      toast.success(mode === 'off' ? '"Check what the reply says" turned off' : mode === 'act' ? '"Check what the reply says" is on' : '"Check what the reply says" is practising');
    } catch (err) {
      console.error('[claim-check-setting] save failed:', err);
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
        <p className="text-[13px] font-medium text-slate-800">Check what the reply says (new)</p>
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
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="claim-check-setting-label" className="text-[13px] font-medium text-slate-800">Check what the reply says (new)</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            Before a reply goes, the AI checks what it says about your business against your own information, and finds anything that is not there, such as a service you never mentioned. Try it in Practice for a week before it changes any reply.
          </p>
          {!state.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}
          {state.ready && state.gemini === false && (
            <p className="mt-1 text-[11.5px] text-amber-700">Needs a Gemini API key — connect Gemini in AI settings first, or this check will not run.</p>
          )}
          <RadioGroup
            aria-labelledby="claim-check-setting-label"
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
