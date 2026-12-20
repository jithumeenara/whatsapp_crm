/**
 * In-memory per-key rate limiter.
 *
 * Fixed-window counter (not token bucket): every identifier gets a
 * fresh N-request budget each window. Simple, allocation-light, and
 * fine for a single-instance VPS — which is how forkers of this
 * template will usually deploy.
 *
 * Trade-off: a single Node process holds the Map, so horizontal scale
 * (multiple regions, multiple Hostinger nodes, Vercel serverless fan-
 * out) silently defeats the limit. If you scale beyond one instance,
 * swap the `check` implementation for Redis / Upstash / Cloudflare
 * Durable Objects keeping the same return shape. The call sites won't
 * change.
 *
 * Memory: entries are ~50 bytes each. With LIGHT_SWEEP below, expired
 * keys get cleared opportunistically on every ~1 000th call, so a
 * healthy instance stays in the low-MB range even with thousands of
 * distinct users. No background timer — works in serverless edge
 * runtimes that don't keep timers alive across requests.
 */

import { NextResponse } from 'next/server';

export interface RateLimitOptions {
  /** Max requests allowed in `windowMs`. */
  limit: number;
  /** Window size, milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  success: boolean;
  /** Requests still allowed in the current window. */
  remaining: number;
  /** Unix ms when the bucket refills. */
  reset: number;
  limit: number;
}

interface Entry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Entry>();

// Opportunistic cleanup. Running a sweep on every call would be
// quadratic; running it 1-in-N lets the Map self-drain without a
// background timer.
const LIGHT_SWEEP_EVERY = 1000;
let callsSinceSweep = 0;

/** A ceiling on live buckets. Public routes key on the caller's address
 *  or a token from the URL, so a flood of distinct keys inside one window
 *  (a ten-minute form window, say) would otherwise grow the Map without
 *  bound. Past it, expired buckets go first, then the oldest — which can
 *  only ever give somebody a fresh budget early, never take one away. */
const MAX_BUCKETS = 50_000;

function makeRoom(now: number) {
  if (buckets.size < MAX_BUCKETS) return;
  sweepExpired(now);
  // Make room for a while, not for one key: a sweep per insert at the
  // ceiling would make every request walk the whole Map.
  const target = Math.floor(MAX_BUCKETS * 0.9);
  while (buckets.size > target) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

function sweepExpired(now: number) {
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}

export function checkRateLimit(
  key: string,
  { limit, windowMs }: RateLimitOptions,
): RateLimitResult {
  const now = Date.now();

  callsSinceSweep += 1;
  if (callsSinceSweep >= LIGHT_SWEEP_EVERY) {
    callsSinceSweep = 0;
    sweepExpired(now);
  }

  const entry = buckets.get(key);

  if (!entry || entry.resetAt <= now) {
    if (!entry) makeRoom(now);
    else buckets.delete(key); // re-inserted below, so Map order stays oldest-first
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { success: true, remaining: limit - 1, reset: now + windowMs, limit };
  }

  if (entry.count >= limit) {
    return { success: false, remaining: 0, reset: entry.resetAt, limit };
  }

  entry.count += 1;
  return {
    success: true,
    remaining: limit - entry.count,
    reset: entry.resetAt,
    limit,
  };
}

/**
 * Standard 429 response with the headers clients expect (RFC 6585 +
 * draft-ietf-httpapi-ratelimit-headers). Callers just `return` this.
 */
export function rateLimitResponse(result: RateLimitResult): NextResponse {
  const retryAfterSec = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return NextResponse.json(
    {
      error: 'Rate limit exceeded',
      retry_after_seconds: retryAfterSec,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSec),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': String(Math.ceil(result.reset / 1000)),
      },
    },
  );
}

