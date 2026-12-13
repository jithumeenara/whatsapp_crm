'use client';

/**
 * "Are results reaching Meta?" — last 30 days per channel: sent, waiting,
 * skipped, failed, why, and when the last one got through. Refreshed by
 * hand; the numbers come from /api/meta-ads/conversions/status.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiFetch, errorText } from '@/lib/api-fetch';
import { CONVERSIONS_CHANGED } from '@/components/settings/meta-conversions-events';
import type { ConversionStatus } from '@/lib/meta-ads/conversion-status';

const LABEL: Record<string, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', messenger: 'Messenger', lead_ads: 'Lead Ads', website: 'Website' };
const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function MetaResultsStatusCard() {
  const uid = useId();
  const [data, setData] = useState<ConversionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const res = await apiFetch('/api/meta-ads/conversions/status');
      const d = (await res.json()) as ConversionStatus;
      if (mine !== seq.current) return;
      setData({ ...d, channels: Array.isArray(d.channels) ? d.channels : [] });
      setFailed(null);
    } catch (err) {
      console.error('[conversions] status load failed:', err);
      if (mine !== seq.current) return;
      const msg = errorText(err, 'Could not load the results summary.');
      setFailed(msg);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Reload when Retry or the on/off switch (other card) changed the rows.
  useEffect(() => {
    const again = () => { void load(); };
    window.addEventListener(CONVERSIONS_CHANGED, again);
    return () => window.removeEventListener(CONVERSIONS_CHANGED, again);
  }, [load]);

  const total = data ? data.channels.reduce((s, c) => s + c.sent + c.waiting + c.skipped + c.failed, 0) : 0;

  return (
    <section aria-labelledby={`${uid}-h`} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={`${uid}-h`} className="text-[14px] font-semibold text-slate-800">Are results reaching Meta?</h3>
          <p className="mt-0.5 text-[12px] text-slate-500">The last 30 days, channel by channel. Lead Ads use the Lead Ads dataset; chats use your WhatsApp dataset. Meta only accepts results up to 7 days old, so older ones that did not go cannot be sent again.</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />} Refresh
        </Button>
      </div>

      {failed && <p role="alert" className="mt-3 text-[12px] text-rose-700">{failed}</p>}
      {!data && !failed && <div className="mt-3 h-24 animate-pulse rounded-xl bg-slate-100" aria-busy="true" aria-label="Loading results summary" />}

      {data && (
        <>
          {!data.setup.enabled && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">Sending results to Meta is switched off above, so nothing new is being sent.</p>}
          {total === 0 && data.setup.enabled ? (
            <p className="mt-3 text-[12px] text-slate-500">Nothing sent yet. Results appear here when a lead from an ad is qualified, won or lost.</p>
          ) : null}
          <ul className="mt-3 divide-y divide-slate-100">
            {data.channels.map((c) => {
              const n = c.sent + c.waiting + c.skipped + c.failed;
              return (
                <li key={c.channel} className="py-2.5 text-[12px]">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <span className="text-[13px] font-medium text-slate-800">{LABEL[c.channel] ?? c.channel}</span>
                    {c.channel === 'website' ? (
                      <span className="text-slate-500">Not counted here — sent separately by your website snippet.</span>
                    ) : n === 0 ? (
                      <span className="text-slate-400">Nothing yet</span>
                    ) : (
                      <span className="text-slate-600">{c.sent} sent · {c.waiting} waiting · {c.skipped} skipped · {c.failed} failed</span>
                    )}
                  </div>
                  {c.lastSentAt && <p className="mt-0.5 text-slate-500">Last sent <time dateTime={c.lastSentAt}>{fmt.format(new Date(c.lastSentAt))}</time></p>}
                  {c.channel === 'lead_ads' && n === 0 && !data.setup.leadAdsDataset && <p className="mt-0.5 text-amber-800">No Lead Ads dataset yet. Connect a dataset in Settings → Ads.</p>}
                  {c.channel === 'whatsapp' && n === 0 && !data.setup.whatsappDataset && <p className="mt-0.5 text-amber-800">No WhatsApp dataset yet. Connect WhatsApp with Quick Connect.</p>}
                  {c.channel === 'instagram' && n === 0 && !data.setup.whatsappDataset && <p className="mt-0.5 text-amber-800">Instagram sends through the WhatsApp dataset — connect it in Settings → Ads.</p>}
                  {c.channel === 'messenger' && n === 0 && !data.setup.messengerConnected && <p className="mt-0.5 text-amber-800">Messenger is not connected. Connect it in Settings → Channels; it uses its own dataset.</p>}
                  {c.reasons.length > 0 && (
                    <ul className="mt-1 space-y-0.5">
                      {c.reasons.map((r) => (
                        <li key={r.text} className="text-slate-600 [overflow-wrap:anywhere]">
                          <span className="font-medium">{r.count}×</span> {r.text} <span className="text-slate-500">{r.action}</span>
                        </li>
                      ))}
                      {c.reasonsMore > 0 && <li className="text-slate-500">and {c.reasonsMore} more</li>}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
