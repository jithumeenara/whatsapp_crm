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
