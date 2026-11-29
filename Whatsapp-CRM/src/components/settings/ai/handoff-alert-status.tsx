'use client';

/**
 * Why a handover alert can't be sent, and what happened to the last one
 * (lib/ai/alert-status.ts). An alert that silently never arrives is the
 * worst failure an alert can have, so the screen says it plainly.
 * Re-checks after Settings → AI is saved (the 'ai-config-saved' event).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, BellRing } from 'lucide-react';
import { apiFetch } from '@/lib/api-fetch';
import { AiNotice } from './ui-kit';

type Status = {
  whatsapp_problem: string | null;
  last: { at: string; reason: string; outcome: string; delivered: number } | null;
};

function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

export function HandoffAlertStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const data = (await (await apiFetch('/api/ai-config/alert-status', { cache: 'no-store' })).json()) as Status;
      if (seq === loadSeq.current) setStatus(data);
    } catch (err) {
      // A status line only: the rest of the screen works without it.
      console.error('[handoff-alert-status] load failed:', err);
    }
  }, []);

  useEffect(() => {
    void load();
    const onSaved = () => void load();
    window.addEventListener('ai-config-saved', onSaved);
    return () => window.removeEventListener('ai-config-saved', onSaved);
  }, [load]);

  if (!status || (!status.whatsapp_problem && !status.last)) return null;

  return (
    <div className="space-y-2" role="status">
      {status.whatsapp_problem && (
        <AiNotice tone="error" icon={<AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />}>
          {status.whatsapp_problem}
        </AiNotice>
      )}
      {status.last && (
        <AiNotice
          tone={status.last.delivered > 0 ? 'success' : 'warning'}
          icon={<BellRing className="h-3.5 w-3.5" aria-hidden="true" />}
        >
          <span className="break-words">
            Last alert, {when(status.last.at)}: {status.last.outcome}
          </span>
        </AiNotice>
      )}
    </div>
  );
}
