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
