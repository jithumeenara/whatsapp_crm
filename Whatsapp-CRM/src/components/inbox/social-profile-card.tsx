'use client';

/**
 * Instagram / Messenger profile of the contact, as far as Meta shows it
 * (lib/meta/social-profile.ts): picture, @username, followers, verified,
 * who follows whom. Phone, email, location and posts are never available
 * from Meta, and a person who only commented (never messaged) shows
 * nothing until they do — the card says so instead of guessing.
 */

import { useEffect, useState } from 'react';
import { BadgeCheck } from 'lucide-react';
import { apiFetch } from '@/lib/api-fetch';

interface Profile {
  channel: 'instagram' | 'facebook';
  name: string | null;
  username: string | null;
  picture: string | null;
  followers: number | null;
  follows_you: boolean | null;
  you_follow: boolean | null;
  verified: boolean | null;
  unavailable: boolean;
}

function fmtCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K`;
  return n.toLocaleString('en-IN');
}

function Row({ p }: { p: Profile }) {
  const label = p.channel === 'instagram' ? 'Instagram' : 'Messenger';
  if (p.unavailable) {
    return (
      <p className="text-[11.5px] leading-relaxed text-slate-500">
        {label}: Meta shares the profile only after this person messages you.
      </p>
    );
  }
  return (
    <div className="flex items-start gap-2.5">
      {p.picture ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={p.picture} alt="" className="h-9 w-9 shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" />
      ) : (
        <span className="h-9 w-9 shrink-0 rounded-full bg-slate-100" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1 truncate text-[12.5px] font-semibold text-slate-800">
          <span className="truncate">{p.name ?? (p.username ? `@${p.username}` : label)}</span>
          {p.verified && <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-sky-600" aria-label="Verified" />}
        </p>
        <p className="truncate text-[11.5px] text-slate-500">
          {label}{p.username && p.name ? ` · @${p.username}` : ''}
        </p>
        <div className="mt-1 flex flex-wrap gap-1">
          {p.followers !== null && (
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600 tabular-nums">{fmtCount(p.followers)} followers</span>
          )}
          {p.follows_you && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">Follows you</span>}
          {p.you_follow && <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700">You follow</span>}
        </div>
      </div>
    </div>
  );
}

export function SocialProfileCard({ contactId }: { contactId: string }) {
  const [data, setData] = useState<{ instagram: Profile | null; facebook: Profile | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    apiFetch(`/api/contacts/${contactId}/social-profile`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setData(d); })
      .catch((err) => console.warn('[social-profile] not loaded:', err));
    return () => { cancelled = true; };
  }, [contactId]);

  const rows = [data?.instagram, data?.facebook].filter((p): p is Profile => Boolean(p));
  if (rows.length === 0) return null;
  return (
    <div className="border-b border-slate-100 px-4 py-3">
      <p className="mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400">Social profile</p>
      <div className="space-y-2.5">{rows.map((p) => <Row key={p.channel} p={p} />)}</div>
    </div>
  );
}
