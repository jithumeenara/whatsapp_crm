import { describe, expect, it } from 'vitest'
import { displayName, formatAgentAlert, waitingText, type AgentAlertContent } from './alert-format'

const NOW = new Date('2026-12-06T10:00:00Z') // 3:30 pm in Kolkata
const base = (over: Partial<AgentAlertContent> = {}): AgentAlertContent => ({
  agentName: 'Lead AI',
  kind: 'stuck',
  headline: 'This lead has not moved for 3 days',
  customerName: 'Anu',
  channel: 'whatsapp',
  since: new Date('2026-12-03T10:00:00Z'),
  why: 'The customer asked about a visit and nobody answered',
  leadUrl: 'https://crm.example.com/leads/abc',
  chatUrl: 'https://crm.example.com/inbox?c=1',
  settingsUrl: 'https://crm.example.com/settings?tab=ai-agents',
  timeZone: 'Asia/Kolkata',
  now: NOW,
  ...over,
})

describe('formatAgentAlert', () => {
  it('writes the three kinds with their emoji and wording', () => {
    expect(formatAgentAlert(base({ kind: 'error' })).telegram.html.startsWith('🔴 <b>Lead AI — error</b>')).toBe(true)
    expect(formatAgentAlert(base({ kind: 'stuck' })).telegram.html.startsWith('🟠 <b>Lead AI — stuck</b>')).toBe(true)
    expect(formatAgentAlert(base({ kind: 'needs_advice' })).telegram.html.startsWith('🟡 <b>Lead AI — needs your advice</b>')).toBe(true)
  })

  it('has the lines in order: lead, channel, waiting, why, then what to do', () => {
    const t = formatAgentAlert(base()).telegram.html
    const at = (s: string) => t.indexOf(s)
    expect(at('Lead: Anu')).toBeGreaterThan(at('<b>This lead'))
    expect(at('Channel: WhatsApp')).toBeGreaterThan(at('Lead: Anu'))
    expect(at('Waiting: since 3 Dec, 3:30 pm (3 days)')).toBeGreaterThan(at('Channel:'))
    expect(at('Why: The customer')).toBeGreaterThan(at('Waiting:'))
    expect(at('<b>What to do:</b>')).toBeGreaterThan(at('Why:'))
    expect(t.split('What to do:')[1].match(/^\d\. /gm)!.length).toBeLessThanOrEqual(2)
  })

  it('shows the waiting time in the business zone, not the server zone', () => {
    expect(waitingText(new Date('2026-12-06T08:00:00Z'), NOW, 'Asia/Kolkata')).toBe('since 6 Dec, 1:30 pm (2 h)')
    expect(waitingText(new Date('2026-12-06T08:00:00Z'), NOW, 'America/New_York')).toBe('since 6 Dec, 3:00 am (2 h)')
    expect(waitingText(new Date('2026-12-06T09:30:00Z'), NOW, 'Asia/Kolkata')).toBe('since 6 Dec, 3:00 pm (30 min)')
  })

  it('has one main button: Open lead, or Open chat when there is no lead', () => {
    expect(formatAgentAlert(base()).telegram.replyMarkup!.inline_keyboard[0].map((b) => b.text)).toEqual(['Open lead'])
    expect(formatAgentAlert(base({ leadUrl: null })).telegram.replyMarkup!.inline_keyboard[0].map((b) => b.text)).toEqual(['Open chat'])
    expect(formatAgentAlert(base({ leadUrl: null, chatUrl: null })).telegram.replyMarkup).toBeUndefined()
  })

  it('adds Agent settings only for needs_advice', () => {
    const texts = (k: AgentAlertContent['kind']) => formatAgentAlert(base({ kind: k })).telegram.replyMarkup!.inline_keyboard[0].map((b) => b.text)
    expect(texts('needs_advice')).toEqual(['Open lead', 'Agent settings'])
    expect(texts('stuck')).toEqual(['Open lead'])
    expect(texts('error')).toEqual(['Open lead'])
  })

  it('a test alert has one button at most and says it is a test', () => {
    const r = formatAgentAlert(base({ isTest: true, kind: 'needs_advice' }))
    expect(r.telegram.replyMarkup!.inline_keyboard[0]).toHaveLength(1)
    expect(r.telegram.html).toContain('(test)')
    expect(r.whatsapp.button!.text).toBe('Agent settings')
  })

  it('never shows a phone number as the name', () => {
    expect(displayName('+91 98470 12345')).toBeNull()
    expect(displayName('919847012345')).toBeNull()
    expect(displayName('  Anu   Raj ')).toBe('Anu Raj')
    const r = formatAgentAlert(base({ customerName: '+91 98470 12345' }))
    expect(r.telegram.html).not.toMatch(/9847|Lead:/)
    expect(r.whatsapp.plain).not.toMatch(/9847/)
  })

  it('renders a name like <b>x</b>*y* safely on both channels', () => {
    const r = formatAgentAlert(base({ customerName: '<b>x</b>*y*', why: '<script>alert(1)</script> *bold*' }))
    expect(r.telegram.html).toContain('Lead: &lt;b&gt;x&lt;/b&gt;*y*')
    expect(r.telegram.html).toContain('Why: &lt;script&gt;alert(1)&lt;/script&gt; *bold*')
    expect(r.telegram.html).not.toContain('<script>')
    expect(r.whatsapp.body).toContain('Lead: <b>x</b>y')
    expect(r.whatsapp.body).toContain('Why: <script>alert(1)</script> bold')
    expect(r.whatsapp.body).not.toMatch(/\*y\*/)
  })

  it('uses only https links', () => {
    const r = formatAgentAlert(base({ leadUrl: 'http://crm.example.com/leads/1', chatUrl: 'https://crm.example.com/inbox?c=1' }))
    expect(r.telegram.replyMarkup!.inline_keyboard[0][0]).toEqual({ text: 'Open chat', url: 'https://crm.example.com/inbox?c=1' })
  })
})

describe('displayName (emoji)', () => {
  it('cuts a long name by whole characters', () => {
    const n = displayName('😀'.repeat(100))
    expect(Array.from(n ?? '')).toHaveLength(60)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(n ?? '')).toBe(false)
  })
})
