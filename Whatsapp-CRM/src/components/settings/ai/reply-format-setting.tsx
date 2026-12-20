'use client';

/**
 * "Reply length and tone": how long the customer AI's replies are, how
 * formal, and how many emoji (lib/ai/reply-format.ts). Each change saves
 * at once. Defaults keep today's behaviour.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlignLeft } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Format = { length: string; tone: string; emoji: string };
type Field = keyof Format;

const FIELDS: Array<{ key: Field; label: string; options: Array<{ value: string; label: string }> }> = [
  {
    key: 'length',
    label: 'Length',
    options: [
      { value: 'short', label: 'Short (1–2 sentences)' },
      { value: 'normal', label: 'Normal (2–3 sentences)' },
      { value: 'detailed', label: 'Detailed (up to 6 sentences)' },
    ],
  },
  {
    key: 'tone',
    label: 'Tone',
    options: [
      { value: 'default', label: 'Plain' },
      { value: 'friendly', label: 'Warm and friendly' },
      { value: 'formal', label: 'Polite and formal' },
    ],
  },
  {
    key: 'emoji',
    label: 'Emoji',
    options: [
      { value: 'default', label: 'As the AI sees fit' },
      { value: 'few', label: 'At most one' },
      { value: 'none', label: 'None' },
    ],
  },
];

export function ReplyFormatSetting() {
  const [format, setFormat] = useState<Format | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setFormat((await (await apiFetch('/api/ai-config/reply-format', { cache: 'no-store' })).json()) as Format);
    } catch (err) {
      console.error('[reply-format-setting] load failed:', err);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function change(key: Field, value: string) {
    if (saving || !format || format[key] === value) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/reply-format', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...format, [key]: value }),
      });
      setFormat((await res.json()) as Format);
      toast.success('Reply style saved');
    } catch (err) {
      console.error('[reply-format-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  if (!format) return null;

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <AlignLeft className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-slate-800">Reply length and tone</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            How the AI writes its replies to customers. Each choice saves on its own and applies to replies within a minute. If your industry playbook also describes a tone, keep the two the same.
          </p>
          <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
            {FIELDS.map((f) => (
              <div key={f.key} className="min-w-0">
                <span id={`reply-format-${f.key}`} className="mb-1 block text-[11.5px] font-medium text-slate-600">
                  {f.label}
                </span>
                <Select value={format[f.key]} onValueChange={(v) => v && void change(f.key, v as string)} disabled={saving}>
                  <SelectTrigger
                    aria-labelledby={`reply-format-${f.key}`}
                    className="h-10 w-full rounded-xl border-slate-200 bg-white text-[13px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {f.options.map((o) => (
                      <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
