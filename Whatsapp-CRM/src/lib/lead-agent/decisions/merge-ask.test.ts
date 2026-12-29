import { beforeEach, describe, expect, it, vi } from 'vitest'

// 1b extra (3): one person on two chats (e.g. WhatsApp and Instagram) — the owner is asked "same person? merge?".
const h = vi.hoisted(() => ({
  matches: new Map<string, Array<{ id: string; name: string | null; phone: string | null; reasons: string[]; keep: string }>>(),
  merges: [] as Array<Record<string, unknown>>,
  mergeError: null as null | { message: string; status: number },
  failFor: null as null | string,
}))
vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({ deliverAsks: () => Promise.resolve(1), markDecided: () => Promise.resolve(), loadDelivery: () => Promise.resolve(null) }))
vi.mock('@/lib/contacts/same-person', () => ({
  findSamePerson: (_db: unknown, _acc: string, id: string) => (id === h.failFor ? Promise.reject(new Error('boom')) : Promise.resolve(h.matches.get(id) ?? [])),
}))
vi.mock('@/lib/contacts/merge', () => {
  class MergeError extends Error {
    constructor(message: string, readonly status: number) { super(message) }
  }
  return {
    MergeError,
    mergeContacts: (a: Record<string, unknown>) => {
      if (h.mergeError) return Promise.reject(new MergeError(h.mergeError.message, h.mergeError.status))
      h.merges.push(a)
      return Promise.resolve({ survivor: { id: a.survivorId }, moved: {} })
    },
  }
})

import { db, resetDb } from './testkit'
import { forgetLooked, scanSamePeople, MAX_MERGE_ASKS_PER_DAY } from './merge-ask'
import { core } from './core'
import { DECISION_DEFAULTS } from './settings'
import { staleReason } from './sweep'
import { optionCode } from './tokens'

const settings = { ...DECISION_DEFAULTS, enabled: true }
const now = new Date('2026-12-29T06:00:00Z')
const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }

function contact(id: string, over: Record<string, unknown> = {}) {
  db.contact.rows.push({
    id, account_id: 'acc', name: `Name ${id}`, phone: null, alternate_phone: null, merged_into_contact_id: null, archived_at: null,
    created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-12-29T05:00:00Z'), instagram_id: null, facebook_id: null, telegram_id: null,
    ...over,
  })
}

