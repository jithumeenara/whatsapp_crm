'use client';

/**
 * "Whole website" in the Add Website dialog: finds the site's pages from
 * its sitemap (/api/ai-knowledge/site-pages) and lets the admin tick
 * which to add. Pages already added are shown ticked-off and locked.
 * The adding itself is done by the dialog, one page at a time.
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { ApiError, apiFetch, errorText } from '@/lib/api-fetch';
import { AiButton, AiHint, AiNotice } from './ui-kit';

export type SitePage = { url: string; already: boolean };

function shortPath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}` || '/';
  } catch {
    return url;
  }
}

export function SitePagesPicker({
  url,
  selected,
  onSelected,
  disabled,
}: {
  url: string;
  selected: string[];
  onSelected: (urls: string[]) => void;
  disabled?: boolean;
}) {
  const [pages, setPages] = useState<SitePage[] | null>(null);
  const [capped, setCapped] = useState(false);
  const [finding, setFinding] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);
  // A reply that lands after this picker is gone (mode switched, address
  // changed: the dialog remounts it with key={url}) must not select pages.
  useEffect(() => () => { seq.current += 1; }, []);

  async function find() {
    if (finding || !url.trim()) return;
    const mine = ++seq.current;
    setFinding(true);
    setError('');
    try {
      const res = await apiFetch('/api/ai-knowledge/site-pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      });
      const data = (await res.json()) as { pages?: SitePage[]; capped?: boolean };
      if (mine !== seq.current) return;
      const list = Array.isArray(data.pages) ? data.pages : [];
      setPages(list);
      setCapped(Boolean(data.capped));
      onSelected(list.filter((p) => !p.already).map((p) => p.url));
    } catch (err) {
      if (mine !== seq.current) return;
      // A site without a sitemap is the user's input, not a fault: a warning.
      if (err instanceof ApiError && err.status < 500) console.warn('[site-pages] not found:', err.message);
      else console.error('[site-pages] find failed:', err);
      setPages(null);
      onSelected([]);
      setError(errorText(err, 'Could not read that website.'));
    } finally {
      if (mine === seq.current) setFinding(false);
    }
  }

  function toggle(page: string, on: boolean) {
    onSelected(on ? [...selected, page] : selected.filter((p) => p !== page));
  }

  const fresh = pages?.filter((p) => !p.already) ?? [];

  return (
    <div className="space-y-2">
      <AiButton tone="outline" size="sm" onClick={() => void find()} disabled={disabled || finding || !url.trim()}>
        {finding ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
        {finding ? 'Reading the sitemap…' : 'Find pages'}
      </AiButton>

      {error && <AiNotice tone="error">{error}</AiNotice>}

      {pages && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12px] text-slate-600" aria-live="polite">
              {pages.length} {pages.length === 1 ? 'page' : 'pages'} found · {selected.length} selected
            </p>
            {fresh.length > 0 && (
              <div className="flex gap-1">
                <AiButton tone="ghost" size="sm" disabled={disabled} onClick={() => onSelected(fresh.map((p) => p.url))}>
                  Select all
                </AiButton>
                <AiButton tone="ghost" size="sm" disabled={disabled} onClick={() => onSelected([])}>
                  Clear
                </AiButton>
              </div>
            )}
          </div>
          <ul className="max-h-60 overflow-y-auto overscroll-contain rounded-xl ring-1 ring-slate-200/80">
            {pages.map((p) => (
              <li key={p.url} className="border-b border-slate-100 last:border-b-0">
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-1.5">
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-[#5B6CF9]"
                    checked={p.already || selected.includes(p.url)}
                    disabled={disabled || p.already}
                    onChange={(e) => toggle(p.url, e.target.checked)}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-slate-700" title={p.url}>
                    {shortPath(p.url)}
                  </span>
                  {p.already && <span className="shrink-0 text-[11px] text-slate-500">Added</span>}
                </label>
              </li>
            ))}
          </ul>
          {capped && <AiHint>Only the first {pages.length} pages are shown. Add the rest one at a time.</AiHint>}
        </>
      )}
    </div>
  );
}
