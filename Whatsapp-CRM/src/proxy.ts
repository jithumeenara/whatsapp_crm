import { NextRequest, NextResponse } from 'next/server'
import { clientIpKey } from '@/lib/net/client-ip'
import { isCrossSiteWrite } from '@/lib/net/same-origin'
import { makeNonce, strictCsp, reportingEndpoints } from '@/lib/security/csp'
import { getToken } from 'next-auth/jwt'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
// Auto-logout after this long with zero real user interaction (mouse,
// keyboard, touch, scroll) anywhere in the app — enforced here, not just
// client-side, since `lastActivity` lives inside the signed JWT itself and
// is only ever refreshed via an explicit session update the client fires
// on real activity (see auth.ts's jwt callback + use-idle-timeout.ts). A
// client that stopped running JS (or a stolen cookie replayed elsewhere)
// can't extend this by itself — the check below runs on every request.
//
// It is imported rather than written here because this is the number the
// presence indicator, the flow agent picker and the conversation-release
// rule all have to agree with. See the file for what went wrong when
// each of them held its own copy.
import { IDLE_TIMEOUT_MS } from '@/lib/auth/session-timing'
import { ABSOLUTE_SESSION_MAX_AGE_S, signedInAt, type SessionClaims } from '@/lib/auth/session-guard'
import { flowEndpointRewrite } from '@/lib/flows/endpoint-path'

// Public paths that never require a session
const PUBLIC_PATHS = new Set([
  '/login',
  '/signup',
  '/forgot-password',
  // The browser posts CSP violation reports itself, with no session —
  // it is the user agent reporting, not the application. Behind the
  // session check these would be redirected to /login and the report
  // would be an empty log that looked like a clean result, which is the
  // worst possible outcome for something whose whole purpose is to say
  // whether the strict policy is safe. Rate limited below, and the
  // route stores nothing.
  '/api/csp-report',
  // PhonePe's payment-link webhook — server to server, no session. The
  // route checks the tenant's SHA256(username:password) header and then
  // trusts only PhonePe's own status API, never the body; POST only.
  '/api/payments/phonepe/webhook',
  // Razorpay's payment-link webhook — server to server, no session. POST
  // only; nothing is acted on until the tenant's own webhook secret
  // verifies the signature. Behind the session check every call got a
  // 401, so a paid link never marked itself paid.
  '/api/whatsapp/payments/webhook',
  '/api/audit/head', // off-server audit check; GET only, bearer AUDIT_HEAD_TOKEN checked in the route
])

// Paths whose prefix is always public (NextAuth internals, public API)
const PUBLIC_PREFIXES = [
  '/api/auth/',
  '/api/invitations/',
  '/api/whatsapp/webhook',
  '/api/instagram/webhook',   // Meta Instagram webhook — server-to-server, no session cookie
  '/api/telegram/webhook/',   // Telegram bot updates — server-to-server, checked by its secret header
  '/api/facebook/webhook',    // Meta Facebook Messenger webhook — server-to-server, no session cookie
  // One picture/video for Instagram to fetch while publishing (Meta's
  // servers have no session). GET only; the route checks a signed,
  // 30-minute token naming one file in that workspace's own upload folder,
  // and the real file type from its bytes (src/lib/meta/social-media-token.ts).
  '/api/social/media/',
  '/api/flows/data-exchange/', // Meta WhatsApp Flows data-exchange (server-to-server, RSA-encrypted)
  // Microsoft Graph new-mail notifications. Checked in the route by a
  // per-mailbox clientState; POST only, and GET is not handled there.
  '/api/email/microsoft/notify',
  // Provider-secret-authenticated inbound webhooks (SMS: MSG91/TextBee,
  // Email: SendGrid Inbound Parse, RCS: Twilio) — each has its own secret
  // embedded in the URL path or a signature header verified inside the
  // route handler itself (see /api/sms/webhook/[secret]/route.ts,
  // /api/email/webhook/[secret]/route.ts, /api/rcs/webhook/route.ts). Were
  // missing from this allowlist entirely, so every request 401'd before
  // ever reaching that in-route verification — inbound SMS/Email/RCS never
  // actually worked in production.
  '/api/sms/webhook/',
  '/api/email/webhook/',
  '/api/rcs/webhook',
  // Cron sweeps — called by an external scheduler (crontab/systemd timer),
  // never by a logged-in browser. Each has its own timing-safe secret
  // check against AUTOMATION_CRON_SECRET inside the route handler itself
  // (see chatbot/cron/route.ts) — that's what actually secures these, the
  // same pattern as the webhook endpoints above.
  '/api/chatbot/cron',
  '/api/flows/cron',
  '/api/automations/cron',
  '/api/scheduled-messages/cron',
  // The voice agent asking what prompt to use for the call it has just
  // answered. Pipecat runs on its own machine and holds no session; the
  // timing-safe VOICE_AGENT_SECRET check inside the route is what secures
  // it, same as the crons above.
  '/api/voice/',
  // The MCP endpoint. No session, by design — every request carries an
  // API key this app issued, verified in the route itself. Listing it
  // here is what lets that check be the only one, rather than a second
  // gate that a non-browser client can never pass.
  '/api/mcp',
  // A Data Store table's public "Get Data" form, and its submit
  // endpoint. The link's 256-bit token is what grants access; the route
  // exports POST only and limits, size-caps and bot-checks every
  // request itself (src/app/api/forms/[token]/route.ts). The page reads
  // nothing but the form's own definition.
  '/f/',
  '/api/forms/',
  // A person's private "check your details" link (src/lib/verify). The
  // signed link is what grants access, to that one sheet row; the route
  // exports POST only and rate-limits per address and per link.
  '/v/',
  '/api/v/',
  // A giveaway's public proof page and its hashed entry list
  // (src/app/g/[token]). Read-only, GET only; the random 192-bit token is
  // the only lookup, nothing shows before the draw is closed, and the
  // page rate-limits per address. No raw Meta ids or contact data.
  '/g/',
  // follow gate's one-time content link (src/app/dl/[token]/route.ts)
  '/dl/',
  // Website chat (src/lib/webchat). Visitors have no account here. The
  // routes check the widget key, a bearer session token for anything
  // about a conversation, the origin, and their own rate limits; the
  // staff-facing settings routes live under /api/website-chat/, which is
  // NOT public.
  '/api/webchat/',
  // Google Apps Script in a business's sheet says "this sheet changed".
  // POST only, checked against the link's secret, rate-limited; it carries
  // no data and triggers nothing but a sync of that one link.
  '/api/google/sheet-ping',
  '/_next/',
  '/favicon',
  '/icon',   // Next.js App Router favicon generator
  '/join/',  // invitation acceptance flow
]

