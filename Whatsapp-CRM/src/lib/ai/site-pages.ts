/**
 * Finds the pages of a website from its sitemap, so a business can add
 * its whole site to the AI's knowledge in one go instead of pasting each
 * link (RAG upgrade plan, item 10).
 *
 * Only finds the addresses. Each page is then added through the normal
 * knowledge route (POST /api/ai-knowledge, kind 'website'), one at a
 * time, which reads it with fetchPageText and re-syncs it on the usual
 * schedule. This module never stores anything.
 *
 * Safety: the start address must be public http(s) (assertSafeAiBaseUrl),
 * every fetch goes through safeFetch (address checked on each redirect,
 * body size capped), and only sitemaps and pages LISTED on the same site
 * are used. A sitemap that lists another host, a private address or a
 * file:// link is skipped, never fetched. (A file may still redirect to
 * another public host; safeFetch re-checks every hop, and the pages
 * returned are always filtered against the start site.) Sitemap files
 * read, pages returned and total time (about 30 s; each fetch gets only
 * the time left) are all capped, and the XML
 * is scanned in linear time.
 */

import { isIP } from 'node:net'
import { safeFetch } from '@/lib/net/safe-fetch'
import { assertSafeAiBaseUrl } from './providers/ssrf-guard'

/** Most pages offered from one site. */
export const MAX_SITE_PAGES = 50
/** Most sitemap files read for one site (an index plus its children). */
const MAX_SITEMAP_FILES = 6
/** Most <loc> entries looked at from one sitemap file. */
const MAX_LOCS_PER_FILE = 5000
const SITEMAP_MAX_BYTES = 5 * 1024 * 1024
const SITEMAP_TIMEOUT_MS = 15_000
/** Whole lookup, all fetches together: under nginx's 60 s. */
const TOTAL_DEADLINE_MS = 30_000
/** Longest address taken from a sitemap (with its CDATA wrapper). */
const MAX_LOC_CHARS = 2048

/** Files that are not pages a customer would ask about. PDFs are kept:
 *  fetchPageText reads them. */
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif|mp4|webm|mov|mp3|wav|ogg|zip|rar|7z|gz|tar|exe|dmg|apk|css|js|json|xml|txt|woff2?|ttf|eot|docx?|xlsx?|pptx?)$/i

function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim()
}

/** The addresses in one sitemap file: pages from a <urlset>, more
 *  sitemaps from a <sitemapindex>. */
export function sitemapLocs(xml: string): { pages: string[]; sitemaps: string[] } {
  // A forward scan with literal tag searches, never a lazy regex over
  // the file: a hostile sitemap of unclosed <loc> tags made the regex
  // re-read to the end once per tag (square of the size: about an hour
  // at 5 MB, blocking the whole server). Linear here, and it stops at
  // the first tag that is never closed.
  const locs: string[] = []
  const open = /<loc>/gi
  const close = /<\/loc>/gi
  while (locs.length < MAX_LOCS_PER_FILE) {
    const o = open.exec(xml)
    if (!o) break
    close.lastIndex = o.index + 5
    const c = close.exec(xml)
    if (!c) break
    open.lastIndex = c.index + 6
    // An address longer than any real one is skipped before any other
    // work, so nothing below ever runs on a huge string.
    if (c.index - (o.index + 5) > MAX_LOC_CHARS) continue
    const loc = decodeXml(xml.slice(o.index + 5, c.index))
    if (loc) locs.push(loc)
  }
  return /<sitemapindex[\s>]/i.test(xml) ? { pages: [], sitemaps: locs } : { pages: locs, sitemaps: [] }
}

/** The "Sitemap:" lines of a robots.txt. */
export function robotsSitemaps(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => /^\s*sitemap\s*:\s*(\S+)/i.exec(l)?.[1] ?? '')
    .filter(Boolean)
    .slice(0, 10)
}

function siteKey(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')
}

/** One key per page: www. or not, http or https, a trailing slash or not
 *  are the same page. Used to drop duplicates and to see which pages an
 *  account has already added. Anything unparseable is its own key. */
export function pageKey(raw: string): string {
  try {
    const u = new URL(raw.trim())
    // Trailing slashes trimmed by a loop: a regex here backtracks on a
    // long run of slashes.
    let path = u.pathname
    let end = path.length
    while (end > 0 && path.charCodeAt(end - 1) === 47) end--
    path = path.slice(0, end)
    return `${siteKey(u.hostname)}${u.port ? ':' + u.port : ''}${path}${u.search}`
  } catch {
    return raw
  }
}

/** A problem with the website itself, in words fit to show the user. */
export class SitePagesError extends Error {}

