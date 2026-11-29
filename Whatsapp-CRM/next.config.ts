import type { NextConfig } from "next";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deploymentIdFor } from "./src/lib/deploy/deployment-id";

const isDev = process.env.NODE_ENV === "development";

/**
 * This directory, resolved from the config file's own location.
 *
 * import.meta.url rather than __dirname: this file is ESM, where
 * __dirname does not exist, and process.cwd() is wherever the build was
 * launched from rather than where the app actually lives.
 */
const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** NEXT_BUILD_CPUS as a worker count from 1 to 8, or undefined. */
function buildCpus(): number | undefined {
  const n = Number(process.env.NEXT_BUILD_CPUS);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? n : undefined;
}

/**
 * Baseline security headers applied to every response.
 *
 * CSP is enforced via `Content-Security-Policy`.
 * `'unsafe-inline'` is required for Next.js hydration scripts and
 * Tailwind inline styles; `'unsafe-eval'` is used in dev mode only.
 *
 * Status (Oct 2026 audit): script-src 'unsafe-inline' is still enforced,
 * so this policy does little against an injected inline script. The
 * nonce-based strict policy (src/lib/security/csp.ts, no 'unsafe-inline'
 * and no 'unsafe-eval' for scripts) is sent report-only by the proxy on
 * every response; once /api/csp-report stays empty through a real
 * payment and an Embedded Signup, it should replace this one.
 * 'unsafe-eval' is never sent in production.
 *
 * The rest of the headers are straight blocks, safe to enforce today:
 *   - HSTS: only meaningful on HTTPS (no-op on http://localhost).
 *   - X-Content-Type-Options / X-Frame-Options / Referrer-Policy:
 *     baseline OWASP hardening, no behavioural cost.
 *   - Permissions-Policy: everything we don't use is denied outright,
 *     so a supply-chain compromise or a forgotten plugin can't silently
 *     opt back in. `microphone=(self)` is the one exception — the AI
 *     voice console needs it, and `()` denies the feature to *every*
 *     origin including this one, which is a document-level block no
 *     browser or operating system permission can override.
 */
const SECURITY_HEADERS = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    // microphone=(self): needed by the live voice console in Settings →
    // AI Config, and by dictation in the inbox composer.
    //
    // This was "microphone=()" — deny to all origins — which is a
    // document-level refusal that sits above every other permission.
    // The symptom was thoroughly misleading: the browser's own site
    // panel showed the microphone allowed, Windows was allowing it, and
    // getUserMedia still threw NotAllowedError while
    // navigator.permissions reported "denied". Every one of those is
    // correct behaviour for a policy-denied document, and none of them
    // points at the header.
    //
    // (self) and not (*): only this origin, never an embedded frame.
    value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
  },
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      // Next.js needs 'unsafe-inline' for its inline hydration script.
      // 'unsafe-eval' is restricted to dev only — Turbopack uses it but
      // production builds do not need it.
      // Razorpay checkout.js and any scripts it loads dynamically.
      // connect.facebook.net serves Meta's JS SDK, loaded client-side for
      // WhatsApp/Instagram/Facebook Embedded Signup (FB.init/FB.login) —
      // without it here the script silently fails to load and the
      // "Connect with Facebook" button is stuck disabled forever, with no
      // console error a non-technical user would notice.
      `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""} https://*.razorpay.com https://connect.facebook.net https://apis.google.com`,
      // Tailwind + inline style attributes on lots of components.
      "style-src 'self' 'unsafe-inline'",
      // Supabase public-bucket avatars, contact avatars (arbitrary
      // https URLs paste-able from the UI), OG images, data URLs for
      // tiny inline assets.
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      // blob:: a voice message recorded in the Inbox is previewed from a
      // local blob URL before it is sent. Without this, default-src
      // 'self' applied and the preview would not play.
      "media-src 'self' blob:",
      // Supabase REST + realtime (WSS). Most Meta API calls happen
      // server-side, but the Embedded Signup JS SDK itself pings
      // *.facebook.com client-side (cookie/session sync, app-event
      // logging) once loaded, so that needs to be allowed too.
      // Razorpay: wildcard covers checkout.razorpay.com, api.razorpay.com,
      // cdn.razorpay.com, lumberjack.razorpay.com and any other subdomains
      // the checkout modal needs.
      // The live voice console opens ws(s)://<this host>/api/ai/live-voice.
      // 'self' covers a same-origin WebSocket — CSP3 matches ws/wss
      // against an http/https origin of the same host and port, and
      // Chromium implements it — so no extra entry is needed here.
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.razorpay.com https://*.facebook.com https://connect.facebook.net https://*.googleapis.com",
      // Razorpay checkout modal renders as an iframe — wildcard covers all subdomains.
      // *.facebook.com: the Embedded Signup JS SDK opens its own login
      // dialog and a hidden cross-domain-communication iframe from here.
      // 'self': the live preview in Settings → Website Chat frames this
      // app's own chat window (/api/webchat/frame/…).
      "frame-src 'self' https://*.razorpay.com https://*.facebook.com https://docs.google.com https://drive.google.com https://accounts.google.com https://content.googleapis.com",
      "frame-ancestors 'none'",
      // Nothing in the app uses <object> or <embed>; default-src 'self'
      // would otherwise allow a plugin document from this origin.
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
] as const;