/**
 * The unauthenticated (or cheap-to-abuse) endpoints and what each is
 * allowed. Keyed by exact path and method so a rule cannot quietly
 * widen to cover something it was never reasoned about.
 */
const AUTH_LIMITS = [
  { path: '/api/auth/callback/credentials', method: 'POST', key: 'login', rule: RATE_LIMITS.login },
  { path: '/api/auth/register', method: 'POST', key: 'register', rule: RATE_LIMITS.register },
  { path: '/api/auth/password', method: 'POST', key: 'pwchange', rule: RATE_LIMITS.passwordChange },
  { path: '/api/auth/verify-email', method: 'GET', key: 'emailverify', rule: RATE_LIMITS.emailVerify },
  { path: '/api/csp-report', method: 'POST', key: 'cspreport', rule: RATE_LIMITS.cspReport },
] as const

/**
 * Every response leaves here carrying the strict policy, in report-only
 * form.
 *
 * ── Why the wrapper, rather than editing seven return statements ────
 *
 * The routing below has seven exits — rate limited, public, API key,
 * unauthorised, idle, redirected, allowed. A header added at some of
 * them is a header missing at the others, and the ones it would be
 * missing from are exactly the interesting ones: the login redirect,
 * the 401. So the routing decides what to return and this decides what
 * every return carries, and neither can forget the other.
 *
 * See src/lib/security/csp.ts for why the strict policy is report-only
 * and what has to happen before it can enforce.
 */
export async function proxy(req: NextRequest) {
  const nonce = makeNonce()

  // Next.js reads the nonce from the request's own CSP header and
  // stamps it on the inline scripts it emits. Without this the
  // report-only policy would flag Next's own hydration script on every
  // page and drown the real findings — the report has to be about
  // Razorpay and Meta, not about the framework.
  const forwarded = new Headers(req.headers)
  forwarded.set('x-nonce', nonce)
  // The dashboard layout has to know which page was asked for, and a
  // layout is not given the address. Next does not pass one, and the
  // proxy is the only place that reliably has it before the page
  // renders — so it is handed over here. See (dashboard)/layout.tsx,
  // which uses it to refuse a page this member may not open.
  forwarded.set('x-pathname', req.nextUrl.pathname)
  forwarded.set('Content-Security-Policy', strictCsp(nonce))
  // Every request gets an id made here, never taken from the caller, so
  // the audit log can group what one request did and a caller cannot
  // slip their request into someone else's group (audit plan §7).
  const requestId = crypto.randomUUID()
  forwarded.set('x-request-id', requestId)

  const res = await route(req, forwarded)
  res.headers.set('x-request-id', requestId)

  // Report-only, never enforcing. The policy in next.config.ts is what
  // the browser actually obeys; this one it only checks and reports on,
  // so nothing that works today can stop working because of it.
  //
  // Not on the website chat frame: it is framed by other sites on
  // purpose and sends its own enforcing policy, so the app's "never
  // framed" report would fire on every visitor who opens a chat.
  if (req.nextUrl.pathname.startsWith('/api/webchat/frame/')) return res
  res.headers.set('Content-Security-Policy-Report-Only', strictCsp(nonce))
  res.headers.set('Reporting-Endpoints', reportingEndpoints())
  return res
}

