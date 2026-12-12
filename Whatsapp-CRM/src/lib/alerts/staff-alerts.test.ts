import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatAlert } from './format'
import { accountWarning, appLink, briefAlert, handoverAlert, maskPhone, newContactAlert, recordAlert, waitingAlert } from './staff-alerts'

const NASTY = 'Anu <b>&</b> *star* _it_'

afterEach(() => vi.unstubAllEnvs())

describe('appLink', () => {
  it('builds a link from the configured https address only', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://crm.example.com/')
    expect(appLink('/inbox?c=abc')).toBe('https://crm.example.com/inbox?c=abc')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
    expect(appLink('/inbox')).toBeNull()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    vi.stubEnv('NEXTAUTH_URL', '')
    expect(appLink('/inbox')).toBeNull()
  })
})

describe('handover alert', () => {
  const base = { who: 'Anu', phone: '919847012345', reason: 'AI was not sure of the answer (low confidence)', quote: 'fees ethra?', chatUrl: 'https://crm.example.com/inbox?c=1' }

  it('full scope: title, who, number, reason, what they said, a chat button', () => {
    const f = formatAlert(handoverAlert({ ...base, scope: 'actions' }))
    expect(f.telegram.html.split('\n')[0]).toBe('🟠 <b>Needs a person</b>')
    expect(f.telegram.html).toContain('From: Anu')
    expect(f.telegram.html).toContain('Number: 919847012345')
    expect(f.telegram.html).toContain('Reason: AI was not sure of the answer (low confidence)')
    expect(f.telegram.html).toContain('They said: "fees ethra?"')
    expect(f.telegram.replyMarkup?.inline_keyboard[0][0]).toEqual({ text: 'Open chat', url: base.chatUrl })
    expect(f.whatsapp.plain).toContain('From: Anu')
    expect(f.whatsapp.plain.split('\n').at(-1)).toBe(base.chatUrl)
  })

  it('lookup scope masks the number, and a number used as the name', () => {
    const f = formatAlert(handoverAlert({ ...base, who: '919847012345', scope: 'lookup' }))
    expect(f.telegram.html).not.toContain('919847012345')
    expect(f.telegram.html).toContain('2345')
    expect(f.telegram.html).toContain(`From: ${maskPhone('919847012345')}`)
  })

  it('a long message is cut inside the quotes, so the closing quote is never lost', () => {
    const f = formatAlert(handoverAlert({ ...base, quote: 'word '.repeat(100), scope: 'actions' }))
    const line = f.telegram.html.split('\n').find((l) => l.startsWith('They said'))!
    expect(line.startsWith('They said: "')).toBe(true)
    expect(line.endsWith('…"')).toBe(true)
    expect(formatAlert(handoverAlert({ ...base, scope: 'actions' })).whatsapp.plain).toContain('They said: "fees ethra?"')
  })

  it('reports scope carries no name, number or message', () => {
    const f = formatAlert(handoverAlert({ ...base, scope: 'reports' }))
    for (const t of [f.telegram.html, f.whatsapp.plain, f.whatsapp.body]) {
      expect(t).not.toContain('Anu')
      expect(t).not.toContain('9847012345')
      expect(t).not.toContain('fees ethra')
    }
    expect(f.telegram.html).toContain('Reason: AI was not sure')
  })

  it('escapes HTML in the name, the reason and the message on Telegram, and strips markup characters on WhatsApp', () => {
    const f = formatAlert(handoverAlert({ ...base, who: NASTY, quote: '<script>x</script> & more', scope: 'actions' }))
    expect(f.telegram.html).toContain('From: Anu &lt;b&gt;&amp;&lt;/b&gt; *star* _it_')
    expect(f.telegram.html).toContain('&lt;script&gt;x&lt;/script&gt; &amp; more')
    expect(f.telegram.html).not.toContain('<script>')
    expect(f.telegram.html.match(/<b>/g)?.length).toBe(3) // title, headline and "What to do:" only: no markup from the customer
    expect(f.whatsapp.plain).toContain('From: Anu <b>&</b> star it')
  })

  it('has no button when there is no https link', () => {
    const f = formatAlert(handoverAlert({ ...base, chatUrl: null, scope: 'actions' }))
    expect(f.telegram.replyMarkup).toBeUndefined()
  })
})

