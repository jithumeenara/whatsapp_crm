import { beforeEach, describe, expect, it, vi } from 'vitest'

// A rule's "AI reply" action: drafted by the concierge, and sent only when
// the guard blocked nothing and confidence is at least 0.7 — otherwise the
// run is marked failed and the comment is left for a person. An observing
// rule never drafts or sends. Each kind runs once per comment, even across
// rules. Order: after the fixed private message, before the lead.

const clean = { text: 'Hi! Check your DM for the details.', sources: [], blocked: [] as string[], confidence: 0.9 }
const h = vi.hoisted(() => ({
  rules: [] as Array<Record<string, unknown>>,
  runs: new Map<string, { ok: boolean; observed: boolean; rule: string; action: string }>(),
  drafts: { public: null, private: null } as Record<string, unknown>,
  draftCalls: [] as Array<Record<string, unknown>>,
  posted: [] as string[],
  dms: [] as string[],
  logs: [] as Array<Record<string, unknown>>,
  order: [] as string[],
  spike: null as string | null,
  draftsThisHour: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('FROM comment_rules')) return values.includes('acc-1') ? h.rules : []
      if (sql.includes('INSERT INTO comment_rule_runs')) {
        const key = `${values[1]}:${values[2]}:${values[3]}`
        if (h.runs.has(key)) return []
        h.runs.set(key, { ok: true, observed: Boolean(values[4]), rule: String(values[1]), action: String(values[3]) })
        return [{ id: key }]
      }
      if (sql.includes('FROM comment_rule_runs')) {
        const [, , action, ruleId] = values
        return [...h.runs.values()].some((r) => r.action === action && r.rule !== ruleId && !r.observed && r.ok) ? [{ n: 1 }] : []
      }
      // The hourly AI-draft cap (comment-rules aiDraftsLeftThisHour).
      if (sql.includes('FROM comment_ai_drafts')) return [{ n: h.draftsThisHour }]
      if (sql.includes('first_from_person')) {
        return values.includes('acc-1') ? [{ channel: 'instagram', kind: 'comment', text: 'Fees ethra?', post_id: '1', is_ad: false, intent: 'price', sentiment: 'neutral', ai_confidence: 0.9, from_id: 'ig-1', first_from_person: true }] : []
      }
      h.order.push('lead-read')
      return [{ contact_id: 'contact-1', from_id: 'ig-1' }]
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('SET ok = false')) { const r = h.runs.get(String(values[0])); if (r) r.ok = false }
      return 1
    },
    contact: { findFirst: async () => null },
    profile: { findFirst: async () => ({ user_id: 'u-admin' }) },
    leadActivity: { create: async () => ({}) },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/meta/social-comments', () => ({
  loadComment: async (acc: string) => (acc === 'acc-1' ? { id: 'c-1', channel: 'instagram', kind: 'comment' } : null),
  channelAuth: async () => ({ token: 't' }),
  cleanText: (t: string) => ({ ok: true, text: t }),
  COMMENT_TEXT_MAX: { instagram: 2200, facebook: 8000 },
  replyPublicly: async (_c: unknown, _a: unknown, text: string) => { h.posted.push(text); h.order.push('ai_public'); return { ok: true, replyId: 'r-1' } },
  automatedPrivateReply: async (a: { text: string }) => { h.dms.push(a.text); h.order.push(a.text === 'Fixed DM' ? 'dm' : 'ai_private'); return { ok: true, contactId: 'contact-1' } },
}))
vi.mock('@/lib/meta/comment-ai', () => ({ INTENTS: ['question', 'price'], SENTIMENTS: ['positive', 'neutral', 'negative'] }))
// The viral-spike switch (private-reply-queue.ts): off unless a test turns it on.
vi.mock('@/lib/meta/private-reply-queue', () => ({ spikePublicReply: async () => h.spike }))
vi.mock('@/lib/leads/create-from-automation', () => ({ createLeadFromAutomation: async () => { h.order.push('lead'); return { created: true, detail: 'ok', leadId: 'l-1' } } }))
vi.mock('@/lib/meta/comment-concierge', () => ({
  draftCommentReplies: async (accountId: string, commentId: string, opts: Record<string, unknown>) => { h.draftCalls.push({ accountId, commentId, ...opts }); h.order.push('draft'); return h.drafts },
  isSendable: (d: { text: string; blocked: string[]; confidence: number } | null) => Boolean(d && d.text.trim() && d.blocked.length === 0 && d.confidence >= 0.7),
  logCommentDraft: async (a: Record<string, unknown>) => { h.logs.push(a) },
}))

import { cleanRule, runCommentRules } from './comment-rules'

const aiRule = (mode: 'observe' | 'act', id = 'rule-1', extra: Record<string, unknown> = {}) => ({
  id, name: 'AI answers', enabled: true, mode, created_by: 'u-admin', conditions: { intents: ['price'] }, actions: { ai_reply: { public: true, private: true }, ...extra },
})
const runOf = (rule: string, action: string) => h.runs.get(`${rule}:c-1:${action}`)

beforeEach(() => {
  h.rules = []; h.runs = new Map(); h.draftCalls = []; h.posted = []; h.dms = []; h.logs = []; h.order = []
  h.drafts = { public: { ...clean }, private: { ...clean, text: 'The fee is ₹45,000.' } }
})

