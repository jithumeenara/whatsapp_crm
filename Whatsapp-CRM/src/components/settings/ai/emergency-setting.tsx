'use client';

/**
 * "Medical emergencies" (S7; lib/ai/emergency.ts): a customer describing
 * chest pain, breathing trouble, heavy bleeding, fainting, a stroke, a
 * seizure, an accident, poisoning or self-harm gets the emergency number
 * at once — before the AI — and the chat goes to a person with an alert.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Siren } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { apiFetch, errorText } from '@/lib/api-fetch';

type View = { enabled: boolean; line: string; message: string; ready: boolean };

export function EmergencySetting() {
  const id = useId();
  const [view, setView] = useState<View | null>(null);
  const [line, setLine] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  const apply = useCallback((v: View) => {
    setView(v);
    setLine(v.line);
    setMessage(v.message);
  }, []);

  const load = useCallback(async () => {
    try {
      apply((await (await apiFetch('/api/ai-config/emergency', { cache: 'no-store' })).json()) as View);
    } catch (err) {
      console.error('[emergency-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the emergency setting.'));
    }
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  if (!view) return null;
  const dirty = line.trim() !== view.line || message.trim() !== view.message;

  async function save(enabled: boolean) {
    if (saving || !view) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/emergency', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, line: line.trim(), message: message.trim() }),
      });
      apply((await res.json()) as View);
      toast.success(enabled ? 'Emergency messages are on' : view.enabled ? 'Emergency messages turned off' : 'Saved');
    } catch (err) {
      console.error('[emergency-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Siren className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p id={`${id}-title`} className="text-[13px] font-medium text-slate-800">Medical emergencies</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                For hospitals and clinics. When a customer describes chest pain, breathing trouble, heavy bleeding,
                fainting, a stroke, a seizure, an accident, poisoning or self-harm — in English, Manglish or Malayalam —
                they get your emergency number straight away, before the AI says anything. The chat goes to your team
                and they are alerted.
              </p>
            </div>
            <Switch
              aria-labelledby={`${id}-title`}
              checked={view.enabled}
              disabled={saving || !view.ready || (!view.enabled && !line.trim())}
              onCheckedChange={(on) => void save(on)}
              className="mt-0.5"
            />
          </div>
          {!view.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}

          <label htmlFor={`${id}-line`} className="mt-3 block text-[12px] font-medium text-slate-700">Emergency number</label>
          <Input
            id={`${id}-line`}
            value={line}
            onChange={(e) => setLine(e.target.value)}
            inputMode="tel"
            autoComplete="off"
            maxLength={30}
            placeholder="0484 222 3333"
            disabled={saving}
            className="mt-1 max-w-xs"
          />
          <label htmlFor={`${id}-message`} className="mt-3 block text-[12px] font-medium text-slate-700">Message (optional)</label>
          <Textarea
            id={`${id}-message`}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="Leave empty for the built-in message in English or Malayalam. Use {line} for the number."
            disabled={saving}
            className="mt-1"
          />
          {dirty && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={saving || !view.ready} onClick={() => void save(view.enabled && Boolean(line.trim()))}>Save</Button>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => apply(view)}>Cancel</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
