import { describe, expect, it } from 'vitest'
import { MAX_BODY, TONE_EMOJI, cleanWhatsApp, escapeTelegram, formatAlert, safeHttpsUrl, type AlertInput } from './format'

const base = (over: Partial<AlertInput> = {}): AlertInput => ({
  tone: 'warn',
  title: 'Lead AI — stuck',
  headline: 'A lead has waited too long',
  fields: [{ label: 'Lead', value: 'Anu' }, { label: 'Why', value: 'No reply for two days' }],
  actions: ['Open the lead.', 'Call them.'],
  buttons: [{ text: 'Open lead', url: 'https://crm.example.com/leads/1' }],
  ...over,
})

describe('formatAlert layout', () => {
  it('Telegram: emoji and bold header, blank line, bold headline, labelled lines, what to do', () => {
    const { telegram } = formatAlert(base())
    expect(telegram.html).toBe(
      [
        '🟠 <b>Lead AI — stuck</b>',
        '',
        '<b>A lead has waited too long</b>',
        'Lead: Anu',
        'Why: No reply for two days',
        '',
        '<b>What to do:</b>',
        '1. Open the lead.',
        '2. Call them.',
      ].join('\n'),
    )
    expect(telegram.replyMarkup).toEqual({ inline_keyboard: [[{ text: 'Open lead', url: 'https://crm.example.com/leads/1' }]] })
  })

  it('WhatsApp: header, *bold* body with line breaks, one button, plain text with the link alone on its line', () => {
    const { whatsapp } = formatAlert(base())
    expect(whatsapp.header).toBe('🟠 Lead AI — stuck')
    expect(whatsapp.body).toBe(
      ['*A lead has waited too long*', 'Lead: Anu', 'Why: No reply for two days', '', '*What to do:*', '1. Open the lead.', '2. Call them.'].join('\n'),
    )
    expect(whatsapp.button).toEqual({ text: 'Open lead', url: 'https://crm.example.com/leads/1' })
    expect(whatsapp.plain.split('\n').at(-1)).toBe('https://crm.example.com/leads/1')
    expect(whatsapp.plain.startsWith('🟠 *Lead AI — stuck*\n\n*A lead')).toBe(true)
  })

  it('uses an emoji per tone', () => {
    expect(TONE_EMOJI).toEqual({ error: '🔴', warn: '🟠', info: '🟡', success: '🟢' })
    expect(formatAlert(base({ tone: 'error' })).telegram.html.startsWith('🔴')).toBe(true)
    expect(formatAlert(base({ tone: 'success' })).whatsapp.header.startsWith('🟢')).toBe(true)
  })

  it('has no keyboard and no button when there are no valid links', () => {
    const r = formatAlert(base({ buttons: [{ text: 'Open', url: 'http://insecure.example.com' }, { text: 'Open', url: 'javascript:alert(1)' }, { text: 'Open', url: '/leads/1' }] }))
    expect(r.telegram.replyMarkup).toBeUndefined()
    expect(r.whatsapp.button).toBeUndefined()
    expect(r.whatsapp.plain).not.toMatch(/http/)
  })

  it('puts a second button in the Telegram keyboard and in the WhatsApp text', () => {
    const r = formatAlert(base({ buttons: [{ text: 'Open lead', url: 'https://a.example.com/1' }, { text: 'Agent settings', url: 'https://a.example.com/s' }] }))
    expect(r.telegram.replyMarkup!.inline_keyboard[0]).toHaveLength(2)
    expect(r.whatsapp.button!.text).toBe('Open lead')
    expect(r.whatsapp.body).toContain('Agent settings: https://a.example.com/s')
  })

  it('keeps the body under 900 characters and each value under 160, dropping from the bottom', () => {
    const long = 'word '.repeat(400)
    const r = formatAlert(base({ headline: long, fields: Array.from({ length: 12 }, (_, i) => ({ label: `L${i}`, value: long })), actions: [long, long] }))
    expect(r.whatsapp.body.length).toBeLessThanOrEqual(MAX_BODY)
    const tgBody = r.telegram.html.split('\n\n').slice(1).join('\n\n')
    expect(tgBody.length).toBeLessThanOrEqual(MAX_BODY)
    expect(r.whatsapp.body.startsWith('*word')).toBe(true)
    for (const line of r.whatsapp.body.split('\n')) expect(line.length).toBeLessThanOrEqual(170)
  })

  it('shortens a quoted customer text to 160 characters with an ellipsis', () => {
    const r = formatAlert(base({ fields: [{ label: 'They said', value: 'x'.repeat(500) }] }))
    const line = r.whatsapp.body.split('\n').find((l) => l.startsWith('They said'))!
    expect(line.length).toBe('They said: '.length + 160)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('formatAlert escaping', () => {
  const evil = '<b>x</b>*y*'

  it('Telegram: markup in a name is shown as text', () => {
    const { telegram } = formatAlert(base({ fields: [{ label: 'Lead', value: evil }], headline: evil, title: evil }))
    expect(telegram.html).toContain('Lead: &lt;b&gt;x&lt;/b&gt;*y*')
    expect(telegram.html).toContain('<b>&lt;b&gt;x&lt;/b&gt;*y*</b>')
    // the only tags in the message are the ones the formatter wrote
    const tags = (telegram.html.match(/<\/?[a-z]+>/g) ?? []).filter((t) => !['<b>', '</b>'].includes(t))
    expect(tags).toEqual([])
    expect(telegram.html).not.toMatch(/<b>x<\/b>/)
  })

  it('WhatsApp: * _ ~ ` in a name cannot break the bold', () => {
    const { whatsapp } = formatAlert(base({ fields: [{ label: 'Lead', value: evil }, { label: 'Why', value: '_a_ ~b~ `c`' }], headline: '*big* news' }))
    expect(whatsapp.body).toContain('Lead: <b>x</b>y')
    expect(whatsapp.body).toContain('Why: a b c')
    expect(whatsapp.body.split('\n')[0]).toBe('*big news*')
    const stars = (whatsapp.body.match(/\*/g) ?? []).length
    // the headline pair and the "What to do" pair, nothing else
    expect(stars).toBe(4)
  })

  it('helpers', () => {
    expect(escapeTelegram('<a href="x">&</a>')).toBe('&lt;a href="x"&gt;&amp;&lt;/a&gt;')
    expect(cleanWhatsApp('*a* _b_ ~c~ `d`')).toBe('a b c d')
    expect(safeHttpsUrl('https://x.example.com/a?b=1')).toBe('https://x.example.com/a?b=1')
    expect(safeHttpsUrl('http://x.example.com')).toBeNull()
    expect(safeHttpsUrl('https://')).toBeNull()
    expect(safeHttpsUrl('https://x.example.com/ a')).toBeNull()
    expect(safeHttpsUrl(null)).toBeNull()
  })
})

describe('cutting long values (emoji)', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

  it('never leaves half an emoji when a value is shortened', () => {
    const long = '😀'.repeat(200)
    const a = formatAlert(base({ headline: long, title: long, fields: [{ label: long, value: long }], actions: [long], buttons: [{ text: long, url: 'https://crm.example.com/x' }] }))
    for (const text of [a.telegram.html, a.whatsapp.header, a.whatsapp.body, a.whatsapp.plain, a.telegram.replyMarkup?.inline_keyboard[0][0].text ?? '']) {
      expect(lone.test(text)).toBe(false)
    }
    expect(a.whatsapp.header.endsWith('…')).toBe(true)
  })
})
