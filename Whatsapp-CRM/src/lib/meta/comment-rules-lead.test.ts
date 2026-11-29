import { beforeEach, describe, expect, it, vi } from 'vitest'

// A rule's "make lead" action: only for someone we know (a contact on the
// comment, or found by their Instagram/Facebook id) — a stranger's comment
// never makes a lead; into the lead pool; never a second open lead; the
// reason on the lead's timeline; only this workspace's comment. Through
// runCommentRules: an observing rule never makes a lead, and the rule's
// private message runs first so the contact it makes can become the lead.

const h = vi.hoisted(() => ({
  contactId: 'contact-1' as string | null,
  fromId: 'ig-77' as string | null,
  knownByFromId: null as string | null,
  leadCalls: [] as Array<Record<string, unknown>>,
  notes: [] as Array<Record<string, unknown>>,
  outcome: { created: true, detail: 'lead created', leadId: 'lead-1' } as { created: boolean; detail: string; leadId?: string },
  commentQueries: [] as unknown[][],
  contactWhere: [] as Array<Record<string, unknown>>,
  linked: [] as unknown[][],
  // runCommentRules
  rules: [] as Array<Record<string, unknown>>,
  runs: new Set<string>(),
  order: [] as string[],
  dmOk: true,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('FROM comment_rules')) return values.includes('acc-1') ? h.rules : []
      if (sql.includes('INSERT INTO comment_rule_runs')) {
        const key = `${values[1]}:${values[2]}:${values[3]}`
        if (h.runs.has(key)) return []
        h.runs.add(key)
        return [{ id: `run-${h.runs.size}` }]
      }
      if (sql.includes('first_from_person')) {
        return values.includes('acc-1') ? [{ channel: 'instagram', kind: 'comment', text: 'Fees ethra?', post_id: '1', is_ad: false, intent: 'price', sentiment: 'neutral', ai_confidence: 0.9, from_id: h.fromId, first_from_person: true }] : []
      }
      h.commentQueries.push(values)
      h.order.push('lead-read')
      return values.includes('acc-1') ? [{ contact_id: h.contactId, from_id: h.fromId }] : []
    },
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.linked.push(values); return 1 },
    contact: { findFirst: async (q: { where: Record<string, unknown> }) => { h.contactWhere.push(q.where); return h.knownByFromId && q.where.account_id === 'acc-1' ? { id: h.knownByFromId } : null } },
    profile: { findFirst: async (q: { where: { user_id?: string; account_id: string } }) => (q.where.account_id === 'acc-1' && (!q.where.user_id || q.where.user_id === 'u-admin') ? { user_id: q.where.user_id ?? 'u-owner' } : null) },
    leadActivity: { create: async (q: { data: Record<string, unknown> }) => { h.notes.push(q.data); return q.data } },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/meta/social-comments', () => ({
  automatedPrivateReply: async () => { h.order.push('dm'); if (h.dmOk) h.contactId = 'contact-from-dm'; return h.dmOk ? { ok: true, contactId: 'contact-from-dm' } : { ok: false, error: 'already today' } },
}))
vi.mock('@/lib/meta/comment-ai', () => ({ INTENTS: ['question', 'price', 'registration'], SENTIMENTS: ['positive', 'neutral', 'negative'] }))
vi.mock('@/lib/leads/create-from-automation', () => ({
  createLeadFromAutomation: async (a: Record<string, unknown>) => { h.leadCalls.push(a); return h.outcome },
}))

import { cleanRule, leadFromComment, leadReason, runCommentRules, type CommentFacts } from './comment-rules'

const facts: CommentFacts = { channel: 'instagram', kind: 'comment', text: 'Fees ethra aanu? Hostel undo?', post_id: '1', is_ad: false, intent: 'price', sentiment: 'neutral', ai_confidence: 0.9, first_from_person: true }
const rule = { name: 'Interested → lead', created_by: 'u-admin' }
const leadRule = (mode: 'observe' | 'act', withDm = true) => ({ id: 'rule-1', name: 'Interested → lead', enabled: true, mode, created_by: 'u-admin', conditions: { intents: ['price'] }, actions: { lead: true, ...(withDm ? { dm: 'Details here' } : {}) } })

beforeEach(() => {
  h.contactId = 'contact-1'; h.fromId = 'ig-77'; h.knownByFromId = null; h.leadCalls = []; h.notes = []
  h.outcome = { created: true, detail: 'lead created', leadId: 'lead-1' }
  h.commentQueries = []; h.contactWhere = []; h.linked = []; h.rules = []; h.runs = new Set(); h.order = []; h.dmOk = true
})

