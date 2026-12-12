import { beforeEach, describe, expect, it } from 'vitest'
import type { DecisionAsk } from './contract'
import { renderTelegram, renderWhatsApp } from './render'

const none = { leadUrl: null, chatUrl: null }
const ask: DecisionAsk = {
  decisionId: '6f1c2a40-1111-4b5e-9c3d-000000000001', accountId: 'acc', kind: 'unknown_answer', urgent: true, level: 'owner',
  headline: 'Anu asked something', fields: [{ label: 'Customer', value: 'Anu' }],
  options: [{ key: 'send_reply', label: 'Send' }, { key: 'edit_reply', label: 'Edit' }],
  leadId: null, conversationId: null, pendingReply: 'Call our desk on 9847012345, the fee is 45000.',
}
beforeEach(() => { process.env.NEXTAUTH_SECRET = 'render-review-secret' })

// Review fix L5: the person who typed the answer must see exactly what will be sent; everyone else sees it masked.
describe('the Send / Edit preview', () => {
  it('is masked by default', () => {
    expect(renderTelegram([ask], '5123456789', none).html).not.toContain('9847012345')
    expect(JSON.stringify(renderWhatsApp([ask], '919000000001', none))).not.toContain('9847012345')
  })
  it('is shown whole to the person who typed it', () => {
    expect(renderTelegram([ask], '5123456789', none, { showTypedReply: true }).html).toContain('9847012345')
    expect(JSON.stringify(renderWhatsApp([ask], '919000000001', none, { showTypedReply: true }))).toContain('9847012345')
  })
})

describe('L1: a pick of a person is signed with that person', () => {
  it('the Telegram button for an agent verifies only for that agent', async () => {
    const { verifyButton } = await import('./tokens')
    const a: DecisionAsk = { ...ask, pendingReply: undefined, options: [{ key: 'agent:u1', label: 'Anu · 1 lead' }, { key: 'pool', label: 'Leave in pool' }] }
    const r = renderTelegram([a], '5123456789', none)
    const data = r.keyboard.flat().find((b) => b.text.startsWith('Anu'))!.callback_data!
    expect(verifyButton(data, a.decisionId, '5123456789', 'agent:u1')).not.toBeNull()
    expect(verifyButton(data, a.decisionId, '5123456789', 'agent:u2')).toBeNull()
  })
})

describe('a typed reply\'s Send / Edit buttons carry its version', () => {
  it('Send and Edit codes change with the version; other buttons do not', async () => {
    const { parseButton, splitCode, FIXED_BASE, FIXED_OPTION_KEYS } = await import('./tokens')
    const a: DecisionAsk = { ...ask, pendingVersion: 3, options: [{ key: 'send_reply', label: 'Send' }, { key: 'edit_reply', label: 'Edit' }, { key: 'snooze_30', label: 'Snooze 30 min' }] }
    const buttons = renderTelegram([a], '5123456789', none).keyboard.flat().filter((b) => b.callback_data)
    const codes = buttons.map((b) => splitCode(parseButton(b.callback_data)!.code))
    expect(codes[0]).toEqual({ base: FIXED_BASE + FIXED_OPTION_KEYS.indexOf('send_reply'), version: 3 })
    expect(codes[1]).toEqual({ base: FIXED_BASE + FIXED_OPTION_KEYS.indexOf('edit_reply'), version: 3 })
    expect(codes[2].version).toBe(0)
  })
})

describe('low: snooze buttons on a Telegram batch', () => {
  it('each item row ends with a snooze button that is signed for that item', async () => {
    const { verifyButton, parseButton, splitCode, FIXED_BASE, FIXED_OPTION_KEYS } = await import('./tokens')
    const opts = [{ key: 'make_lead' as const, label: 'Make it a lead' }, { key: 'not_lead' as const, label: 'Not a lead' }, { key: 'write_reply' as const, label: 'Write a reply' }, { key: 'snooze_30' as const, label: 'Snooze 30 min' }, { key: 'snooze_60' as const, label: 'Snooze 1 hour' }]
    const asks = [1, 2].map((n): DecisionAsk => ({ ...ask, decisionId: `6f1c2a40-1111-4b5e-9c3d-00000000000${n}`, pendingReply: undefined, options: opts }))
    const r = renderTelegram(asks, '5123456789', none)
    expect(r.keyboard).toHaveLength(2)
    r.keyboard.forEach((row, i) => {
      expect(row.length).toBeLessThanOrEqual(3)
      const snooze = row[row.length - 1]
      expect(splitCode(parseButton(snooze.callback_data)!.code).base).toBe(FIXED_BASE + FIXED_OPTION_KEYS.indexOf('snooze_30'))
      expect(verifyButton(snooze.callback_data, asks[i].decisionId, '5123456789')).not.toBeNull()
    })
  })
})

describe('low: who is offered on WhatsApp and on Telegram', () => {
  const agents = [
    { key: 'agent:u1' as const, label: 'Anu · 1 lead', online: true }, { key: 'agent:u2' as const, label: 'Biju · 2 leads', online: true },
    { key: 'agent:u3' as const, label: 'Cini · 3 leads' }, { key: 'agent:u4' as const, label: 'Dev · 4 leads', online: true },
    { key: 'agent:u5' as const, label: 'Eli · 5 leads', online: true }, { key: 'agent:u6' as const, label: 'Fay · 6 leads' },
    { key: 'pool' as const, label: 'Leave in pool' },
  ]
  const a: DecisionAsk = { ...ask, kind: 'assign', pendingReply: undefined, options: agents }
  it('WhatsApp shows at most three online people, and the pool', () => {
    const r = renderWhatsApp([a], '919000000001', none)
    const titles = r && 'rows' in r ? r.rows.map((x) => x.title) : []
    expect(titles.filter((t) => /leads?$/.test(t))).toEqual(['Anu · 1 lead', 'Biju · 2 leads', 'Dev · 4 leads'])
    expect(titles).toContain('Leave in pool')
  })
  it('Telegram shows all six', () => {
    const r = renderTelegram([a], '5123456789', none)
    expect(r.keyboard.flat().filter((b) => /leads?$/.test(b.text))).toHaveLength(6)
  })
})

describe('a batch of typed replies keeps Send, Send + save and Edit reachable', () => {
  const typedAsk = (n: number): DecisionAsk => ({
    ...ask, decisionId: `6f1c2a40-1111-4b5e-9c3d-00000000000${n}`, pendingVersion: 1,
    options: [{ key: 'send_reply', label: 'Send' }, { key: 'send_reply_save', label: 'Send + save to knowledge' }, { key: 'edit_reply', label: 'Edit' }, { key: 'snooze_30', label: 'Snooze 30 min' }],
  })
  it('WhatsApp list: three rows per ask, the short save label, no cut word', () => {
    const r = renderWhatsApp([typedAsk(1), typedAsk(2)], '919000000001', none)
    expect(r?.kind).toBe('list')
    const titles = (r as { rows: Array<{ title: string }> }).rows.map((x) => x.title)
    expect(titles).toHaveLength(6)
    expect(titles.some((t) => /Edit/.test(t))).toBe(true)
    expect(titles.some((t) => /Send \+ save/.test(t))).toBe(true)
    expect(titles.join('|')).not.toContain('…')
  })
  it('Telegram batch: all three choices, short save label', () => {
    const r = renderTelegram([typedAsk(1), typedAsk(2)], '5123456789', none)
    const texts = r.keyboard[0].map((b) => b.text)
    expect(texts.some((t) => /Edit/.test(t))).toBe(true)
    expect(texts.some((t) => /Send \+ save$/.test(t))).toBe(true)
  })
})
