import { beforeEach, describe, expect, it, vi } from 'vitest'

// The rule's "offer WhatsApp" action: saved only as true; observe mode
// records only; one private reply per comment (joins an existing dm);
// its own private reply otherwise; no WhatsApp number = a failed run.

const h = vi.hoisted(() => ({
  rules: [] as Array<Record<string, unknown>>,
  runs: new Set<string>(),
  failed: [] as unknown[][],
  sent: [] as string[],
  link: 'https://wa.me/1?text=x' as string | null,
  codeCalls: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('FROM comment_rules')) return h.rules
      if (sql.includes('INSERT INTO comment_rule_runs')) {
        const key = `${values[1]}:${values[2]}:${values[3]}`
        if (h.runs.has(key)) return []
        h.runs.add(key)
        return [{ id: `run-${key}` }]
      }
      if (sql.includes('first_from_person')) return [{ channel: 'instagram', kind: 'comment', text: 'Fees?', post_id: '1', is_ad: false, intent: 'price', sentiment: 'neutral', ai_confidence: 0.9, from_id: 'ig-1', first_from_person: true }]
      return []
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { if (strings.join('?').includes('SET ok = false')) h.failed.push(values); return 1 },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/meta/social-comments', () => ({
  PRIVATE_REPLY_MAX: { instagram: 1000, facebook: 2000 },
  automatedPrivateReply: async (a: { text: string }) => { h.sent.push(a.text); return { ok: true } },
}))
vi.mock('@/lib/meta/comment-ai', () => ({ INTENTS: ['question', 'price', 'registration'], SENTIMENTS: ['positive', 'neutral', 'negative'] }))
vi.mock('@/lib/meta/wa-bridge', () => ({
  createBridgeCode: async () => { h.codeCalls++; return h.link ? { code: 'ABC234', link: h.link } : null },
  bridgeMessage: (link: string) => `Continue on WhatsApp: ${link}`,
}))

import { cleanRule, runCommentRules } from './comment-rules'

const rule = (mode: 'observe' | 'act', actions: Record<string, unknown>) => ({ id: 'rule-1', name: 'r', enabled: true, mode, created_by: 'u-admin', conditions: { intents: ['price'] }, actions })

beforeEach(() => { h.rules = []; h.runs = new Set(); h.failed = []; h.sent = []; h.link = 'https://wa.me/1?text=x'; h.codeCalls = 0 })

describe('comment rule: offer WhatsApp', () => {
  it('is saved only as a plain true', () => {
    const r = cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { wa_bridge: true } })
    expect(r.ok && r.actions).toEqual({ wa_bridge: true })
    expect(cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { wa_bridge: 'yes' } }).ok).toBe(false)
  })
  it('alone, it sends its own private reply with the link', async () => {
    h.rules = [rule('act', { wa_bridge: true })]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(1)
    expect(h.sent).toEqual(['Continue on WhatsApp: https://wa.me/1?text=x'])
  })
  it('with a private message, one private reply carries both', async () => {
    h.rules = [rule('act', { dm: 'Details here', wa_bridge: true })]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(2)
    expect(h.sent).toEqual(['Details here\n\nContinue on WhatsApp: https://wa.me/1?text=x'])
  })
  it('observe mode records only: no code, no message', async () => {
    h.rules = [rule('observe', { dm: 'Details here', wa_bridge: true })]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(0)
    expect(h.sent).toHaveLength(0)
    expect(h.codeCalls).toBe(0)
    expect(h.runs.has('rule-1:c-1:wa_bridge')).toBe(true)
  })
  it('once per comment', async () => {
    h.rules = [rule('act', { wa_bridge: true })]
    await runCommentRules('acc-1', 'c-1')
    await runCommentRules('acc-1', 'c-1')
    expect(h.sent).toHaveLength(1)
  })
  it('no WhatsApp number connected: sends nothing and the run is marked failed', async () => {
    h.link = null
    h.rules = [rule('act', { wa_bridge: true })]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(0)
    expect(h.sent).toHaveLength(0)
    expect(h.failed).toHaveLength(1)
  })
  it('a long private message is shortened so the WhatsApp line still fits Meta’s 1000 characters', async () => {
    h.rules = [rule('act', { dm: 'x'.repeat(990), wa_bridge: true })]
    await runCommentRules('acc-1', 'c-1')
    expect(h.sent).toHaveLength(1)
    expect([...h.sent[0]].length).toBeLessThanOrEqual(1000)
    expect(h.sent[0]).toMatch(/Continue on WhatsApp: https:\/\/wa\.me\/1\?text=x$/)
  })
})