describe('new contact alert', () => {
  it('names the contact, number, channel and first message, with an open-chat button', () => {
    const f = formatAlert(newContactAlert({ who: 'Unknown name', phone: '919847012345', channel: 'whatsapp', quote: 'hello', chatUrl: 'https://crm.example.com/inbox?c=2' }))
    expect(f.telegram.html.split('\n')[0]).toBe('🟡 <b>New contact</b>')
    expect(f.whatsapp.plain).toContain('Name: Unknown name')
    expect(f.whatsapp.plain).toContain('Number: 919847012345')
    expect(f.whatsapp.plain).toContain('Channel: whatsapp')
    expect(f.whatsapp.plain).toContain('They said: "hello"')
    expect(f.whatsapp.button?.text).toBe('Open chat')
  })
  it('escapes a name with HTML', () => {
    const f = formatAlert(newContactAlert({ who: NASTY, phone: '1', channel: 'instagram', quote: 'a < b & c' }))
    expect(f.telegram.html).toContain('Name: Anu &lt;b&gt;&amp;&lt;/b&gt;')
    expect(f.telegram.html).toContain('a &lt; b &amp; c')
  })
})

describe('Data Store record alert', () => {
  it('title names the table; fields, source and customer follow; a button opens the record', () => {
    const f = formatAlert(recordAlert({
      tableName: 'Enquiries', via: 'website form', note: null,
      lines: [{ label: 'Name', value: 'Anu' }, { label: 'Course', value: 'IELTS' }],
      customer: 'Anu · +919847012345', recordUrl: 'https://crm.example.com/data/t1?r=r1',
    }))
    expect(f.whatsapp.header).toBe('🟡 New in Enquiries')
    expect(f.whatsapp.plain).toContain('Name: Anu')
    expect(f.whatsapp.plain).toContain('Course: IELTS')
    expect(f.whatsapp.plain).toContain('Via: website form')
    expect(f.whatsapp.plain).toContain('Customer: Anu · +919847012345')
    expect(f.whatsapp.button).toEqual({ text: 'Open record', url: 'https://crm.example.com/data/t1?r=r1' })
  })
  it('escapes table names and values with HTML', () => {
    const f = formatAlert(recordAlert({ tableName: '<i>T</i> & Co', via: 'form', lines: [{ label: 'A<b>', value: '<u>&</u>' }] }))
    expect(f.telegram.html).toContain('&lt;i&gt;T&lt;/i&gt; &amp; Co')
    expect(f.telegram.html).toContain('A&lt;b&gt;: &lt;u&gt;&amp;&lt;/u&gt;')
  })
  it('Via and Customer are never trimmed away, however many long fields the record has', () => {
    const lines = Array.from({ length: 30 }, (_, i) => ({ label: `Question ${i}`, value: 'long answer '.repeat(20) }))
    const f = formatAlert(recordAlert({ tableName: 'T', via: 'website form', lines, customer: 'Anu · +919847012345' }))
    for (const t of [f.telegram.html, f.whatsapp.body, f.whatsapp.plain]) {
      expect(t).toContain('Via: website form')
      expect(t).toContain('Customer: Anu · +919847012345')
    }
  })
  it('works with no details', () => {
    const f = formatAlert(recordAlert({ tableName: 'T', via: 'form', lines: [] }))
    expect(f.whatsapp.plain).toContain('Via: form')
  })
})

