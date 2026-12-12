'use client';

/**
 * Telegram numbers for AI handover alerts (Settings → AI).
 *
 * Owner's rule: alerts go to these numbers only. A bot cannot message a
 * phone number until that person opens the bot, so each number gets a
 * one-time link; they tap Start, then "Share my number", and it must be the
 * number entered here. Until one is verified, the Admin Chat recipients
 * above are used.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, errorText } from '@/lib/api-fetch';

interface NumberRow { id: string; name: string; phone: string; verified: boolean; pending: boolean }

export function TelegramAlertNumbers() {
  const [rows, setRows] = useState<NumberRow[] | null>(null);
  const [botConnected, setBotConnected] = useState(true);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [relinking, setRelinking] = useState<string | null>(null);
  const [link, setLink] = useState<{ name: string; url: string } | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts/numbers', { cache: 'no-store' });
      const body = (await res.json()) as { numbers?: NumberRow[]; bot_connected?: boolean };
      if (seq !== loadSeq.current) return;
      setRows(Array.isArray(body.numbers) ? body.numbers : []);
      setBotConnected(body.bot_connected !== false);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      console.error('[telegram-alert-numbers] load failed:', err);
      setRows([]);
      toast.error(errorText(err, 'Could not load the Telegram numbers.'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (adding) return;
    setAdding(true);
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts/numbers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, phone }),
      });
      const body = (await res.json()) as { link?: string; already_linked?: boolean };
      if (body.already_linked) toast.success('That number is already linked');
      else if (body.link) setLink({ name: name.trim(), url: body.link });
      setName('');
      setPhone('');
      await load();
    } catch (err) {
      console.error('[telegram-alert-numbers] add failed:', err);
      toast.error(errorText(err, 'Could not add the number.'));
    } finally {
      setAdding(false);
    }
  }

  // A waiting number whose first link was lost or expired: same name and
  // phone again makes a fresh one-time link (the old one stops working).
  async function relink(r: NumberRow) {
    if (relinking) return;
    setRelinking(r.id);
    try {
      const res = await apiFetch('/api/ai-config/telegram-alerts/numbers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: r.name, phone: r.phone }),
      });
      const body = (await res.json()) as { link?: string; already_linked?: boolean };
      if (body.already_linked) toast.success(`${r.name} is already linked`);
      else if (body.link) setLink({ name: r.name, url: body.link });
      await load();
    } catch (err) {
      console.error('[telegram-alert-numbers] new link failed:', err);
      toast.error(errorText(err, 'Could not make a new link.'));
    } finally {
      setRelinking(null);
    }
  }

  async function remove(id: string) {
    if (removing) return;
    setRemoving(id);
    try {
      await apiFetch(`/api/ai-config/telegram-alerts/numbers?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast.success('Number removed');
      await load();
    } catch (err) {
      console.error('[telegram-alert-numbers] remove failed:', err);
      toast.error(errorText(err, 'Could not remove the number.'));
    } finally {
      setRemoving(null);
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy — select the link and copy it.');
    }
  }

  if (!rows) return null;
  const anyVerified = rows.some((r) => r.verified);

  return (
    <div className="mt-3 border-t border-slate-200/70 pt-3">
      <p className="text-[12px] font-medium text-slate-700">Send alerts to these Telegram numbers</p>
      <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
        {anyVerified
          ? 'Alerts go only to the linked numbers below.'
          : 'Add a number, then send its link to that person. They open it on Telegram, tap Start and share their number — it must be the number entered here. Until then the Admin Chat recipients above are used.'}
      </p>

      <p className="mt-1 text-[11.5px] leading-relaxed text-amber-700">
        These numbers get the customer&apos;s name, number and message. When someone leaves, remove their number here — removing a team member does not unlink it.
      </p>

      {!botConnected && (
        <p className="mt-1.5 text-[11.5px] text-amber-700" role="status">Connect a Telegram bot first (Settings → Channels → Telegram).</p>
      )}

      {rows.length > 0 && (
        <ul className="mt-2 space-y-1">
          {rows.map((r) => (
            <li key={r.id} className="flex min-h-[36px] flex-wrap items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/70">
              <span className="min-w-[7rem] flex-1 truncate text-[12.5px] text-slate-800" title={r.name}>{r.name}</span>
              <span className="shrink-0 text-[11.5px] tabular-nums text-slate-500">+{r.phone}</span>
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${r.verified ? 'bg-emerald-50 text-emerald-700' : r.pending ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-500'}`}>
                {r.verified ? 'Linked' : r.pending ? 'Waiting for them' : 'Link expired'}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1">
              {!r.verified && (
                <button
                  type="button"
                  onClick={() => void relink(r)}
                  disabled={relinking === r.id || !botConnected}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2 text-[11.5px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {relinking === r.id && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} New link
                </button>
              )}
              <button
                type="button"
                onClick={() => void remove(r.id)}
                disabled={removing === r.id}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
                aria-label={`Remove ${r.name}`}
              >
                {removing === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
              </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      {link && (
        <div className="mt-2 rounded-lg bg-white p-2.5 ring-1 ring-primary/30" role="status">
          <p className="text-[11.5px] text-slate-700">Send this link to <span className="font-medium">{link.name}</span> (works for 48 hours, once):</p>
          <div className="mt-1.5 flex items-center gap-2">
            <input readOnly value={link.url} aria-label="Telegram link" className="h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-slate-50 px-2 text-[11.5px] text-slate-700" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" onClick={() => void copy(link.url)} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] text-slate-700 hover:bg-slate-50">
              <Copy className="h-3.5 w-3.5" aria-hidden="true" /> Copy
            </button>
          </div>
        </div>
      )}

      <form onSubmit={add} className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex min-w-[140px] flex-1 flex-col gap-1 text-[11.5px] text-slate-600">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="off" required
            className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-[13px] text-slate-800" placeholder="e.g. Front desk" />
        </label>
        <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-[11.5px] text-slate-600">
          Telegram number
          <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="off" required
            className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-[13px] text-slate-800" placeholder="+91 98765 43210" />
        </label>
        <button type="submit" disabled={adding || !botConnected}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12.5px] font-medium text-white disabled:opacity-50">
          {adding && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} Add number
        </button>
      </form>
    </div>
  );
}
