import { openGateLink } from '@/lib/meta/follow-gate'
import { DEVICE_ID, LINK_TOKEN, newDeviceId } from '@/lib/meta/follow-gate-token'
import { isPreviewBot, safeContentUrl } from '@/lib/meta/follow-gate-logic'
import { attachmentHeaders, contentMatchesType, readAccountFile } from '@/lib/files/account-files'
import { checkRateLimit } from '@/lib/rate-limit'
import { clientIpKey } from '@/lib/net/client-ip'

/**
 * GET /dl/<token> — PUBLIC (no session): the follow gate's one-time content
 * link (src/lib/meta/follow-gate.ts).
 *
 *  - The token is 43 base64url characters; anything else is "not found"
 *    before the database is asked. Only its hash is stored.
 *  - The first browser to open it is remembered (a random cookie, kept as a
 *    hash); a forwarded link opened elsewhere is refused with a friendly
 *    page. After expiry: a friendly page.
 *  - Link-preview robots (Instagram/Messenger fetch links to draw a preview)
 *    get a plain page and never use the link up. HEAD does nothing.
 *  - A file is this workspace's own upload, read by id + workspace, at most
 *    16 MB, its real type checked from the bytes, sent as an attachment
 *    (or inline for pictures / PDF) with nosniff and a sandbox policy.
 *  - Rate limited per address and per link. Nothing about the workspace,
 *    the person or the target address is on any refusal page.
 */

export const dynamic = 'force-dynamic'

const MAX_FILE_BYTES = 16 * 1024 * 1024
const COOKIE = 'dl_device'

function page(status: number, title: string, body: string, extra: Record<string, string> = {}): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f8fafc;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}main{max-width:420px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{font-size:15px;line-height:1.5;margin:0;color:#334155}@media (prefers-color-scheme:dark){body{background:#0f172a;color:#f1f5f9}main{background:#1e293b;border-color:#334155}p{color:#cbd5e1}}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
      ...extra,
    },
  })
}

const NOT_FOUND = () => page(404, 'Link not found', 'This link is not valid. Please ask again in the chat.')

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return null
}

export async function HEAD(): Promise<Response> {
  return new Response(null, { status: 200, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await params
  const ip = checkRateLimit(`dl-ip:${clientIpKey(req.headers)}`, { limit: 30, windowMs: 60_000 })
  if (!ip.success) return page(429, 'Please wait a moment', 'Too many tries. Please wait a minute and open the link again.', { 'Retry-After': '60' })
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return NOT_FOUND()
  const perLink = checkRateLimit(`dl-link:${token.slice(-20)}`, { limit: 20, windowMs: 60_000 })
  if (!perLink.success) return page(429, 'Please wait a moment', 'Too many tries. Please wait a minute and open the link again.', { 'Retry-After': '60' })

  if (isPreviewBot(req.headers.get('user-agent'))) {
    return page(200, 'Your link is ready', 'Open this link from your chat to get it.')
  }

  const fromCookie = readCookie(req.headers.get('cookie'), COOKIE)
  const deviceId = fromCookie && DEVICE_ID.test(fromCookie) ? fromCookie : newDeviceId()
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : ''
  const setCookie: Record<string, string> = fromCookie === deviceId ? {} : { 'Set-Cookie': `${COOKIE}=${deviceId}; Path=/dl/; Max-Age=2592000; HttpOnly; SameSite=Lax${secure}` }

  let result
  try {
    result = await openGateLink(token, deviceId)
  } catch (err) {
    console.error('[dl] open failed:', err instanceof Error ? err.message : err)
    return page(503, 'Please try again', 'We could not open this link just now. Please try again in a minute.')
  }

  if (result.outcome === 'expired') return page(410, 'This link has expired', 'Links stay open for a limited time. Ask again in the chat and we will send you a fresh one.')
  if (result.outcome === 'forwarded') return page(403, 'This link was already opened', 'Each link works for one person on one device. Tap the button in your own chat to get your link.')
  if (result.outcome !== 'open') return NOT_FOUND()

  if (result.target.kind === 'link') {
    const url = safeContentUrl(result.target.url)
    if (!url) return NOT_FOUND()
    return new Response(null, { status: 302, headers: { Location: url, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', ...setCookie } })
  }

  try {
    const file = await readAccountFile(result.target.accountId, result.target.fileId, MAX_FILE_BYTES)
    if (!file || !contentMatchesType(file.mime, file.bytes)) {
      return page(404, 'File not available', 'This file is no longer available. Please ask again in the chat.')
    }
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        ...attachmentHeaders(file.mime, file.name),
        'Content-Length': String(file.bytes.length),
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        ...setCookie,
      },
    })
  } catch (err) {
    console.error('[dl] file read failed:', err instanceof Error ? err.message : err)
    return page(404, 'File not available', 'This file is no longer available. Please ask again in the chat.')
  }
}