describe('rule action: AI reply', () => {
  it('acting, clean and confident: posts the public reply and sends the private one, logged as sent', async () => {
    h.rules = [aiRule('act')]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(2)
    expect(h.posted).toEqual(['Hi! Check your DM for the details.'])
    expect(h.dms).toEqual(['The fee is ₹45,000.'])
    expect(h.draftCalls).toHaveLength(1)
    expect(h.draftCalls[0]).toMatchObject({ accountId: 'acc-1', commentId: 'c-1', modes: { public: true, private: true } })
    expect(h.logs.map((l) => [l.mode, l.sent, l.reason])).toEqual([['public', true, 'sent'], ['private', true, 'sent']])
  })
  it('a blocked line: nothing sent, the run failed, the comment left for a person', async () => {
    h.drafts.private = { ...clean, text: 'Message us.', blocked: ['Removed a price not found in your knowledge: ₹5,000'] }
    h.rules = [aiRule('act')]
    await runCommentRules('acc-1', 'c-1')
    expect(h.dms).toEqual([])
    expect(runOf('rule-1', 'ai_private')?.ok).toBe(false)
    expect(h.logs.find((l) => l.mode === 'private')).toMatchObject({ sent: false, reason: 'blocked' })
    // The clean public reply still went.
    expect(h.posted).toHaveLength(1)
  })
  it('confidence under 0.7, or a refused draft: nothing sent, run failed', async () => {
    h.drafts.public = { ...clean, confidence: 0.69 }
    h.drafts.private = { text: '', sources: [], blocked: ['Nothing was left'], confidence: 0 }
    h.rules = [aiRule('act')]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(0)
    expect(h.posted).toEqual([])
    expect(h.dms).toEqual([])
    expect(runOf('rule-1', 'ai_public')?.ok).toBe(false)
    expect(h.logs.find((l) => l.mode === 'public')).toMatchObject({ reason: 'low_confidence' })
  })
  it('observing: records the runs, never drafts or sends', async () => {
    h.rules = [aiRule('observe')]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(0)
    expect(h.draftCalls).toHaveLength(0)
    expect(h.posted).toEqual([])
    expect(h.dms).toEqual([])
    expect(runOf('rule-1', 'ai_public')?.observed).toBe(true)
    expect(runOf('rule-1', 'ai_private')?.observed).toBe(true)
  })
  it('once per comment: the same comment again, or a second AI rule, sends nothing more', async () => {
    h.rules = [aiRule('act'), aiRule('act', 'rule-2')]
    await runCommentRules('acc-1', 'c-1')
    await runCommentRules('acc-1', 'c-1')
    expect(h.posted).toHaveLength(1)
    expect(h.dms).toHaveLength(1)
  })
  it('order: after the fixed private message, before the lead', async () => {
    h.rules = [{ ...aiRule('act', 'rule-1', { lead: true }), actions: { ai_reply: { public: true }, dm: 'Fixed DM', lead: true } }]
    await runCommentRules('acc-1', 'c-1')
    expect(h.order.indexOf('dm')).toBeLessThan(h.order.indexOf('ai_public'))
    expect(h.order.indexOf('ai_public')).toBeLessThan(h.order.indexOf('lead-read'))
  })
  it('during a viral spike the public reply is the short "check your DM" text, and the log shows what was posted', async () => {
    h.spike = 'Sent you a DM 📩'
    h.rules = [{ ...aiRule('act', 'rule-1'), actions: { ai_reply: { public: true, private: true } } }]
    await runCommentRules('acc-1', 'c-1')
    h.spike = null
    expect(h.posted).toEqual(['Sent you a DM 📩'])
  })
  it('a spike never turns a rule with no private message into "check your DM"', async () => {
    h.spike = 'Sent you a DM 📩'
    h.rules = [{ ...aiRule('act', 'rule-1'), actions: { ai_reply: { public: true } } }]
    await runCommentRules('acc-1', 'c-1')
    h.spike = null
    expect(h.posted).not.toContain('Sent you a DM 📩')
    expect(h.posted).toHaveLength(1)
  })
  it('over the hourly AI-draft cap: no draft, nothing sent', async () => {
    h.draftsThisHour = 300
    h.rules = [aiRule('act')]
    await runCommentRules('acc-1', 'c-1')
    h.draftsThisHour = 0
    expect(h.draftCalls).toHaveLength(0)
    expect(h.posted).toEqual([])
  })
  it('another workspace: nothing drafted', async () => {
    h.rules = [aiRule('act')]
    await runCommentRules('acc-2', 'c-1')
    expect(h.draftCalls).toHaveLength(0)
  })
})

describe('cleanRule: ai_reply', () => {
  it('keeps only plain trues', () => {
    const r = cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { ai_reply: { public: true, private: 'yes', evil: true } } })
    expect(r.ok && r.actions).toEqual({ ai_reply: { public: true } })
    expect(cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { ai_reply: { public: false } } }).ok).toBe(false)
  })
  it('not both a fixed and an AI reply of the same kind', () => {
    expect(cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { ai_reply: { private: true }, dm: 'Hi' } }).ok).toBe(false)
    expect(cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { ai_reply: { public: true }, reply: ['Hi'] } }).ok).toBe(false)
  })
})