/** The address as a URL when it is http(s), has no user:password and
 *  is on the same site as `base` (www. or not); otherwise null. */
function onSite(raw: string, base: URL): URL | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  if (siteKey(u.hostname) !== siteKey(base.hostname)) return null
  u.hash = ''
  return u
}

export interface SitePagesResult {
  pages: string[]
  /** True when the site has more pages than were returned (more listed,
   *  or sitemap files left unread). */
  capped: boolean
}

async function defaultFetchText(url: string, timeoutMs = SITEMAP_TIMEOUT_MS): Promise<string> {
  const res = await safeFetch(
    url,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WhatsAppCRM-KnowledgeSync/1.0)', Accept: 'application/xml,text/xml,text/plain;q=0.9,*/*;q=0.5' } },
    { timeoutMs, maxBytes: SITEMAP_MAX_BYTES },
  )
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

export async function findSitePages(
  startUrl: string,
  deps: { fetchText?: (url: string, timeoutMs?: number) => Promise<string>; max?: number; now?: () => number } = {},
): Promise<SitePagesResult> {
  const fetchText = deps.fetchText ?? defaultFetchText
  const now = deps.now ?? Date.now
  // One budget for every fetch together, checked before each one starts.
  const deadline = now() + TOTAL_DEADLINE_MS
  // Each fetch gets at most the time left, so one slow file cannot run past the budget.
  const timeLeft = () => Math.max(1_000, Math.min(SITEMAP_TIMEOUT_MS, deadline - now()))
  const max = Math.min(MAX_SITE_PAGES, Math.max(1, deps.max ?? MAX_SITE_PAGES))
  const raw = startUrl.trim()
  assertSafeAiBaseUrl(raw)
  const base = new URL(raw)
  // The address as typed, then the other form (with or without www.):
  // some sites send every bare-domain address to the www. home page,
  // path dropped, so robots.txt and sitemap.xml never arrive there.
  const host = base.hostname
  const altHost = isIP(host.replace(/^\[|\]$/g, '')) ? null : host.startsWith('www.') ? host.slice(4) : `www.${host}`
  const origins = [base.origin, ...(altHost ? [`${base.protocol}//${altHost}${base.port ? ':' + base.port : ''}`] : [])]

  const seenPages = new Set<string>()
  const pages: string[] = []
  let capped = false
  let readAny = false

  for (const origin of origins) {
    if (readAny || now() >= deadline) break
    // Where to look: the sitemaps robots.txt names, then the usual place.
    const queue: string[] = []
    try {
      for (const s of robotsSitemaps(await fetchText(`${origin}/robots.txt`, timeLeft()))) {
        const u = onSite(s, base)
        if (u) queue.push(u.href)
      }
    } catch {
      // No robots.txt: fine.
    }
    queue.push(`${origin}/sitemap.xml`)

    const seenMaps = new Set<string>()
    let fallbackOnly = queue.length === 1
    while (queue.length > 0) {
      const mapUrl = queue.shift()!
      if (seenMaps.has(mapUrl)) continue
      // /sitemap.xml after robots' own list is only a fallback.
      if (!fallbackOnly && queue.length === 0 && readAny && mapUrl === `${origin}/sitemap.xml`) break
      if (capped || seenMaps.size >= MAX_SITEMAP_FILES || now() >= deadline) {
        // More files left that will not be read: the list is incomplete.
        // Nothing read yet on this origin: not capped, the other form may still work.
        if (readAny) capped = true
        break
      }
      seenMaps.add(mapUrl)
      let xml: string
      try {
        xml = await fetchText(mapUrl, timeLeft())
      } catch {
        continue
      }
      if (!/<(?:urlset|sitemapindex)[\s>]/i.test(xml)) continue
      readAny = true
      fallbackOnly = false
      const found = sitemapLocs(xml)
      // Children go before the /sitemap.xml fallback still queued.
      const children: string[] = []
      for (const s of found.sitemaps) {
        const u = onSite(s, base)
        if (u && !seenMaps.has(u.href)) children.push(u.href)
      }
      queue.unshift(...children)
      for (const p of found.pages) {
        const u = onSite(p, base)
        if (!u || NOT_A_PAGE.test(u.pathname)) continue
        const key = pageKey(u.href)
        if (seenPages.has(key)) continue
        seenPages.add(key)
        if (pages.length >= max) {
          capped = true
          break
        }
        pages.push(u.href)
      }
    }
  }

  if (!readAny) {
    throw new SitePagesError('This website has no sitemap we could read. Add its pages one at a time instead.')
  }
  if (pages.length === 0) {
    throw new SitePagesError('The sitemap lists no pages on this website.')
  }
  return { pages, capped }
}