describe('comment rule: make lead', () => {
  it('a known contact becomes a pool lead, one per person, with the reason noted', async () => {
    expect(await leadFromComment('acc-1', 'c-1', rule, facts)).toBe(true)
    expect(h.leadCalls[0]).toMatchObject({ accountId: 'acc-1', userId: 'u-admin', contactId: 'contact-1', config: { source: 'Instagram', assign_method: 'pool', skip_if_open_lead: true } })
    expect(h.notes[0]).toMatchObject({ lead_id: 'lead-1', description: 'Instagram comment: price — “Fees ethra aanu? Hostel undo?”' })
    expect(h.commentQueries[0]).toContain('acc-1')
  })
  it('not linked on the comment but known by their Instagram id: found in this workspace, linked, lead made', async () => {
    h.contactId = null
    h.knownByFromId = 'contact-9'
    expect(await leadFromComment('acc-1', 'c-1', rule, facts)).toBe(true)
    expect(h.contactWhere[0]).toEqual({ account_id: 'acc-1', instagram_id: 'ig-77' })
    expect(h.linked[0]).toContain('contact-9')
    expect(h.leadCalls[0]).toMatchObject({ contactId: 'contact-9' })
  })
  it('a stranger (no contact anywhere) never becomes a lead', async () => {
    h.contactId = null
    expect(await leadFromComment('acc-1', 'c-1', rule, facts)).toBe(false)
    expect(h.leadCalls).toHaveLength(0)
  })
  it('another workspace’s comment: no lead', async () => {
    expect(await leadFromComment('acc-2', 'c-1', rule, facts)).toBe(false)
    expect(h.leadCalls).toHaveLength(0)
  })
  it('already has an open lead: no second lead, no note, still handled', async () => {
    h.outcome = { created: false, detail: 'skipped — already has an open lead' }
    expect(await leadFromComment('acc-1', 'c-1', rule, facts)).toBe(true)
    expect(h.notes).toHaveLength(0)
  })
  it('any other "not created" (contact gone meanwhile) is a failure', async () => {
    h.outcome = { created: false, detail: 'skipped — contact not found' }
    expect(await leadFromComment('acc-1', 'c-1', rule, facts)).toBe(false)
  })
  it('the rule’s author left: the workspace owner files it', async () => {
    await leadFromComment('acc-1', 'c-1', { name: 'x', created_by: 'u-gone' }, facts)
    expect(h.leadCalls[0]).toMatchObject({ userId: 'u-owner' })
  })
  it('the reason names the rule when the AI gave no useful intent; "…" only when something was cut', () => {
    expect(leadReason({ channel: 'facebook', intent: null, text: 'a'.repeat(200) }, 'Course words')).toMatch(/^Facebook comment: rule “Course words” — “a{140}…”$/)
    // 160 characters raw, 99 once the line breaks collapse: nothing cut.
    expect(leadReason({ channel: 'instagram', intent: 'price', text: 'word\n\n\n\n'.repeat(20) }, 'x')).not.toContain('…')
  })
  it('the lead action is saved only as a plain true', () => {
    const r = cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { lead: true } })
    expect(r.ok && r.actions).toEqual({ lead: true })
    expect(cleanRule({ name: 'x', conditions: { intents: ['price'] }, actions: { lead: 'yes' } }).ok).toBe(false)
  })
})

describe('runCommentRules with a lead rule', () => {
  it('observing: records it, never makes a lead or sends anything', async () => {
    h.rules = [leadRule('observe')]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(0)
    expect(h.leadCalls).toHaveLength(0)
    expect(h.order).not.toContain('dm')
    expect(h.runs.size).toBe(2)
  })
  it('acting: the private message runs first, and the contact it makes becomes the lead', async () => {
    h.contactId = null
    h.rules = [leadRule('act')]
    expect(await runCommentRules('acc-1', 'c-1')).toBe(2)
    expect(h.order.indexOf('dm')).toBeLessThan(h.order.indexOf('lead-read'))
    expect(h.leadCalls[0]).toMatchObject({ contactId: 'contact-from-dm' })
  })
  it('acting, private message refused, a stranger: no lead', async () => {
    h.contactId = null
    h.dmOk = false
    h.rules = [leadRule('act')]
    await runCommentRules('acc-1', 'c-1')
    expect(h.leadCalls).toHaveLength(0)
  })
  it('the same comment again: nothing runs twice', async () => {
    h.rules = [leadRule('act', false)]
    await runCommentRules('acc-1', 'c-1')
    await runCommentRules('acc-1', 'c-1')
    expect(h.leadCalls).toHaveLength(1)
  })
})
