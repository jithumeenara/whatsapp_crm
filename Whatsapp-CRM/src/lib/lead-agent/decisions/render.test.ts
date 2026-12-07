import { beforeEach, describe, expect, it } from 'vitest'
import type { DecisionAsk, DecisionOption } from './contract'
import { MAX_BATCH, maskNumbers, renderTelegram, renderWhatsApp, renderWhatsAppFallback } from './render'
import { verifyButton, parseButton } from './tokens'

const links = { leadUrl: 'https://crm.example.com/leads/abc', chatUrl: null }
const none = { leadUrl: null, chatUrl: null }

function ask(n: number, options: DecisionOption[], extra: Partial<DecisionAsk> = {}): DecisionAsk {
  const hex = n.toString(16).padStart(12, '0')
  return {
    decisionId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4b5e-9c3d-000000000001`,
    accountId: 'acc-1',
    kind: 'make_lead',
    urgent: false,
    level: 'owner',
    headline: `Anu asked about the course ${n}`,
    fields: [{ label: 'Lead', value: 'Anu Mathew' }],
    options,
    leadId: null,
    conversationId: null,
    ...extra,
  }
}

const THREE: DecisionOption[] = [
  { key: 'make_lead', label: 'Make it a lead', recommended: true, why: 'They asked the fee twice' },
  { key: 'not_lead', label: 'Not a lead' },
  { key: 'write_reply', label: 'Write a reply' },
]
const SIX: DecisionOption[] = [
  { key: 'agent:u1', label: 'Anu K · 2 leads', recommended: true, why: 'Online, fewest open leads' },
  { key: 'agent:u2', label: 'Biju · 5 leads' },
  { key: 'agent:u3', label: 'Cini · 6 leads' },
  { key: 'pool', label: 'Leave in pool' },
  { key: 'snooze_30', label: 'Ask in 30 min' },
]

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'render-test-secret'
})

describe('numbers in text', () => {
  it('long digit runs are cut to the last four', () => {
    expect(maskNumbers('Call 919847012345 now')).toBe('Call …2345 now')
    expect(maskNumbers('+91 98470 12345 wrote')).toBe('…2345 wrote')
    expect(maskNumbers('fee 5000, 3 seats')).toBe('fee 5000, 3 seats')
  })

  it('no phone number reaches a Telegram or WhatsApp ask', () => {
    const a = ask(1, THREE, { headline: 'Customer 919847012345 asks', customerQuestion: 'my number is +91 98470 12345', fields: [{ label: 'Lead', value: '9198470 12345' }] })
    const tg = renderTelegram([a], '5123456789', none)
    const wa = renderWhatsApp([a], '919000000001', none)
    for (const text of [tg.html, wa && 'body' in wa ? wa.body : '']) {
      expect(text).not.toMatch(/9198470|98470 12345|919847012345/)
    }
  })
})

describe('Telegram rendering', () => {
  it('one button per option, the recommended one starts with a star, every button signed for that person', () => {
    const a = ask(1, THREE)
    const r = renderTelegram([a], '5123456789', links)
    const buttons = r.keyboard.flat().filter((b) => b.callback_data)
    expect(buttons.map((b) => b.text)).toEqual(['⭐ Make it a lead', 'Not a lead', 'Write a reply'])
    for (const b of buttons) {
      expect(Buffer.byteLength(b.callback_data!)).toBeLessThanOrEqual(64)
      expect(parseButton(b.callback_data)).not.toBeNull()
      expect(verifyButton(b.callback_data, a.decisionId, '5123456789')).not.toBeNull()
      expect(verifyButton(b.callback_data, a.decisionId, '5999999999')).toBeNull() // forwarded to someone else
    }
    expect(r.keyboard.flat().some((b) => b.url === 'https://crm.example.com/leads/abc')).toBe(true)
    expect(r.html).toContain('Suggested')
  })

  it('snooze buttons sit in their own last row', () => {
    const r = renderTelegram([ask(1, [...THREE, { key: 'snooze_30', label: '30 min' }, { key: 'snooze_60', label: '1 hour' }])], '5123456789', none)
    expect(r.keyboard[r.keyboard.length - 1].map((b) => b.text)).toEqual(['30 min', '1 hour'])
  })

  it('a batch is one row per item, at most five items', () => {
    const asks = Array.from({ length: 8 }, (_, i) => ask(i + 1, THREE))
    const r = renderTelegram(asks, '5123456789', none)
    expect(MAX_BATCH).toBe(5)
    expect(r.keyboard).toHaveLength(5)
    r.keyboard.forEach((row, i) => {
      expect(row.length).toBeLessThanOrEqual(3)
      expect(row[0].text).toContain(`${i + 1}. `)
    })
    // each row's buttons belong to that row's decision
    expect(verifyButton(r.keyboard[2][0].callback_data, asks[2].decisionId, '5123456789')).not.toBeNull()
    expect(verifyButton(r.keyboard[2][0].callback_data, asks[3].decisionId, '5123456789')).toBeNull()
  })

  it('text is HTML-safe', () => {
    const r = renderTelegram([ask(1, THREE, { headline: '<b>x</b> & y' })], '5123456789', none)
    expect(r.html).not.toContain('<b>x</b>')
    expect(r.html).toContain('&lt;b&gt;x&lt;/b&gt; &amp; y')
  })

  it('shows the reply being confirmed', () => {
    const r = renderTelegram([ask(1, [{ key: 'send_reply', label: 'Send' }, { key: 'edit_reply', label: 'Edit' }], { pendingReply: 'The fee is Rs 5000 <b>' })], '5123456789', none)
    expect(r.html).toContain('Your reply')
    expect(r.html).toContain('The fee is Rs 5000 &lt;b&gt;')
  })
})

describe('WhatsApp rendering', () => {
  it('three options or fewer become reply buttons with titles of at most 20 characters', () => {
    const r = renderWhatsApp([ask(1, [{ key: 'make_lead', label: 'Make it a lead for sure now', recommended: true }, { key: 'not_lead', label: 'Not a lead' }])], '919000000001', none)
    expect(r?.kind).toBe('buttons')
    if (r?.kind !== 'buttons') return
    expect(r.buttons).toHaveLength(2)
    for (const b of r.buttons) expect(Array.from(b.title).length).toBeLessThanOrEqual(20)
    expect(r.buttons[0].title.startsWith('⭐ ')).toBe(true)
    expect(r.body.length).toBeLessThanOrEqual(1024)
    expect(Array.from(r.header).length).toBeLessThanOrEqual(60)
  })

  it('more than three options become a list within Meta limits', () => {
    const r = renderWhatsApp([ask(1, [...SIX, { key: 'snooze_60', label: 'Ask me again in an hour please, thanks' }])], '919000000001', none)
    expect(r?.kind).toBe('list')
    if (r?.kind !== 'list') return
    expect(r.rows.length).toBeLessThanOrEqual(10)
    for (const row of r.rows) {
      expect(Array.from(row.title).length).toBeLessThanOrEqual(24)
      expect(Array.from(row.description ?? '').length).toBeLessThanOrEqual(72)
      expect(Buffer.byteLength(row.id)).toBeLessThanOrEqual(64)
    }
    expect(new Set(r.rows.map((x) => x.id)).size).toBe(r.rows.length)
    expect(r.rows[0].description).toBe('Online, fewest open leads')
    expect(Array.from(r.buttonLabel).length).toBeLessThanOrEqual(20)
  })

  it('a batch is a list of "<name>: <choice>" rows, ten at most', () => {
    const asks = Array.from({ length: 7 }, (_, i) => ask(i + 1, [...THREE, { key: 'snooze_30', label: '30 min' }]))
    const r = renderWhatsApp(asks, '919000000001', none)
    expect(r?.kind).toBe('list')
    if (r?.kind !== 'list') return
    expect(r.rows).toHaveLength(10)
    for (const row of r.rows) {
      expect(row.title).toMatch(/^Anu: /)
      expect(Array.from(row.title).length).toBeLessThanOrEqual(24)
      expect(Array.from(row.description ?? '').length).toBeLessThanOrEqual(72)
    }
    expect(r.rows.map((x) => x.title).slice(0, 2)).toEqual(['Anu: Make it a lead', 'Anu: Not a lead'])
  })

  it('a long name still fits the row title', () => {
    const r = renderWhatsApp(
      [ask(1, THREE, { fields: [{ label: 'Lead', value: 'Venkatasubramanian Iyer' }] }), ask(2, THREE)],
      '919000000001',
      none,
    )
    if (r?.kind !== 'list') throw new Error('expected list')
    for (const row of r.rows) expect(Array.from(row.title).length).toBeLessThanOrEqual(24)
  })

  it('keeps the whole body under 1024 characters even with a long reply to confirm', () => {
    const r = renderWhatsApp(
      [ask(1, [{ key: 'send_reply', label: 'Send' }, { key: 'edit_reply', label: 'Edit' }], { pendingReply: 'x'.repeat(1000) })],
      '919000000001',
      links,
    )
    if (r?.kind !== 'buttons') throw new Error('expected buttons')
    expect(Array.from(r.body).length).toBeLessThanOrEqual(1024)
  })

  it('an ask with no answerable option renders nothing', () => {
    expect(renderWhatsApp([ask(1, [] as DecisionOption[])], '919000000001', none)).toBeNull()
  })

  it('the outside-window text has the link and no buttons', () => {
    const f = renderWhatsAppFallback([ask(1, THREE)], links)
    expect(f.plain).toContain('https://crm.example.com/leads/abc')
    expect(f.plain).not.toMatch(/lad:/)
  })
})
