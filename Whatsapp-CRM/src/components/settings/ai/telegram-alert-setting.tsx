'use client';

/**
 * "Alert staff on Telegram" — a handover also messages the owners and
 * admins who linked Admin Chat on Telegram (lib/ai/staff-telegram.ts).
 * Telegram is free and has no 24-hour window, so unlike the WhatsApp
 * alert it needs no approved template. On by default.
 *
 * Shows counts only — who it reaches, never names or numbers — and what
 * is missing when it would reach nobody.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Send } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { TelegramAlertNumbers } from './telegram-alert-numbers';

type State = {
  enabled: boolean;
  admin_chat_on: boolean;
  bot_connected: boolean;
  recipients: number;
  reachable_now: number;
};

type Recipient = { id: string; name: string; in_hours_now: boolean; chosen: boolean };
type Recipients = { members: Recipient[]; uses_default: boolean };

function reachText(s: State): { text: string; ok: boolean } {
  if (!s.bot_connected) return { text: 'No Telegram bot connected yet — connect one in Settings → Channels.', ok: false };
  if (!s.admin_chat_on) return { text: 'Admin Chat is off — switch it on in Settings → Admin Chat.', ok: false };
  if (s.recipients === 0) return { text: 'Nobody will get it yet — in Admin Chat, add an owner or admin on Telegram with Alerts ticked.', ok: false };
  const people = s.recipients === 1 ? '1 person' : `${s.recipients} people`;
  const now = s.reachable_now === s.recipients ? '' : ` (${s.reachable_now} inside their hours right now)`;
  return { text: `Goes to ${people} on Telegram${now}.`, ok: true };
}

export function TelegramAlertSetting() {
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);

  const [recipients, setRecipients] = useState<Recipients | null>(null);
  const [savingRecipients, setSavingRecipients] = useState(false);
  const [testing, setTesting] = useState(false);
  const testLock = useRef(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [main, people] = await Promise.all([
        apiFetch('/api/ai-config/telegram-alerts', { cache: 'no-store' }).then((r) => r.json() as Promise<State>),
        apiFetch('/api/ai-config/telegram-alerts/recipients', { cache: 'no-store' })
          .then((r) => r.json() as Promise<Recipients>)
          .catch((err) => {
            console.error('[telegram-alert-setting] recipients load failed:', err);
            return null;
          }),
      ]);
      if (seq !== loadSeq.current) return;
      setState(main);
      setRecipients(people);
    } catch (err) {
      console.error('[telegram-alert-setting] load failed:', err);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function toggleRecipient(id: string, on: boolean) {
    if (savingRecipients || !recipients) return;
    const chosen = recipients.members.filter((m) => (m.id === id ? on : m.chosen)).map((m) => m.id);
    setSavingRecipients(true);
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts/recipients', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ members: chosen }),
      });
      setRecipients((await res.json()) as Recipients);
      toast.success(chosen.length === 0 ? 'Telegram alerts go to the Admin Chat default' : 'Telegram recipients saved');
      void load();
    } catch (err) {
      console.error('[telegram-alert-setting] recipients save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSavingRecipients(false);
    }
  }

  async function sendTest() {
    if (testLock.current) return;
    testLock.current = true;
    setTesting(true);
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts/test', { method: 'POST' });
      const body = (await res.json()) as { sent?: unknown; message?: unknown };
      const msg = typeof body.message === 'string' ? body.message : 'The test alert finished, but the reply was unclear.';
      if (typeof body.sent === 'number' && body.sent > 0) toast.success(msg);
      else toast.error(msg);
    } catch (err) {
      console.error('[telegram-alert-setting] test alert failed:', err);
      toast.error(errorText(err, 'Could not send the test alert.'));
    } finally {
      testLock.current = false;
      setTesting(false);
    }
  }

  async function change(enabled: boolean) {
    if (saving || !state) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      setState((await res.json()) as State);
      toast.success(enabled ? 'Telegram alerts turned on' : 'Telegram alerts turned off');
    } catch (err) {
      console.error('[telegram-alert-setting] save failed:', err);
      toast.error(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  }

  if (!state) return null;
  const reach = reachText(state);

  return (
    <div className="rounded-2xl bg-[#F7F8FC] p-3.5 ring-1 ring-slate-200/70">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <Send className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
          <div className="min-w-0">
            <label htmlFor="telegram-alert-switch" className="block text-[13px] font-medium text-slate-800">
              Alert staff on Telegram
            </label>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
              The same alert, on Telegram. It is free and has no 24-hour limit, so it arrives even when a
              WhatsApp alert would need an approved template. Each admin sees only what their Admin Chat
              access allows.
            </p>
            {state.enabled && (
              <p className={`mt-1.5 text-[11.5px] leading-relaxed ${reach.ok ? 'text-emerald-700' : 'text-amber-700'}`} role="status">
                {reach.text}{' '}
                {!reach.ok && (
                  <Link
                    href={state.bot_connected ? '/settings?tab=admin-chat' : '/settings?tab=channels'}
                    className="font-medium underline underline-offset-2"
                  >
                    {state.bot_connected ? 'Open Admin Chat' : 'Open Channels'}
                  </Link>
                )}
              </p>
            )}
            {state.enabled && recipients && recipients.members.length > 0 && (
              <fieldset className="mt-2.5" disabled={savingRecipients}>
                <legend className="text-[12px] font-medium text-slate-700">Who gets it on Telegram</legend>
                <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
                  {recipients.uses_default
                    ? 'Nobody picked: it goes to admins with Alerts ticked in Admin Chat.'
                    : 'Only the people ticked here.'}{' '}
                  To add someone, link their Telegram in Admin Chat first.
                </p>
                <ul className="mt-1.5 space-y-1">
                  {recipients.members.map((m) => (
                    <li key={m.id}>
                      <label className="flex min-h-[36px] cursor-pointer items-center gap-2.5 rounded-lg px-1 text-[12.5px] text-slate-700">
                        <input
                          type="checkbox"
                          className="h-4 w-4 shrink-0 accent-primary"
                          checked={m.chosen}
                          onChange={(e) => void toggleRecipient(m.id, e.target.checked)}
                        />
                        <span className="min-w-0 truncate" title={m.name}>{m.name}</span>
                        {!m.in_hours_now && (
                          <span className="shrink-0 text-[11px] text-slate-400">outside their hours now</span>
                        )}
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
            {state.enabled && <TelegramAlertNumbers />}
            {state.enabled && (
              <button
                type="button"
                onClick={() => void sendTest()}
                disabled={testing}
                aria-busy={testing}
                className="mt-2.5 inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-white px-3 text-[12.5px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {testing ? 'Sending…' : 'Send test alert'}
              </button>
            )}
          </div>
        </div>
        <Switch
          id="telegram-alert-switch"
          checked={state.enabled}
          disabled={saving}
          onCheckedChange={(v) => void change(v)}
          aria-label="Alert staff on Telegram"
        />
      </div>
    </div>
  );
}