beforeEach(() => {
  resetDb()
  forgetLooked()
  h.matches.clear()
  h.merges = []
  h.mergeError = null
  h.failFor = null
  db.profile.rows.push({ user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul R' })
})

describe('asking whether two contacts are one person', () => {
  it('asks once, with Merge / Not the same person / Later, in the quiet batch, numbers masked', async () => {
    contact('ig1', { name: 'Anu 9876543210', alternate_phone: '+91 98765 43210' })
    contact('wa1', { name: 'Anu Mathew', phone: '+919876543210' })
    h.matches.set('ig1', [{ id: 'wa1', name: 'Anu Mathew', phone: '+919876543210', reasons: ['Same phone number'], keep: 'wa1' }])
    expect(await scanSamePeople({ accountId: 'acc', settings, now })).toBe(1)
    const [row] = db.leadAgentDecision.rows
    expect(row).toMatchObject({ kind: 'merge_contact', urgent: false, contact_id: 'ig1', lead_id: null })
    expect(row.recommendation).toMatchObject({ keep_id: 'wa1', merge_id: 'ig1' })
    const q = row.question as { headline: string; fields: Array<{ label: string; value: string }>; options: Array<{ key: string; label: string }> }
    expect(q.options.map((o) => o.key)).toEqual(['merge_contacts', 'not_same', 'snooze_30', 'snooze_60'])
    for (const o of q.options) expect(o.label.length).toBeLessThanOrEqual(20)
    expect(JSON.stringify(q)).not.toContain('9876543210')
  })

  it('the same two contacts are asked about only once, from either side', async () => {
    contact('ig1', { alternate_phone: '+919876543210' })
    contact('wa1', { phone: '+919876543210', created_at: new Date('2026-12-29T04:00:00Z') })
    h.matches.set('ig1', [{ id: 'wa1', name: 'A', phone: '+919876543210', reasons: ['Same phone number'], keep: 'wa1' }])
    h.matches.set('wa1', [{ id: 'ig1', name: 'A', phone: null, reasons: ['Same phone number'], keep: 'wa1' }])
    await scanSamePeople({ accountId: 'acc', settings, now })
    await scanSamePeople({ accountId: 'acc', settings, now: new Date(now.getTime() + 86_400_000 * 2) })
    expect(db.leadAgentDecision.rows).toHaveLength(1)
  })

  it('no answer: asked again after a week, at most three times; an answer is for good', async () => {
    contact('ig1', { alternate_phone: '+919876543210' })
    h.matches.set('ig1', [{ id: 'wa1', name: 'A', phone: null, reasons: ['Same phone number'], keep: 'wa1' }])
    const week = 7 * 86_400_000 + 60_000
    for (let i = 0; i < 5; i++) {
      // The contact itself stays quiet: it is found again through the unanswered question.
      const t = new Date(now.getTime() + i * week)
      await scanSamePeople({ accountId: 'acc', settings, now: t })
      for (const r of db.leadAgentDecision.rows) r.status = 'defaulted'
      for (const r of db.leadAgentDecision.rows) r.created_at = new Date(t.getTime() - 1000)
    }
    expect(db.leadAgentDecision.rows).toHaveLength(3)
    resetDb(); forgetLooked()
    contact('ig1', { alternate_phone: '+919876543210' })
    await scanSamePeople({ accountId: 'acc', settings, now })
    db.leadAgentDecision.rows[0].status = 'answered'
    await scanSamePeople({ accountId: 'acc', settings, now: new Date(now.getTime() + 3 * week) })
    expect(db.leadAgentDecision.rows).toHaveLength(1)
  })

  it('one contact that fails does not stop the others', async () => {
    contact('bad', { updated_at: new Date('2026-12-29T05:30:00Z') })
    contact('ig1', { alternate_phone: '+919876543210' })
    h.matches.set('ig1', [{ id: 'wa1', name: 'A', phone: null, reasons: ['Same phone number'], keep: 'wa1' }])
    h.failFor = 'bad'
    expect(await scanSamePeople({ accountId: 'acc', settings, now })).toBe(1)
  })

  it('the question names first names only and links the chat', async () => {
    contact('ig1', { name: 'Anu Mathew Kuruvilla', alternate_phone: '+919876543210' })
    db.conversation.rows.push({ id: 'cv-ig1', account_id: 'acc', contact_id: 'ig1', channel: 'instagram', updated_at: now })
    h.matches.set('ig1', [{ id: 'wa1', name: 'Anu Mathew', phone: null, reasons: ['Same phone number'], keep: 'wa1' }])
    await scanSamePeople({ accountId: 'acc', settings, now })
    const [row] = db.leadAgentDecision.rows
    expect(row.conversation_id).toBe('cv-ig1')
    expect(JSON.stringify(row.question)).not.toContain('Kuruvilla')
    expect((row.question as { headline: string }).headline).toBe('Same person? Anu (Instagram) and Anu (no chat yet)')
  })

  it(`at most ${5} questions in a day`, async () => {
    for (let i = 0; i < 8; i++) {
      contact(`ig${i}`, { alternate_phone: `+9198765432${i}0` })
      contact(`wa${i}`, { phone: `+9198765432${i}0` })
      h.matches.set(`ig${i}`, [{ id: `wa${i}`, name: 'A', phone: null, reasons: ['Same phone number'], keep: `wa${i}` }])
    }
    await scanSamePeople({ accountId: 'acc', settings, now })
    expect(MAX_MERGE_ASKS_PER_DAY).toBe(5)
    expect(db.leadAgentDecision.rows.filter((r) => r.kind === 'merge_contact')).toHaveLength(5)
  })

  it('a contact already merged or archived is not looked at', async () => {
    contact('ig1', { alternate_phone: '+919876543210', merged_into_contact_id: 'x' })
    contact('ig2', { alternate_phone: '+919876543211', archived_at: new Date() })
    h.matches.set('ig1', [{ id: 'wa1', name: 'A', phone: null, reasons: [], keep: 'wa1' }])
    h.matches.set('ig2', [{ id: 'wa1', name: 'A', phone: null, reasons: [], keep: 'wa1' }])
    expect(await scanSamePeople({ accountId: 'acc', settings, now })).toBe(0)
  })
})

describe('answering it', () => {
  async function raised(): Promise<string> {
    contact('ig1', { alternate_phone: '+919876543210' })
    contact('wa1', { phone: '+919876543210' })
    h.matches.set('ig1', [{ id: 'wa1', name: 'Anu', phone: '+919876543210', reasons: ['Same phone number'], keep: 'wa1' }])
    await scanSamePeople({ accountId: 'acc', settings, now })
    return db.leadAgentDecision.rows[0].id as string
  }

  it('Merge keeps the suggested contact and folds the other into it', async () => {
    const id = await raised()
    const r = await core.answer({ accountId: 'acc', decisionId: id, option: 'merge_contacts', actor: owner })
    expect(r.ok).toBe(true)
    expect(h.merges).toEqual([expect.objectContaining({ accountId: 'acc', userId: 'owner1', survivorId: 'wa1', mergedId: 'ig1' })])
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered', decided_by: 'owner1' })
  })

  it('a merge that fails puts the question back and says why', async () => {
    const id = await raised()
    h.mergeError = { message: 'That contact was already merged into another one.', status: 400 }
    const r = await core.answer({ accountId: 'acc', decisionId: id, option: 'merge_contacts', actor: owner })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('already merged')
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })

  it('Merge is refused, without claiming, when one contact was archived meanwhile', async () => {
    const id = await raised()
    db.contact.rows.find((c) => c.id === 'wa1')!.archived_at = new Date()
    const r = await core.answer({ accountId: 'acc', decisionId: id, option: 'merge_contacts', actor: owner })
    expect(r.ok).toBe(false)
    expect(h.merges).toHaveLength(0)
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })

  it('Not the same person closes it and merges nothing', async () => {
    const id = await raised()
    const r = await core.answer({ accountId: 'acc', decisionId: id, option: 'not_same', actor: owner })
    expect(r.ok).toBe(true)
    expect(h.merges).toHaveLength(0)
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered' })
  })

  it('the merge buttons are refused on any other kind of question', async () => {
    db.leadAgentDecision.rows.push({
      id: '00000000-0000-4000-8000-00000000aaaa', account_id: 'acc', kind: 'make_lead', status: 'pending', level: 'owner', urgent: false,
      lead_id: null, conversation_id: 'cv1', contact_id: 'ig1', recommendation: { keep_id: 'wa1', merge_id: 'ig1' }, answer: null,
      question: { headline: 'h', fields: [], options: [{ key: 'merge_contacts', label: 'Merge them' }] },
      dedupe_key: 'x', created_at: now, updated_at: now,
    })
    const r = await core.answer({ accountId: 'acc', decisionId: '00000000-0000-4000-8000-00000000aaaa', option: 'merge_contacts', actor: owner })
    expect(r.ok).toBe(false)
    expect(h.merges).toHaveLength(0)
  })

  it('closes itself when one of the two was merged or archived meanwhile', async () => {
    await raised()
    db.contact.rows.find((c) => c.id === 'wa1')!.merged_into_contact_id = 'other'
    const reasons = await staleReason('acc', db.leadAgentDecision.rows as never)
    expect([...reasons.values()][0]).toMatch(/merged|removed/i)
  })

  it('new buttons get new codes; the old ones keep theirs', () => {
    expect(optionCode('send_reply_save', [])).toBe(111)
    expect(optionCode('merge_contacts', [])).toBe(112)
    expect(optionCode('not_same', [])).toBe(113)
  })
})
