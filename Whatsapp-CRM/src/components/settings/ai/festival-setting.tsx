'use client';

/**
 * "Festival greetings" — on a festival or national day of the business's
 * region, the first reply of the day wishes the customer (human-like AI plan
 * 2b; lib/ai/greeting-days.ts). The owner switches days on or off, fixes a
 * date, and adds days of their own. Days whose date moves each year stay off
 * until the owner checks the date.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { PartyPopper, Plus, X } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiFetch, errorText } from '@/lib/api-fetch';

type Day = { key: string; name: string; greeting: string; date: string; on: boolean; checkDate: boolean; custom: boolean };
type State = { on: boolean; ready: boolean; region: string | null; hasState: boolean; today: string; days: Day[] };

const MAX_NAME = 60;
const MAX_CUSTOM = 20;

function showDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  // A calendar date, not a moment: format it as written, in UTC.
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function FestivalSetting() {
  const [saved, setSaved] = useState<State | null>(null);
  const [draft, setDraft] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDate, setNewDate] = useState('');

  const load = useCallback(async () => {
    try {
      const s = (await (await apiFetch('/api/ai-config/festival', { cache: 'no-store' })).json()) as State;
      setSaved(s);
      setDraft(s);
    } catch (err) {
      console.error('[festival-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load festival greetings.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!draft || !saved) return null;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const customCount = draft.days.filter((d) => d.custom).length;

  function patchDay(key: string, change: Partial<Day>) {
    setDraft((s) => (s ? { ...s, days: s.days.map((d) => (d.key === key ? { ...d, ...change } : d)) } : s));
  }

  function addDay() {
    const name = newName.replace(/\s+/g, ' ').trim();
    if (!name) return toast.error('Give the day a name.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return toast.error('Pick a date.');
    if (draft && newDate < draft.today) return toast.error('Pick today or a later date.');
    if (customCount >= MAX_CUSTOM) return toast.error(`You can add up to ${MAX_CUSTOM} days of your own.`);
    const day: Day = { key: `new-${Date.now()}`, name, greeting: `Happy ${name}`, date: newDate, on: true, checkDate: false, custom: true };
    setDraft((s) => (s ? { ...s, days: [...s.days, day].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name)) } : s));
    setNewName('');
    setNewDate('');
  }

  async function save() {
    if (saving || !draft) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/festival', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          on: draft.on,
          days: draft.days.filter((d) => !d.custom).map((d) => ({ key: d.key, on: d.on, date: d.date })),
          // Unsaved own days get their key from the server.
          custom: draft.days.filter((d) => d.custom).map((d) => ({ ...(d.key.startsWith('own-') ? { key: d.key } : {}), name: d.name, date: d.date, on: d.on })),
        }),
      });
      const s = (await res.json()) as State;
      setSaved(s);
      setDraft(s);
      toast.success(s.on ? 'Festival greetings saved' : 'Festival greetings turned off');
    } catch (err) {
      console.error('[festival-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <PartyPopper className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p id="festival-setting-label" className="text-[13px] font-medium text-slate-800">Festival greetings</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                On a festival or national day, the first reply of the day wishes the customer in their language,
                then answers. Only the days switched on below are used. On these days Lead AI Autopilot also sends no sales follow-ups.
              </p>
            </div>
            <Switch
              checked={draft.on}
              onCheckedChange={(v) => setDraft((s) => (s ? { ...s, on: Boolean(v) } : s))}
              disabled={saving || !draft.ready}
              aria-labelledby="festival-setting-label"
            />
          </div>

          {!draft.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}
          <p className="mt-2 text-[11.5px] leading-relaxed text-slate-500">
            {draft.region
              ? `Days for ${draft.region}, from your Business profile.`
              : 'Your Business profile does not say India, so only days you add are used.'}
            {draft.region && !draft.hasState && ' Add your state there to see state days such as Onam or Pongal.'}
          </p>

          {draft.on && (
            <>
              <ul className="mt-3 divide-y divide-slate-200/70" aria-label="Greeting days">
                {draft.days.length === 0 && (
                  <li className="py-2 text-[11.5px] text-slate-500">No upcoming days. Add one of your own below.</li>
                )}
                {draft.days.map((d) => (
                  <li key={d.key} className="flex items-start gap-2.5 py-2">
                    <Switch
                      checked={d.on}
                      onCheckedChange={(v) => patchDay(d.key, { on: Boolean(v) })}
                      disabled={saving}
                      aria-label={`Greet on ${d.name}`}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block break-words text-[12.5px] font-medium text-slate-800">{d.name}</span>
                      {d.checkDate && (
                        <span className="block text-[11px] text-amber-700">Date changes each year. Check it before switching on.</span>
                      )}
                      <div className="mt-1.5 flex items-center gap-1">
                        <label className="sr-only" htmlFor={`fd-${d.key}`}>{`Date of ${d.name}`}</label>
                        <Input
                          id={`fd-${d.key}`}
                          type="date"
                          value={d.date}
                          min={draft.today}
                          onChange={(e) => e.target.value && patchDay(d.key, { date: e.target.value })}
                          disabled={saving}
                          className="h-9 w-[9.5rem] text-[12px] tabular-nums"
                          title={showDate(d.date)}
                        />
                        {d.custom && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => setDraft((s) => (s ? { ...s, days: s.days.filter((x) => x.key !== d.key) } : s))}
                            disabled={saving}
                            aria-label={`Remove ${d.name}`}
                            className="size-11"
                          >
                            <X aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>

              <div className="mt-3 flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 basis-40">
                  <label htmlFor="festival-new-name" className="block text-[11.5px] font-medium text-slate-600">Your own day</label>
                  <Input
                    id="festival-new-name"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    maxLength={MAX_NAME}
                    placeholder="e.g. Shop anniversary"
                    autoComplete="off"
                    disabled={saving}
                    className="mt-1 h-9 text-[12.5px]"
                  />
                </div>
                <div>
                  <label htmlFor="festival-new-date" className="block text-[11.5px] font-medium text-slate-600">Date</label>
                  <Input
                    id="festival-new-date"
                    type="date"
                    value={newDate}
                    min={draft.today}
                    onChange={(e) => setNewDate(e.target.value)}
                    disabled={saving}
                    className="mt-1 h-9 w-[9.5rem] text-[12px] tabular-nums"
                  />
                </div>
                <Button type="button" variant="outline" onClick={addDay} disabled={saving} className="h-9">
                  <Plus aria-hidden="true" /> Add
                </Button>
              </div>
            </>
          )}

          {dirty && (
            <div className="mt-3 flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setDraft(saved)} disabled={saving}>Cancel</Button>
              <Button type="button" onClick={() => void save()} disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