const COOP = { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" } as const;
const CORP = { key: "Cross-Origin-Resource-Policy", value: "same-origin" } as const;

const nextConfig: NextConfig = {
  /**
   * Pin the workspace root rather than letting Turbopack infer it.
   *
   * Inference walks upwards looking for a lockfile and takes the
   * highest one it finds. On a server with a stray package-lock.json in
   * the parent directory it therefore chose the parent, and resolved
   * PostCSS plugins against a node_modules that does not contain them —
   * failing with "Cannot find module '@tailwindcss/postcss'" while the
   * package sat correctly installed one directory down.
   *
   * The error names a missing module, so it reads as a dependency
   * problem rather than a path one, and reinstalling does not fix it.
   * Pinning the root makes the build independent of whatever else
   * happens to sit above the app on a given machine.
   */
  turbopack: { root: APP_ROOT },

  // pdfkit reads its own font and data files from disk, which breaks once it is bundled.
  serverExternalPackages: ["exceljs", "pdfkit", "fontkit", "pptxgenjs"],

  /**
   * The image optimizer, switched off because nothing uses it.
   *
   * No component imports next/image — every picture is a plain <img>
   * (user-supplied URLs, data: URLs, files from /public). /_next/image
   * was nevertheless a live, unauthenticated endpoint (the proxy matcher
   * skips it) that fetches, decodes and re-encodes images with sharp on
   * request: CPU and memory for anybody who asks, a disk cache they can
   * fill, and the code path behind most of Next's recent image-optimizer
   * advisories. Its defaults were already the safe ones — no
   * remotePatterns (local images only) and SVG refused — but an endpoint
   * nobody calls is better closed than configured.
   *
   * With `unoptimized`, Next answers 404 there (next-server checks it
   * before parsing anything), and a future <Image> still renders: it is
   * served as the original file, just not resized. If resizing is ever
   * wanted, turn this off and list exact remotePatterns; never set
   * dangerouslyAllowSVG.
   */
  images: { unoptimized: true },
  // The full type check is the heaviest part of a build, and on the
  // 2 GB VPS it is what got killed. Every commit is type-checked before
  // it is pushed (tsc --noEmit), so the server can skip repeating it:
  // NEXT_SKIP_TYPECHECK=1 there. Unset, the build checks types as usual.
  typescript: {
    ignoreBuildErrors: process.env.NEXT_SKIP_TYPECHECK === "1",
  },
  experimental: {
    optimizePackageImports: ["lucide-react", "date-fns", "sonner"],
    // How many build workers to run at once, when the server asks for
    // fewer. The VPS has 2 GB of RAM, and Next's default of one worker
    // per core ran it out of memory mid-build ("Killed"). Set
    // NEXT_BUILD_CPUS=1 for the build there; unset, nothing changes.
    ...(buildCpus() ? { cpus: buildCpus() } : {}),
    // Every /api request passes through src/proxy.ts, and Next buffers a
    // proxied body only up to 10 MB by default — past that the route
    // gets a cut-off body. The upload routes accept 16 MB, so a 12 MB
    // video failed with a parse error instead of uploading. Matched to
    // the largest upload limit, plus room for the multipart wrapper.
    proxyClientMaxBodySize: "17mb",
  },
  /**
   * Cache-Control policy.
   *
   * Why this exists:
   *   Hostinger's CDN was applying `s-maxage=31536000` (1 year) to
   *   prerendered HTML pages by default. When a new deploy shipped
   *   fresh Turbopack chunk hashes, the edge kept serving year-old
   *   HTML referencing chunk filenames that no longer existed on
   *   disk — result: HTML 200, every /_next/static/*.js and .css
   *   came back 404, the page rendered unstyled. Private/incognito
   *   did nothing because the cache is server-side.
   *
   * Strategy:
   *   - /_next/static/* — leave to Next. Turbopack dev chunks can go
   *     stale if we force immutable caching here; Next already emits
   *     the correct production headers for hashed assets.
   *   - /api/*          — no-store. API responses are per-user and
   *     must never be shared across requests at the edge.
   *   - Everything else — private, no-cache (see the value below; this
   *     replaced public + s-maxage, which let an edge keep a signed-in
   *     page). Formerly: public, brief s-maxage + generous
   *     stale-while-revalidate. The edge serves instantly from cache
   *     for the first 5 min, then returns cached content while
   *     refreshing in the background for up to 24 h. A deploy's
   *     chunk-hash drift self-heals within ~5 min with no user-
   *     visible latency.
   *
   *   Note: dynamic dashboard routes (/inbox, /contacts, /pipelines,
   *   /broadcasts, etc.) are server-rendered per request — Next.js
   *   and Supabase auth already prevent them from being served
   *   from a shared cache. The s-maxage here is a ceiling; Next.js
   *   and auth middleware still set `private` / `no-store` for
   *   per-user responses.
   *
   * Security headers are appended via a separate catch-all rule
   * below — Next.js merges headers from every matching rule, so
   * they apply to every response regardless of which cache rule
   * matched.
   */
  // Nothing is gained by telling every caller which framework and
  // therefore which advisories to go and read. Next.js sends this
  // header by default; there is no reason to.
  poweredByHeader: false,

  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/:path((?!_next/static|_next/image|api).*)",
        headers: [
          {
            key: "Cache-Control",
            value:
              // private: no shared cache (a CDN, nginx) may keep a page at all —
              // the live audit (Oct 2026) found a signed-in /dashboard going
              // out as public, s-maxage=300, so one user's page could have been
              // served to another for five minutes. no-cache: the browser asks
              // again every time, so a deploy's new chunk names are always seen.
              "private, no-cache, max-age=0",
          },
        ],
      },
      {
        // Security headers on every response, including /_next/static
        // assets (nosniff matters there) and /api/* (HSTS + referrer-
        // policy don't hurt) — except the website chat frame, below.
        source: "/",
        headers: [...SECURITY_HEADERS],
      },
      {
        source: "/:path((?!api/webchat/frame/).+)",
        headers: [...SECURITY_HEADERS],
      },
      {
        // The website chat window is the one page meant to be framed — on
        // the business's own site. Its route sends its own CSP, with
        // frame-ancestors listing that widget's allowed domains.
        //
        // It is left out of the entry above, not overridden after it:
        // headers set here replace the same header from a route handler,
        // so an app-wide CSP on this path silently discarded the route's
        // per-widget frame-ancestors (found in testing — the frame was
        // framable from anywhere). Everything else still applies.
        source: "/api/webchat/frame/:key",
        headers: SECURITY_HEADERS.filter(
          (h) => h.key !== "X-Frame-Options" && h.key !== "Content-Security-Policy",
        ),
      },
      // ── Cross-origin isolation ─────────────────────────────────────
      //
      // COOP on pages: a window this app opens, or one that opens this
      // app, gets no handle on it unless the app opened it itself. Not
      // `same-origin`: Meta's Embedded Signup (FB.login) and Razorpay's
      // checkout open popups and talk back to this page, and
      // `same-origin-allow-popups` is exactly "keep the popups I open".
      //
      // Not on /google-done: that is the popup, landing back here after
      // Google, and it must still reach window.opener to report the
      // result (src/app/google-done/page.tsx). Its own COOP would put it
      // in a new browsing-context group and the opener would be null.
      { source: "/", headers: [COOP] },
      { source: "/:path((?!api/|_next/|google-done).+)", headers: [COOP] },
      // CORP on API answers: another site cannot pull one into a page as
      // an <img>/<script> (and so into a Spectre-readable process). Not
      // on the two API families built to be called from customers'
      // websites — the website chat and the Pixel pairing endpoint — nor
      // on /public assets, which include the chat widget's script.
      { source: "/api/:path((?!webchat/|meta-ads/track).+)", headers: [CORP] },
    ];
  },
};

/**
 * The deployment id (src/lib/deploy/deployment-id.ts): with it, a tab opened
 * before an update reloads on its next navigation instead of asking for
 * files that are gone. Made by `next build` (the config is loaded before
 * Next sets NEXT_PHASE, so the command line says which phase this is) and
 * read back by everything else in production, including the build's own
 * workers, so all of them agree. None in development or tests.
 */
const PHASE = process.argv.includes("build")
  ? "phase-production-build"
  : process.env.NODE_ENV === "production"
    ? "phase-production-server"
    : "phase-other";
const deploymentId = deploymentIdFor(PHASE, APP_ROOT);
if (deploymentId) nextConfig.deploymentId = deploymentId;

export default nextConfig;