/** Preconfigured budgets, tweak here not at call sites. */
export const RATE_LIMITS = {
  /** Individual message send. 60/min per user = one per second
   *  sustained, comfortable for a live human typing. */
  send: { limit: 60, windowMs: 60_000 },
  /** Broadcast dispatch. 5/min per user — even a 1 000-recipient
   *  broadcast is one call; this caps the rate at which a single user
   *  can launch campaigns, not the messages inside one. */
  broadcast: { limit: 5, windowMs: 60_000 },
  /** Creating or starting a campaign through /api/broadcasts (create,
   *  process, retry, rescue). Looser than `broadcast` because one
   *  campaign with automatic follow-ups is several creates in a row, but
   *  still a ceiling on a script launching sends in a loop. Per user. */
  broadcastCreate: { limit: 20, windowMs: 60_000 },
  /** Reaction add/swap/remove. More permissive than send — users
   *  fidget with reactions and a single "swap" is actually two calls
   *  (remove + add) under the hood. */
  react: { limit: 120, windowMs: 60_000 },
  /** Invitation peek (public, per-IP). 30/min lets a forwarded link
   *  retry a handful of times under flaky connectivity without
   *  enabling brute-force token enumeration. With 256-bit tokens the
   *  enumeration risk is theoretical; this is belt-and-braces. */
  invitationPeek: { limit: 30, windowMs: 60_000 },
  /** Invitation redeem (authed, per-IP+user). Tighter than peek —
   *  successful redemption mutates two profiles and an invite row, so
   *  the abuse surface is "spam join attempts." */
  invitationRedeem: { limit: 10, windowMs: 60_000 },
  /** Admin-only account / member-management actions: create/revoke
   *  invitation, rename account, change member role, remove member,
   *  transfer ownership. 30/min per user is comfortably above any
   *  realistic legitimate use (the Members tab is a clicks-only UI)
   *  while still bounding accidental abuse from a script run in a
   *  loop or a compromised admin session spamming role flips. */
  adminAction: { limit: 30, windowMs: 60_000 },
  /** Login attempts per IP. 10 per 15 min = enough for a human who
   *  mistyped their password a few times; blocks credential stuffing
   *  and brute-force at the source. Window is per-IP so a shared NAT
   *  is treated as one client (acceptable trade-off vs. no limit). */
  login: { limit: 10, windowMs: 15 * 60_000 },
  /** Account signup (public, per-IP). 5 per hour. Every success here
   *  writes a User, an Account and a Profile with no approval step in
   *  between, so an unlimited endpoint is an invitation to fill the
   *  database from a script. Five is far above what a real person
   *  signing up once will ever need. */
  register: { limit: 5, windowMs: 60 * 60_000 },
  /** Password change (authed, per-user). 10 per 15 min. The limit is
   *  not about guessing — the caller is already signed in — it is
   *  about cost: every attempt runs bcrypt, which is deliberately slow
   *  and burns a core each time. On a small server a loop against this
   *  endpoint is a cheap way to make the whole CRM crawl. */
  passwordChange: { limit: 10, windowMs: 15 * 60_000 },
  /** Email verification link (public, per-IP). 20 per 15 min. The
   *  token is a SHA-256 of a random value, so guessing it is not the
   *  worry; the worry is that each attempt costs a database lookup and
   *  nothing stopped a script from making them. */
  emailVerify: { limit: 20, windowMs: 15 * 60_000 },
  /** Browser CSP violation reports (public, per-IP). 60 per 15 min.
   *  Generous, because one page load can legitimately produce several
   *  distinct violations and a real browser is not the problem here —
   *  the limit exists because the endpoint has to be unauthenticated
   *  (the user agent posts it, not the app) and anything unauthenticated
   *  needs a ceiling. Reports past the limit are dropped, which costs a
   *  duplicate of something already recorded. */
  cspReport: { limit: 60, windowMs: 15 * 60_000 },
  /** External API key reads. 120 req/min per key — comfortable for
   *  polling integrations (HMS, LMS, etc.) without enabling abuse. */
  apiRead:  { limit: 120, windowMs: 60_000 },
  /** External API key writes. 60 req/min per key — one write per
   *  second sustained; tight enough to prevent mass-create abuse. */
  apiWrite: { limit:  60, windowMs: 60_000 },
  /** Inbound channel webhooks authenticated by a URL-embedded secret (SMS
   *  via MSG91, Email via SendGrid Inbound Parse) rather than a
   *  cryptographic signature — MSG91's own webhook auth scheme isn't
   *  confirmed from current docs, and Inbound Parse has no signature by
   *  default. 60/min per IP is comfortable for real provider traffic
   *  bursts while still meaningfully slowing secret-guessing brute force —
   *  belt-and-braces alongside the secret's own ~192 bits of entropy, same
   *  reasoning as invitationPeek above. */
  inboundWebhookSecret: { limit: 60, windowMs: 60_000 },
  /** "Send test message" in SMS settings. 5/min per user — each call
   *  dispatches a real, provider-billed SMS, so this is intentionally
   *  tight (just enough to retry a typo'd number a few times). */
  smsTestMessage: { limit: 5, windowMs: 60_000 },
  /** MFA login-start (password check + code dispatch), per-IP. Same
   *  budget as `login` — this is the actual authentication attempt now
   *  that MFA exists, so it needs the same brute-force protection. */
  mfaStart: { limit: 10, windowMs: 15 * 60_000 },
  /** MFA code verification, per-IP. Tighter than mfaStart since this is
   *  the step an attacker would actually brute-force a 6-digit code
   *  against — kept low enough that guessing 1 in 1,000,000 is infeasible
   *  well before the window resets, on top of the 5-attempts-per-challenge
   *  cap already enforced in mfa.ts itself. */
  mfaVerify: { limit: 15, windowMs: 15 * 60_000 },
  /** "Start new chat" — creates a Contact + Conversation for a
   *  manually-entered phone number. Lighter than `send` since it's a
   *  one-time setup step per number, but still capped to stop a script
   *  from mass-creating fake contacts. */
  newChat: { limit: 20, windowMs: 60_000 },
  /** Settings > Profile "Verify" — send a WhatsApp/SMS code or a
   *  verification email link, per user. Same budget as mfaStart since
   *  this dispatches a real, provider-billed message/email each call. */
  profileVerifyStart: { limit: 10, windowMs: 15 * 60_000 },
  /** Settings > Profile — submitting the 6-digit phone code. Same budget
   *  as mfaVerify for the same brute-force reasoning. */
  profileVerifyConfirm: { limit: 15, windowMs: 15 * 60_000 },
  /** One paid model call a person asks for — translate a message, a
   *  test-chat turn, a live-voice ticket. Per user. 30/min is far past
   *  what anyone clicks, and stops a loop billing the tenant's key. */
  aiCall: { limit: 30, windowMs: 60_000 },
  /** A paid job that runs many model calls at once — an eval run, a
   *  knowledge re-index, reading an uploaded file. Per account, since
   *  the bill is the account's whichever admin clicks. */
  aiBatch: { limit: 10, windowMs: 10 * 60_000 },
  /** File uploads and imports, per person: a script or a stuck page must
   *  not fill the disk. Thirty a minute is far beyond anyone attaching
   *  files by hand. */
  upload: { limit: 30, windowMs: 60_000 },
  /** Reading a website's sitemaps to list its pages (up to seven fetches
   *  from this server per call). Per account. */
  knowledgeSitePages: { limit: 10, windowMs: 10 * 60_000 },
  /** Adding a website page to the knowledge base: this server fetches it,
   *  and Gemini may read a scanned PDF. One "Whole website" run (up to 50
   *  pages) fits; a script looping does not. Per account. */
  knowledgeWebsite: { limit: 60, windowMs: 10 * 60_000 },
} as const;

/** Test-only helper. Clears the in-memory state so unit tests don't
 *  leak buckets across files. Not wired up in production code. */
export function __bucketCountForTests(): number {
  return buckets.size;
}

export function __resetRateLimitForTests() {
  buckets.clear();
  callsSinceSweep = 0;
}
