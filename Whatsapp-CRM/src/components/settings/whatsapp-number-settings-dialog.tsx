'use client';

/**
 * One WhatsApp number's own settings: which team new chats on it go to
 * (in turn), and how the assistant speaks on it ("Admissions desk —
 * Malayalam first, short answers"). Owner only. Saves only after the
 * server confirms.
 */

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiFetch, errorText } from '@/lib/api-fetch';

interface Member { user_id: string; full_name: string | null; email: string | null; account_role: string | null }
interface Settings { assign_mode: 'none' | 'round_robin'; team_user_ids: string[]; ai_persona: string | null }

export function WhatsAppNumberSettingsDialog({ id, title, onClose }: { id: string; title: string; onClose: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [persona, setPersona] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      apiFetch(`/api/whatsapp/numbers/${id}/settings`, { cache: 'no-store' }).then((r) => r.json()),
      apiFetch('/api/profiles').then((r) => r.json()),
    ]).then(([s, p]: [Settings, { profiles?: Member[] }]) => {
      if (cancelled) return;
      setSettings(s);
      setPersona(s.ai_persona ?? '');
      setMembers(Array.isArray(p.profiles) ? p.profiles.filter((m) => m.account_role !== 'viewer') : []);
    }).catch((err) => {
      console.error('[number-settings] load failed:', err);
      if (!cancelled) setFailed(true);
    });
    return () => { cancelled = true; };
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function save() {
    if (!settings || saving) return;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/whatsapp/numbers/${id}/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assign_mode: settings.assign_mode, team_user_ids: settings.team_user_ids, ai_persona: persona.trim() || null }),
      });
      setSettings((await res.json()) as Settings);
      toast.success('Number settings saved.');
      onClose();
    } catch (err) {
      console.error('[number-settings] save failed:', err);
      toast.error(errorText(err, 'Could not save the number settings.'));
    } finally {
      setSaving(false);
    }
  }

  const toggle = (uid: string) => setSettings((s) => s && ({ ...s, team_user_ids: s.team_user_ids.includes(uid) ? s.team_user_ids.filter((x) => x !== uid) : [...s.team_user_ids, uid] }));

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="wns-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col rounded-2xl bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-4">
          <h2 id="wns-title" className="min-w-0 flex-1 truncate text-[15px] font-semibold text-slate-900">{title}: team &amp; assistant</h2>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><X className="h-4 w-4" aria-hidden="true" /></Button>
        </div>
        <div className="scroll-styled min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {failed ? (
            <p className="text-[13px] text-rose-700" role="alert">Could not load this number&apos;s settings. Close and try again.</p>
          ) : !settings ? (
            <div className="flex justify-center py-6 text-slate-400" role="status"><Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /><span className="sr-only">Loading…</span></div>
          ) : (
            <>
              <fieldset>
                <legend className="text-[13px] font-semibold text-slate-800">New chats on this number</legend>
                <div className="mt-2 space-y-1.5">
                  <label className="flex items-start gap-2 text-[12.5px] text-slate-700">
                    <input type="radio" name="wns-mode" checked={settings.assign_mode === 'none'} onChange={() => setSettings({ ...settings, assign_mode: 'none' })} className="mt-0.5" />
                    <span>As today — your lead routing and chatbot rules decide.</span>
                  </label>
                  <label className="flex items-start gap-2 text-[12.5px] text-slate-700">
                    <input type="radio" name="wns-mode" checked={settings.assign_mode === 'round_robin'} onChange={() => setSettings({ ...settings, assign_mode: 'round_robin' })} className="mt-0.5" />
                    <span>Give each new chat to the next person in this number&apos;s team, in turn.</span>
                  </label>
                </div>
                {settings.assign_mode === 'round_robin' && (
                  <ul className="mt-3 max-h-56 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-2">
                    {members.length === 0 && <li className="px-2 py-1 text-[12px] text-slate-500">No teammates yet.</li>}
                    {members.map((m) => (
                      <li key={m.user_id}>
                        <label className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] text-slate-700 hover:bg-slate-50">
                          <input type="checkbox" checked={settings.team_user_ids.includes(m.user_id)} onChange={() => toggle(m.user_id)} />
                          <span className="min-w-0 flex-1 truncate">{m.full_name || m.email || 'Teammate'}</span>
                          <span className="text-[11px] text-slate-400">{m.account_role}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </fieldset>
              <div>
                <label htmlFor="wns-persona" className="text-[13px] font-semibold text-slate-800">How the assistant speaks on this number</label>
                <p className="mt-0.5 text-[11.5px] text-slate-500">Added to the assistant&apos;s instructions only for chats on this number. Example: “You are the admissions desk. Reply in Malayalam first, keep answers short, and offer the registration link.”</p>
                <textarea id="wns-persona" value={persona} onChange={(e) => setPersona(e.target.value)} maxLength={1000} rows={4}
                  className="mt-2 w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px]" />
                <p className="text-right text-[11px] text-slate-400 tabular-nums">{1000 - persona.length}</p>
              </div>
            </>
          )}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => void save()} disabled={!settings || saving || (settings.assign_mode === 'round_robin' && settings.team_user_ids.length === 0)}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}Save
          </Button>
        </div>
      </div>
    </div>
  );
}
