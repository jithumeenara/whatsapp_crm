'use client';

/**
 * "Conversation memory" — after each reply a small model notes what the
 * customer has already said (name, what they want, the date they asked
 * for…), checked against their own words, so the assistant does not ask
 * again (lib/ai/conversation-memory*.ts). Off / Observe / Use.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Brain } from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Mode = 'off' | 'observe' | 'act';
type State = { mode: Mode; ready: boolean };

const OPTIONS: Array<{ value: Mode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'Nothing is noted.' },
  { value: 'observe', label: 'Observe', hint: 'Notes are kept for your team to check. Replies stay as they are.' },
  { value: 'act', label: 'Use in replies', hint: 'The assistant reads the notes and never asks for the same detail twice.' },
];

/** Fired after the memory mode is saved. */
export const MEMORY_MODE_CHANGED = 'ai-memory-mode-changed';

export function MemorySetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((await (await apiFetch('/api/ai-config/memory', { cache: 'no-store' })).json()) as State);
    } catch (err) {
      console.error('[memory-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the memory setting.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function change(mode: Mode) {
    if (saving || !state || mode === state.mode) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setState((await res.json()) as State);
      // Lead temperature and Next step read whether memory is on; tell them
      // to look again rather than keep the value from when the page opened.
      window.dispatchEvent(new Event(MEMORY_MODE_CHANGED));
      toast.success(mode === 'off' ? 'Conversation memory turned off' : mode === 'observe' ? 'Conversation memory: observing' : 'Conversation memory in use');
    } catch (err) {
      console.error('[memory-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  if (!state) return null;

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Brain className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p id="memory-setting-label" className="text-[13px] font-medium text-slate-800">Conversation memory</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            After each reply, a small, fast model notes what the customer has already told you — what they want,
            their name, the day they asked for. A detail is kept only if it is in the customer&apos;s own words.
            Start with Observe for a week, then use it in replies.
          </p>
          {!state.ready && (
            <p className="mt-1 text-[11.5px] text-amber-700">Needs a Gemini key.</p>
          )}
          <RadioGroup
            aria-labelledby="memory-setting-label"
            value={state.mode}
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
