'use client';

/**
 * "Check reply style" — after a reply is written, code checks for several
 * questions at once, a reply in another script than the customer's, and a
 * hello in the middle of a chat (lib/ai/reply-style.ts). Off / Observe / Fix.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { MessageSquareText } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Mode = 'off' | 'observe' | 'act';
type State = { checks: Mode; ready: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Replies are not checked.' },
  { value: 'observe', label: 'Observe', hint: 'Replies that break a rule are counted in the server log. Replies stay as they are.' },
  { value: 'act', label: 'Fix replies', hint: 'Such a reply is written once more before it is sent. Adds a moment and a small cost to those replies only.' },
];

export function StyleChecksSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/style', { cache: 'no-store' })).json()) as State);
    } catch (err) {
      console.error('[style-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the reply style setting.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function change(mode: Mode) {
    if (saving || !state || mode === state.checks) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/style', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checks: mode }),
      });
      setState((await res.json()) as State);
      toast.success(mode === 'off' ? 'Reply style checks turned off' : mode === 'observe' ? 'Reply style checks: observing' : 'Reply style checks fix replies');
    } catch (err) {
      console.error('[style-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  if (!state) return null;

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="style-setting-label" className="text-[13px] font-medium text-slate-800">Check reply style</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            Every reply already answers first, asks one question at most and greets only when a chat or a day
            begins. This also checks each reply in code: more than one question, a reply in a different script
            than the customer wrote in, or a hello in the middle of a chat.
          </p>
          {!state.ready && (
            <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>
          )}
          <RadioGroup
            aria-labelledby="style-setting-label"
            value={state.checks}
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