async function route(req: NextRequest, forwarded: Headers) {
  const { pathname } = req.nextUrl

  // ── Throttle the unauthenticated doors before anything else ──────
  //
  // These run here rather than inside each route because this is the
  // one place every request passes through, and because a limit that
  // lives in a route is a limit somebody can forget to add to the next
  // route. The login entry was already here; the other three were not,
  // and each of them is reachable without a session.
  //
  // Note the keys are prefixed per rule. Sharing one bucket across all
  // four would let a burst of signups lock a legitimate user out of
  // signing in, which is the wrong failure.
  const limited = AUTH_LIMITS.find(
    (rule) => rule.path === pathname && rule.method === req.method,
  )
  if (limited) {
    const result = checkRateLimit(
      `${limited.key}:${clientIpKey(req.headers)}`,
      limited.rule,
    )
    if (!result.success) return rateLimitResponse(result)
  }

  // A Flow whose endpoint on Meta was set to its editor page
  // (/flows/<id>) instead of /api/flows/<id>/webhook: Meta's server was
  // sent to the login page. Its POST goes to the real endpoint instead.
  const flowEndpoint = flowEndpointRewrite(req.method, pathname, req.headers)
  if (flowEndpoint) {
    return NextResponse.rewrite(new URL(flowEndpoint, req.url), { request: { headers: forwarded } })
  }

  // NextAuth's session *update* (POST /api/auth/session) sits under the
  // public /api/auth/ prefix, and its jwt callback stamps a fresh
  // lastActivity on every update. Let through unchecked, an idle session
  // could revive itself with one request — the very thing the check
  // below exists to stop. Reading the session (GET) changes nothing and
  // is left alone.
  if (pathname === '/api/auth/session' && req.method === 'POST') {
    const token = await sessionToken(req)
    if (token && isIdle(token)) return idleResponse(req, pathname)
  }

  // Let public routes through immediately
  if (
    PUBLIC_PATHS.has(pathname) ||
    PUBLIC_PREFIXES.some((p) => underPrefix(pathname, p)) ||
    // Meta WhatsApp Flows webhook — server-to-server call from Meta (RSA-encrypted, no session cookie).
    // Pattern: /api/flows/{uuid}/webhook
    /^\/api\/flows\/[^/]+\/webhook$/.test(pathname) ||
    // The virus scanner's callback — server to server, no session. The
    // route accepts only the signature of the file id it was given
    // (src/lib/files/scan-signature.ts). Exactly this path, nothing near it.
    /^\/api\/file-manager\/[0-9a-f-]{36}\/scan-result$/.test(pathname) ||
    // The Pixel-pairing snippet on a client's own website (Settings → Ads).
    // A visitor's browser has no session here; the route checks the
    // account's web_events_secret and its own rate limit. Behind the
    // session check it answered 401 to every visitor, preflight included.
    pathname === '/api/meta-ads/track'
  ) {
    return NextResponse.next({ request: { headers: forwarded } })
  }

  // API key auth — let Bearer wcrm_ requests pass through to the route handler.
  // The route handler (requireRoleOrApiKey) performs the actual key verification
  // against the database; the middleware only skips the session check here.
  //
  // Only for /api/: a page has no API-key login, so the header must not
  // stand in for a session there. And only past the idle check: the
  // header costs nothing to invent, and routes that authenticate by
  // session (requireRole) never look at it — so an idle session that
  // simply added "Bearer wcrm_x" used to skip the timeout entirely, and
  // could even POST /api/heartbeat to make itself fresh again.
  const authHeader = req.headers.get('authorization') ?? ''
  if (authHeader.startsWith('Bearer wcrm_') && pathname.startsWith('/api/')) {
    const token = await sessionToken(req)
    if (token && isIdle(token)) return idleResponse(req, pathname)
    return NextResponse.next({ request: { headers: forwarded } })
  }

  // Inbound webhook uses its own secret token in the query string
  if (pathname === '/api/external/webhook') {
    return NextResponse.next({ request: { headers: forwarded } })
  }

  // Verify session via JWT (Edge-safe — no Prisma required)
  const token = await sessionToken(req)

  if (!token?.id) {
    // API routes → 401 JSON (clients handle this)
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    // Page routes → redirect to login, preserving destination
    const loginUrl = req.nextUrl.clone()
    loginUrl.pathname = '/login'
    loginUrl.searchParams.set('callbackUrl', pathname)
    return NextResponse.redirect(loginUrl)
  }

  // Idle timeout — lastActivity is seeded at sign-in and only moves forward
  // via an explicit client-triggered session update, so this reflects real
  // inactivity, not just "the tab is open."
  if (isIdle(token)) return idleResponse(req, pathname)

  // CSRF, second lock (src/lib/net/same-origin.ts): a signed-in request
  // that changes something must come from this app's own pages.
  if (
    pathname.startsWith('/api/') &&
    isCrossSiteWrite({
      method: req.method,
      origin: req.headers.get('origin'),
      secFetchSite: req.headers.get('sec-fetch-site'),
      requestHost: req.headers.get('x-forwarded-host') ?? req.headers.get('host'),
      appUrl: process.env.NEXT_PUBLIC_APP_URL ?? null,
    })
  ) {
    return NextResponse.json({ error: 'This request did not come from the app, so it was refused.' }, { status: 403 })
  }

  return NextResponse.next({ request: { headers: forwarded } })
}

