import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug: a brand-new account opening the Leads page sends two settings
// reads at once. Both try to create the account's settings row; the
// second loses the race on the unique account_id and Prisma throws
// P2002, which came back as a 500 even though the row now exists.

const h = vi.hoisted(() => ({
  upsertError: null as null | Error,
  upserts: 0,
  clashAfterFirst: false,
  writes: [] as Array<{ sql: string; values: unknown[] }>,
  rows: null as null | Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: '00000000-0000-0000-0000-00000000000a', userId: 'me', role: 'agent' }),
  toErrorResponse: () => new Response(JSON.stringify({ error: 'Something went wrong' }), { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.writes.push({ sql: strings.join('?'), values })
      return 0
    },
    $queryRaw: async () => h.rows ?? [{ auto_lead_creation: true, scoring_mode: 'quality' }],
    leadSettings: {
      upsert: async () => {
        h.upserts++
        if (h.upsertError) throw h.upsertError
        if (h.clashAfterFirst && h.upserts > 1) throw uniqueClash()
        return {}
      },
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET, PATCH } from './route'

const patch = (body: unknown) =>
  PATCH(new NextRequest('http://x/api/leads/settings', { method: 'PATCH', body: JSON.stringify(body) }))

/** The list a PATCH stored for one column, read from the UPDATE it ran. */
function stored(column: string): Array<{ icon: string; label: string }> | undefined {
  const w = h.writes.find((x) => x.sql.includes(`SET    ${column} =`))
  return w ? JSON.parse(w.values[0] as string) : undefined
}

function uniqueClash(): Error {
  return Object.assign(new Error('Unique constraint failed on the fields: (`account_id`)'), { code: 'P2002' })
}

beforeEach(() => {
  h.upsertError = null
  h.upserts = 0
  h.clashAfterFirst = false
  h.writes = []
  h.rows = null
})

describe('GET /api/leads/settings on a new account', () => {
  it('reads the settings when a parallel request created the row first (unique clash)', async () => {
    h.upsertError = uniqueClash()
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.auto_lead_creation).toBe(true)
    expect(body.scoring_mode).toBe('quality')
  })

  it('still reports any other database error', async () => {
    h.upsertError = Object.assign(new Error('connection lost'), { code: 'P1001' })
    const res = await GET()
    expect(res.status).toBe(500)
  })

  it('two reads at once both succeed', async () => {
    h.clashAfterFirst = true
    const [a, b] = await Promise.all([GET(), GET()])
    expect(h.upserts).toBe(2)
    expect([a.status, b.status]).toEqual([200, 200])
  })
})

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

describe('PATCH /api/leads/settings list limits', () => {
  it('stores nothing from an oversized crafted list (300 items of 500-character labels)', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ icon: '', label: `Source ${i} ` + 'x'.repeat(500) }))
    const res = await patch({ lead_sources: many, call_connected_labels: many })
    expect(res.status).toBe(400)
    expect(h.writes.some((w) => w.sql.includes('UPDATE lead_settings'))).toBe(false)
  })

  it('saves a list of exactly 50 labels of exactly 60 characters unchanged', async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ icon: '', label: `${String(i).padStart(2, '0')} ` + 'm'.repeat(57) }))
    const res = await patch({ call_connected_labels: full })
    expect(res.status).toBe(200)
    expect(stored('call_connected_labels')).toEqual(full)
  })

  it('keeps an emoji or a small uploaded image as the icon, and drops links, scripts and long text', async () => {
    const res = await patch({
      score_options: [
        { icon: '🔥', label: 'Hot' },
        { icon: PNG, label: 'Image' },
        { icon: 'https://tracker.example/pixel.png', label: 'Link' },
        { icon: '/uploads/x.png', label: 'Path' },
        { icon: 'javascript:alert(1)', label: 'Script' },
        { icon: 'data:text/html;base64,PHNjcmlwdD4=', label: 'Html' },
        { icon: 'y'.repeat(2000), label: 'Long' },
      ],
    })
    expect(res.status).toBe(200)
    expect(stored('score_options')!.map((x) => x.icon)).toEqual(['🔥', PNG, '', '', '', '', ''])
  })

  it('refuses an icon image that is too big, with a clear message, and saves nothing', async () => {
    const big = 'data:image/png;base64,' + 'A'.repeat(200_000)
    const res = await patch({ auto_lead_creation: true, lead_sources: [{ icon: big, label: 'Big' }] })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/icon image for “Big” is too big/i)
    expect(h.upserts).toBe(0) // refused before the database is touched
    expect(h.writes.some((w) => w.sql.includes('UPDATE lead_settings'))).toBe(false)
  })

  it('districts keep their own limit of 200', async () => {
    const many = Array.from({ length: 250 }, (_, i) => `District ${i}`)
    await patch({ districts: many })
    expect(stored('districts')!.length).toBe(200)
  })
})

describe('PATCH /api/leads/settings never cuts saved labels quietly', () => {
  it('refuses a label over 60 characters, naming it, and saves nothing', async () => {
    const long = 'Visited the campus with parents and asked about hostel fees too'
    expect(Array.from(long).length).toBeGreaterThan(60)
    const res = await patch({ score_options: [{ icon: '', label: long }] })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/Score Levels.*longer than 60/)
    expect(h.upserts).toBe(0)
    expect(h.writes.some((w) => w.sql.includes('UPDATE lead_settings'))).toBe(false)
  })

  it('refuses a list of more than 50 items instead of dropping the rest', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({ icon: '', label: `Source ${i}` }))
    const res = await patch({ lead_sources: many })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/Sources has 51 items; the most is 50/)
    expect(h.upserts).toBe(0)
  })

  it('keeps emoji with a variation selector or joiners', async () => {
    const icons = ['🌡️', '❄️', '👨‍👩‍👧‍👦', '🏴󠁧󠁢󠁳󠁣󠁴󠁿']
    await patch({ score_options: icons.map((icon, i) => ({ icon, label: `L${i}` })) })
    expect(stored('score_options')!.map((x) => x.icon)).toEqual(icons)
  })
})

describe('GET /api/leads/settings cleans icons saved before the limits', () => {
  it('an old link icon is not handed to the screen; emoji and images stay', async () => {
    h.rows = [{
      auto_lead_creation: false, scoring_mode: 'score',
      score_options: [{ icon: 'https://tracker.example/p.png', label: 'Hot' }, { icon: '🌡️', label: 'Warm' }, { icon: PNG, label: 'Cold' }],
      lead_sources: [{ icon: '/x.png', label: 'Web' }],
    }]
    const body = await (await GET()).json()
    expect(body.score_options.map((x: { icon: string }) => x.icon)).toEqual(['', '🌡️', PNG])
    expect(body.lead_sources[0].icon).toBe('')
  })
})
