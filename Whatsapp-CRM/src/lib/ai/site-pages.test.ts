import { describe, it, expect } from 'vitest'
import { findSitePages, pageKey, robotsSitemaps, sitemapLocs, SitePagesError, MAX_SITE_PAGES } from './site-pages'

describe('sitemapLocs', () => {
  it('reads page addresses and decodes &amp;', () => {
    const xml = `<?xml version="1.0"?><urlset><url><loc> https://a.com/ </loc></url><url><loc>https://a.com/p?x=1&amp;y=2</loc></url></urlset>`
    expect(sitemapLocs(xml)).toEqual({ pages: ['https://a.com/', 'https://a.com/p?x=1&y=2'], sitemaps: [] })
  })

  it('a sitemap index lists more sitemaps, not pages', () => {
    const xml = `<sitemapindex><sitemap><loc>https://a.com/s1.xml</loc></sitemap></sitemapindex>`
    expect(sitemapLocs(xml)).toEqual({ pages: [], sitemaps: ['https://a.com/s1.xml'] })
  })

  it('a hostile sitemap (unclosed tags, huge locs) is read in linear time', () => {
    const t0 = Date.now()
    sitemapLocs('<urlset>' + '<loc>'.repeat(1_000_000))
    sitemapLocs('<urlset><loc>https://a.com/' + '/'.repeat(2_000_000) + '</loc></urlset>')
    sitemapLocs('<urlset><loc>' + '<![CDATA['.repeat(300_000) + '</loc></urlset>')
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('upper-case tags and over-long addresses', () => {
    expect(sitemapLocs('<URLSET><URL><LOC>https://a.com/x</LOC></URL></URLSET>').pages).toEqual(['https://a.com/x'])
    expect(sitemapLocs(`<urlset><loc>https://a.com/${'x'.repeat(3000)}</loc><loc>https://a.com/ok</loc></urlset>`).pages).toEqual(['https://a.com/ok'])
  })

  it('CDATA addresses are read too', () => {
    expect(sitemapLocs('<urlset><url><loc><![CDATA[https://a.com/c]]></loc></url></urlset>').pages).toEqual(['https://a.com/c'])
  })
})

describe('robotsSitemaps', () => {
  it('reads Sitemap: lines in any case', () => {
    expect(robotsSitemaps('User-agent: *\nDisallow: /x\nSITEMAP: https://a.com/sm.xml\nsitemap:https://a.com/b.xml')).toEqual([
      'https://a.com/sm.xml',
      'https://a.com/b.xml',
    ])
  })
})

function site(files: Record<string, string>) {
  const asked: string[] = []
  return {
    asked,
    fetchText: async (url: string) => {
      asked.push(url)
      if (!(url in files)) throw new Error('HTTP 404')
      return files[url]
    },
  }
}

const urlset = (...locs: string[]) => `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`

describe('findSitePages', () => {
  it('uses the sitemap named in robots.txt', async () => {
    const s = site({
      'https://shop.com/robots.txt': 'Sitemap: https://shop.com/map.xml',
      'https://shop.com/map.xml': urlset('https://shop.com/', 'https://shop.com/about'),
    })
    const r = await findSitePages('https://shop.com/some/page', s)
    expect(r.pages).toEqual(['https://shop.com/', 'https://shop.com/about'])
    expect(r.capped).toBe(false)
  })

  it('falls back to /sitemap.xml when robots.txt has none', async () => {
    const s = site({ 'https://shop.com/sitemap.xml': urlset('https://shop.com/a') })
    expect((await findSitePages('https://shop.com', s)).pages).toEqual(['https://shop.com/a'])
  })

  it('keeps only pages on the same site (www. is the same), drops other hosts, files and duplicates', async () => {
    const s = site({
      'https://shop.com/sitemap.xml': urlset(
        'https://www.shop.com/a',
        'https://shop.com/a#top',
        'https://evil.com/x',
        'https://shop.com.evil.com/y',
        'ftp://shop.com/z',
        'https://user:pw@shop.com/secret',
        'https://shop.com/logo.png',
        'https://shop.com/fees.pdf',
        'http://169.254.169.254/latest',
      ),
    })
    expect((await findSitePages('https://shop.com', s)).pages).toEqual(['https://www.shop.com/a', 'https://shop.com/fees.pdf'])
  })

  it('never follows a robots.txt or index sitemap on another host', async () => {
    const s = site({
      'https://shop.com/robots.txt': 'Sitemap: http://127.0.0.1/map.xml',
      'https://shop.com/sitemap.xml': `<sitemapindex><sitemap><loc>https://other.com/s.xml</loc></sitemap><sitemap><loc>https://shop.com/s2.xml</loc></sitemap></sitemapindex>`,
      'https://shop.com/s2.xml': urlset('https://shop.com/b'),
    })
    const r = await findSitePages('https://shop.com', s)
    expect(r.pages).toEqual(['https://shop.com/b'])
    expect(s.asked.some((u) => u.includes('127.0.0.1') || u.includes('other.com'))).toBe(false)
  })

  it('caps the pages and the sitemap files read', async () => {
    const many = Array.from({ length: 300 }, (_, i) => `https://shop.com/p${i}`)
    const index = `<sitemapindex>${Array.from({ length: 40 }, (_, i) => `<sitemap><loc>https://shop.com/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
    const files: Record<string, string> = { 'https://shop.com/sitemap.xml': index }
    for (let i = 0; i < 40; i++) files[`https://shop.com/s${i}.xml`] = urlset(...many)
    const s = site(files)
    const r = await findSitePages('https://shop.com', s)
    expect(r.pages).toHaveLength(MAX_SITE_PAGES)
    expect(r.capped).toBe(true)
    expect(s.asked.length).toBeLessThanOrEqual(8)
  })

  it('tries the www. form when the bare address has no sitemap (and the other way round)', async () => {
    const s = site({ 'https://www.shop.com/sitemap.xml': urlset('https://www.shop.com/a') })
    expect((await findSitePages('https://shop.com', s)).pages).toEqual(['https://www.shop.com/a'])
    const t = site({ 'https://shop.com/sitemap.xml': urlset('https://shop.com/b') })
    expect((await findSitePages('https://www.shop.com', t)).pages).toEqual(['https://shop.com/b'])
  })

  it('still tries the www. form when the bare robots.txt names many sitemaps that all fail', async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `Sitemap: https://shop.com/broken${i}.xml`).join('\n')
    const s = site({
      'https://shop.com/robots.txt': lines,
      'https://www.shop.com/sitemap.xml': urlset('https://www.shop.com/a'),
    })
    const r = await findSitePages('https://shop.com', s)
    expect(r.pages).toEqual(['https://www.shop.com/a'])
    expect(r.capped).toBe(false)
  })

  it('says "capped" when sitemap files were left unread', async () => {
    const index = `<sitemapindex>${Array.from({ length: 10 }, (_, i) => `<sitemap><loc>https://shop.com/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
    const files: Record<string, string> = { 'https://shop.com/sitemap.xml': index }
    for (let i = 0; i < 10; i++) files[`https://shop.com/s${i}.xml`] = urlset(`https://shop.com/a${i}`, `https://shop.com/b${i}`)
    const r = await findSitePages('https://shop.com', site(files))
    expect(r.pages.length).toBeLessThan(MAX_SITE_PAGES)
    expect(r.capped).toBe(true)
  })

  it('tries /sitemap.xml when the sitemaps named in robots.txt fail', async () => {
    const s = site({
      'https://shop.com/robots.txt': 'Sitemap: https://shop.com/gone.xml',
      'https://shop.com/sitemap.xml': urlset('https://shop.com/c'),
    })
    expect((await findSitePages('https://shop.com', s)).pages).toEqual(['https://shop.com/c'])
  })

  it('stops reading sitemaps once it knows the list is capped', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `https://shop.com/p${i}`)
    const index = `<sitemapindex>${Array.from({ length: 5 }, (_, i) => `<sitemap><loc>https://shop.com/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
    const files: Record<string, string> = { 'https://shop.com/sitemap.xml': index }
    for (let i = 0; i < 5; i++) files[`https://shop.com/s${i}.xml`] = urlset(...many.map((u) => `${u}-${i}`))
    const s = site(files)
    const r = await findSitePages('https://shop.com', s)
    expect(r.capped).toBe(true)
    expect(s.asked.filter((u) => /\/s\d\.xml$/.test(u))).toHaveLength(1)
  })

  it('pageKey treats www, http/https and a trailing slash as the same page', () => {
    expect(pageKey('https://www.shop.com/about/')).toBe(pageKey('http://shop.com/about'))
    expect(pageKey('https://shop.com')).toBe(pageKey('https://shop.com/'))
    expect(pageKey('https://shop.com/a?x=1')).not.toBe(pageKey('https://shop.com/a'))
    expect(pageKey('not a url')).toBe('not a url')
    const t0 = Date.now()
    pageKey('https://a.com/x' + '/'.repeat(500_000) + 'y')
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('a site error is a SitePagesError so its words can be shown', async () => {
    await expect(findSitePages('https://shop.com', site({}))).rejects.toBeInstanceOf(SitePagesError)
  })

  it('stops starting new fetches after 30 seconds in total', async () => {
    let clock = 0
    const index = `<sitemapindex>${Array.from({ length: 5 }, (_, i) => `<sitemap><loc>https://shop.com/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
    const files: Record<string, string> = { 'https://shop.com/sitemap.xml': index }
    for (let i = 0; i < 5; i++) files[`https://shop.com/s${i}.xml`] = urlset(`https://shop.com/p${i}`)
    const asked: string[] = []
    const r = await findSitePages('https://shop.com', {
      now: () => clock,
      fetchText: async (url) => {
        asked.push(url)
        clock += 12_000 // each fetch takes 12 s
        if (!(url in files)) throw new Error('HTTP 404')
        return files[url]
      },
    })
    expect(asked.length).toBeLessThanOrEqual(3)
    expect(r.capped).toBe(true)
  })

  it('a fetch near the 30-second mark gets only the time left, so the whole lookup stays near 30 s', async () => {
    let clock = 0
    const timeouts: number[] = []
    await findSitePages('https://shop.com', {
      now: () => clock,
      fetchText: async (url, timeoutMs) => {
        timeouts.push(timeoutMs ?? -1)
        clock += 12_000
        if (url.endsWith('/robots.txt')) throw new Error('HTTP 404')
        return `<sitemapindex>${Array.from({ length: 5 }, (_, i) => `<sitemap><loc>https://shop.com/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
      },
    }).catch(() => null) // indexes only, so "lists no pages" — the timeouts are what matter here
    // robots at 0 s (15 s), sitemap at 12 s (15 s), child at 24 s: only 6 s left.
    expect(timeouts).toEqual([15_000, 15_000, 6_000])
  })

  it('says plainly when there is no sitemap', async () => {
    await expect(findSitePages('https://shop.com', site({}))).rejects.toThrow(/no sitemap/i)
  })

  it('refuses a private or non-web start address before fetching anything', async () => {
    for (const bad of ['http://localhost/', 'http://10.0.0.5/', 'file:///etc/passwd', 'not a url']) {
      const s = site({})
      await expect(findSitePages(bad, s)).rejects.toThrow()
      expect(s.asked).toHaveLength(0)
    }
  })
})