const SESSION_COOKIE =
  process.env.NODE_ENV === 'production' ? '__Secure-authjs.session-token' : 'authjs.session-token'

/**
 * Is `pathname` inside `prefix`? An entry ending in "/" covers what is
 * below it; any other entry covers itself and what is below it, but not
 * a longer name that merely starts the same way. Plain startsWith made
 * "/api/mcp" also cover "/api/mcp-anything" and "/icon" cover
 * "/iconsettings" — nothing like that exists today, and the next route
 * somebody adds with such a name should not be public by accident.
 */
function underPrefix(pathname: string, prefix: string): boolean {
  if (prefix.endsWith('/')) return pathname.startsWith(prefix)
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function sessionToken(req: NextRequest) {
  return getToken({ req, secret: process.env.NEXTAUTH_SECRET, cookieName: SESSION_COOKIE })
}

/**
 * Past the idle limit? Missing lastActivity on an older token (issued
 * before this feature existed) falls back to the sign-in time so a pre-existing
 * session doesn't get treated as infinitely fresh.
 */
function isIdle(token: SessionClaims & { lastActivity?: unknown }): boolean {
  // The absolute cap, too. NextAuth's own exp cannot hold it: every
  // session refresh and every heartbeat re-signs the token with a fresh
  // iat and exp. signedInAt() is the original sign-in (authTime, set by
  // auth.ts and carried on every re-sign; iat for older tokens) — see
  // src/lib/auth/session-guard.ts.
  const signedIn = signedInAt(token)
  if (signedIn !== null && Date.now() / 1000 - signedIn > ABSOLUTE_SESSION_MAX_AGE_S) return true
  // Missing lastActivity on an older token falls back to the sign-in
  // time, so a pre-existing session isn't treated as infinitely fresh —
  // and not to iat, which every re-sign moves forward.
  const lastActivity =
    typeof token.lastActivity === 'number' ? token.lastActivity : (signedIn ?? 0) * 1000
  return Date.now() - lastActivity > IDLE_TIMEOUT_MS
}

/** Signed out for inactivity: 401 for an API, the login page otherwise. */
function idleResponse(req: NextRequest, pathname: string) {
  if (pathname.startsWith('/api/')) {
    const res = NextResponse.json({ error: 'Session expired due to inactivity' }, { status: 401 })
    res.cookies.delete(SESSION_COOKIE)
    return res
  }
  const loginUrl = req.nextUrl.clone()
  loginUrl.pathname = '/login'
  loginUrl.searchParams.set('callbackUrl', pathname)
  loginUrl.searchParams.set('reason', 'idle')
  const res = NextResponse.redirect(loginUrl)
  res.cookies.delete(SESSION_COOKIE)
  return res
}

export const config = {
  // Run on all routes except static assets.
  //
  // `audio/` is excluded because the live voice console loads an
  // AudioWorklet module from /public/audio. Anything under /public that
  // is not an image was being matched and redirected to /login, and a
  // worklet module handed a redirect fails as an AbortError — surfacing
  // as "the microphone stopped responding", which points nowhere near an
  // auth matcher. The file carries no data and needs no session.
  //
  // `webchat/` is the website chat's install script and window assets,
  // loaded by visitors on other websites — same reasoning, no data.
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|audio/|webchat/|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