describe('account warning', () => {
  it('a warning title, a short headline, the whole text, an optional button', () => {
    const f = formatAlert(accountWarning({ title: 'WhatsApp delivery dropped', text: 'Main: only 50% delivered.', url: 'https://crm.example.com/settings' }))
    expect(f.telegram.html.split('\n')[0]).toBe('🟠 <b>WhatsApp delivery dropped</b>')
    expect(f.telegram.html).toContain('Main: only 50% delivered.')
    expect(f.telegram.replyMarkup?.inline_keyboard[0][0].text).toBe('Open settings')
  })
  it('long text from Meta is kept whole up to 1500 characters, and is not split on "e.g." or "Dr."', () => {
    const text = `Dr. Rao asked, e.g. about fees. ${'word '.repeat(280)}END`
    const f = formatAlert(accountWarning({ title: 'T', text }))
    expect(f.telegram.html).toContain('Dr. Rao asked, e.g. about fees.')
    expect(f.telegram.html).toContain('END')
    expect(f.telegram.html.length).toBeLessThan(4096)
    const huge = formatAlert(accountWarning({ title: 'T', text: 'x'.repeat(5000) }))
    expect(huge.telegram.html.length).toBeLessThan(4096)
  })
  it('the delivery-drop figures survive even with a very long number name', () => {
    const f = formatAlert(accountWarning({
      title: 'WhatsApp delivery dropped',
      headline: `${'N'.repeat(300)}: delivery dropped`,
      fields: [{ label: 'Delivered (24 h)', value: '40%' }, { label: 'Usually', value: '95%' }, { label: 'Failed', value: '12' }],
      text: 'Check Settings → Channels → WhatsApp and the number’s quality in Meta.',
    }))
    expect(f.telegram.html).toContain('Delivered (24 h): 40%')
    expect(f.telegram.html).toContain('Usually: 95%')
    expect(f.telegram.html).toContain('Failed: 12')
    expect(f.telegram.html).toContain('Check Settings')
  })
  it('escapes the text', () => {
    const f = formatAlert(accountWarning({ title: 'A & B', text: 'Number <Main> failed' }))
    expect(f.telegram.html).toContain('<b>A &amp; B</b>')
    expect(f.telegram.html).toContain('Number &lt;Main&gt; failed')
  })
})

describe('brief and waiting alert', () => {
  const stats = { date: '2026-10-19', newChats: 34, byChannel: { whatsapp: 30, telegram: 4 }, newLeads: 12, customerMessages: 410, waitingNow: 5, unassignedNow: 8 }
  it('the brief lists the counts and how to ask for more', () => {
    const f = formatAlert(briefAlert(stats, 'ADMIN'))
    expect(f.telegram.html.split('\n')[0]).toBe('🟡 <b>Daily brief</b>')
    expect(f.telegram.html).toContain('New chats: 34 (WhatsApp 30 · Telegram 4)')
    expect(f.telegram.html).toContain('New leads: 12')
    expect(f.telegram.html).toContain('Waiting for the team now: 5')
    expect(f.telegram.html).toContain('Unassigned open chats now: 8')
    expect(f.telegram.html).toContain('Reply ADMIN for details.')
  })
  it('a keyword with HTML cannot break the message', () => {
    expect(formatAlert(briefAlert(stats, '<b>')).telegram.html).toContain('Reply &lt;b&gt; for details.')
  })
  it('the waiting alert says how many, and links the inbox', () => {
    const f = formatAlert(waitingAlert(7, 'ADMIN', 'https://crm.example.com/inbox'))
    expect(f.telegram.html.split('\n')[0]).toBe('🟠 <b>Chats are waiting</b>')
    expect(f.telegram.html).toContain('7 chats are waiting for the team')
    expect(f.telegram.html).toContain('Reply ADMIN for details.')
    expect(f.telegram.replyMarkup?.inline_keyboard[0][0].text).toBe('Open inbox')
  })
  it('one chat is singular', () => {
    expect(formatAlert(waitingAlert(1, 'ADMIN')).telegram.html).toContain('1 chat is waiting for the team')
  })
})
