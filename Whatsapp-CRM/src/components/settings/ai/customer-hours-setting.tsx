'use client';

/**
 * "Hours for customers" (S6; lib/ai/customer-hours.ts): when the business
 * sees customers — OP timings, showroom or class hours. The assistant is
 * told whether it is open right now and never agrees to a visit outside
 * them; with "Check reply style" on, a reply agreeing to "today" after
 * closing is written again. Not the team's chat hours (Settings → Members).
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Clock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { DAY_KEYS, DAY_NAMES, DEFAULT_WEEK, summariseWeek, type DayKey, type DayShift, type WorkingHours } from '@/lib/agents/working-hours';

type View = {
  hours: WorkingHours | null;
  now: { open: boolean; next: string | null; summary: string } | null;
  accountTimezone: string | null;
  ready: boolean;
};

const TIME =
  'w-full min-w-0 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[12px] text-slate-700 tabular-nums focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30';

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

export function CustomerHoursSetting() {
  const [view, setView] = useState<View | null>(null);
  const [week, setWeek] = useState<Record<DayKey, DayShift>>(DEFAULT_WEEK);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const apply = useCallback((v: View) => {
    setView(v);
    setWeek(v.hours?.week ?? DEFAULT_WEEK);
  }, []);

  const load = useCallback(async () => {
    try {
      apply((await (await apiFetch('/api/ai-config/customer-hours', { cache: 'no-store' })).json()) as View);
    } catch (err) {
      console.error('[customer-hours-setting] load failed:', err);
      toast.error(errorText(err, 'Could not load the hours for customers.'));
    }
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  if (!view) return null;
  const timezone = view.hours?.timezone ?? view.accountTimezone ?? browserZone();

  async function save(hours: WorkingHours | null) {
    if (saving) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/customer-hours', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours }),
      });
      apply((await res.json()) as View);
      setEditing(false);
      toast.success(hours ? 'Hours for customers saved' : 'Hours for customers cleared');
    } catch (err) {
      console.error('[customer-hours-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save the hours.'));
    } finally {
      setSaving(false);
    }
  }

  const setDay = (day: DayKey, patch: Partial<DayShift>) => setWeek((w) => ({ ...w, [day]: { ...w[day], ...patch } }));

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex min-w-0 items-start gap-2.5">
        <Clock className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-slate-800">Hours for customers</p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            When customers can come or be seen — OP timings, showroom or class hours. The assistant knows whether you
            are open right now and never agrees to a visit outside these hours. Your team&apos;s chat hours are set in
            Members.
          </p>
          {!view.ready && <p className="mt-1 text-[11.5px] text-amber-700">Set up the AI assistant first.</p>}

          {!editing && (
            <div className="mt-2 text-[12px] text-slate-700">
              {view.now ? (
                <>
                  <p className="break-words">{view.now.summary}</p>
                  <p className="mt-0.5 text-[11.5px] text-slate-500">
                    {view.now.open ? 'Open now.' : `Closed now — opens ${view.now.next ?? 'on the next working day'}.`} Times in {timezone}.
                  </p>
                </>
              ) : (
                <p className="italic text-slate-500">Not set — the assistant only has the hours written in your business profile.</p>
              )}
            </div>
          )}

          {editing && (
            <fieldset className="mt-3 space-y-1.5" disabled={saving}>
              <legend className="mb-1 text-[11.5px] text-slate-500">Times in {timezone}</legend>
              {DAY_KEYS.map((day) => {
                const shift = week[day];
                const closed = shift.mode === 'off';
                return (
                  <div key={day} className="grid grid-cols-[3rem_auto] items-center gap-x-2 gap-y-1 sm:grid-cols-[3rem_auto_minmax(0,1fr)]">
                    <span className="text-[12px] font-medium text-slate-700">{DAY_NAMES[day].slice(0, 3)}</span>
                    <label className="flex min-h-9 items-center gap-1.5 text-[11.5px] text-slate-600">
                      <input
                        type="checkbox"
                        checked={!closed}
                        onChange={(e) => setDay(day, { mode: e.target.checked ? 'full' : 'off' })}
                        className="h-4 w-4 accent-[var(--primary)]"
                      />
                      Open
                    </label>
                    {/* Own line on a phone: two time boxes beside the day are too narrow to show "09:00". */}
                    <div className={`col-span-2 flex min-w-0 items-center gap-1.5 sm:col-span-1 ${closed ? 'opacity-40' : ''}`}>
                      <input type="time" value={shift.from} disabled={closed} aria-label={`${DAY_NAMES[day]} opens at`} className={TIME}
                        onChange={(e) => setDay(day, { from: e.target.value })} />
                      <span className="text-[11px] text-slate-400">to</span>
                      <input type="time" value={shift.to} disabled={closed} aria-label={`${DAY_NAMES[day]} closes at`} className={TIME}
                        onChange={(e) => setDay(day, { to: e.target.value })} />
                    </div>
                  </div>
                );
              })}
              <p className="pt-1 text-[11.5px] text-slate-500">{summariseWeek({ timezone, week })}</p>
            </fieldset>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {editing ? (
              <>
                <Button size="sm" disabled={saving || !view.ready} onClick={() => void save({ timezone, week })}>
                  {saving ? 'Saving…' : 'Save hours'}
                </Button>
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setEditing(false); apply(view); }}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="outline" disabled={saving || !view.ready} onClick={() => setEditing(true)}>
                  {view.hours ? 'Change hours' : 'Set hours'}
                </Button>
                {view.hours && (
                  <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(null)}>
                    Clear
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
