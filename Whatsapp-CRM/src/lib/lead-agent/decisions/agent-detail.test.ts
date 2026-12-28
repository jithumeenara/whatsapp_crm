import { beforeEach, describe, expect, it } from 'vitest'
import type { DecisionAsk, DecisionOption } from './contract'
import { absoluteShift, agentDetail, assignOptions, rankAgents, type AgentFacts } from './recommend'
import { peopleLines, renderTelegram, renderWhatsApp, renderWhatsAppFallback } from './render'
import { decisionView } from './api'
import type { DecisionRow } from './store'
import { decisionRow } from './testkit'

const a = (over: Partial<AgentFacts> & { userId: string }): AgentFacts => ({ firstName: over.userId, online: true, onShift: true, openLeads: 0, sourceLeads: 0, sourceWon: 0, ...over })
const links = { leadUrl: 'https://crm.example.com/leads/abc', chatUrl: null }

function ask(options: DecisionOption[]): DecisionAsk {
  return {
    decisionId: '00000000-0001-4b5e-9c3d-000000000001', accountId: 'acc-1', kind: 'assign', urgent: true, level: 'owner',
    headline: 'Who should take Anu?', fields: [{ label: 'Lead', value: 'Anu' }], options, leadId: null, conversationId: null,
  }
}

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'agent-detail-test-secret'
})

describe('one line about each person offered', () => {
  it('says whether they are on a call, online, off shift or not online', () => {
    expect(agentDetail(a({ userId: 'x', onCall: true }))).toMatch(/^On a call/)
    expect(agentDetail(a({ userId: 'x' }))).toMatch(/^Online/)
    expect(agentDetail(a({ userId: 'x', onShift: false }))).toMatch(/^Off shift/)
    expect(agentDetail(a({ userId: 'x', online: false }))).toMatch(/^Not online/)
  })

  it('adds the usual reply time and when the shift ends, only when known', () => {
    expect(agentDetail(a({ userId: 'x', replyMinutes: 6, shiftLabel: 'Working until 6:00 PM' }))).toBe('Online · usually replies in 6 min · until 6:00 PM')
    expect(agentDetail(a({ userId: 'x', replyMinutes: 0.4 }))).toBe('Online · usually replies in 1 min')
    expect(agentDetail(a({ userId: 'x', replyMinutes: 150 }))).toBe('Online · usually replies in 2.5 h')
    expect(agentDetail(a({ userId: 'x', onShift: false, shiftLabel: 'Off shift — back tomorrow 9:00 AM' }))).toBe('Off shift · back tomorrow 9:00 AM')
    expect(agentDetail(a({ userId: 'x', shiftLabel: 'Night shift until 2:00 AM' }))).toBe('Online · until 2:00 AM')
    expect(agentDetail(a({ userId: 'x', replyMinutes: null, shiftLabel: 'No working hours set' }))).toBe('Online')
  })

  it('never runs past a WhatsApp list row description', () => {
    const long = agentDetail(a({ userId: 'x', onCall: true, replyMinutes: 1439, shiftLabel: 'Off shift — back Wednesday 10:30 AM · half day and more words here' }))
    expect(Array.from(long).length).toBeLessThanOrEqual(72)
  })

  it('a shift in another zone than the business says which zone', () => {
    expect(agentDetail(a({ userId: 'x', shiftLabel: 'Working until 6:00 PM', shiftZone: 'Dubai' }))).toBe('Online · until 6:00 PM Dubai time')
  })

  it('today and tomorrow become the weekday, so a card read the next day stays right', () => {
    // Monday 28 Dec 2026, 20:00 in Kolkata.
    const now = new Date('2026-12-28T14:30:00Z')
    expect(absoluteShift('Off shift — back tomorrow 9:00 AM', 'Asia/Kolkata', now)).toBe('Off shift — back Tuesday 9:00 AM')
    expect(absoluteShift('Off shift — back today 9:00 PM', 'Asia/Kolkata', now)).toBe('Off shift — back Monday 9:00 PM')
    expect(absoluteShift('Working until 6:00 PM', 'Asia/Kolkata', now)).toBe('Working until 6:00 PM')
    expect(absoluteShift('Off shift — back tomorrow 9:00 AM', 'Not/AZone', now)).toBe('Off shift — back tomorrow 9:00 AM')
  })

  it('a name that is a phone number is masked in the option itself', () => {
    const opts = assignOptions(rankAgents([a({ userId: 'p', firstName: '9876543210@agent.local' })], null), 6)
    expect(JSON.stringify(opts.find((o) => o.key === 'agent:p')?.person)).not.toContain('9876543210')
  })

  it('a person on a call comes after a free person who is online', () => {
    const r = rankAgents([a({ userId: 'talking', onCall: true, openLeads: 0 }), a({ userId: 'free', openLeads: 4 })], null)
    expect(r.map((x) => x.userId)).toEqual(['free', 'talking'])
    expect(r[0].why).toContain('online')
  })

  it('when everybody online is on a call, the suggestion says so', () => {
    const r = rankAgents([a({ userId: 'p', onCall: true }), a({ userId: 'q', onCall: true, openLeads: 3 })], null)
    expect(r[0].userId).toBe('p')
    expect(r[0].why).toContain('on a call')
  })

  it('every person offered carries their line and first name', () => {
    const opts = assignOptions(rankAgents([a({ userId: 'p', firstName: 'Priya', replyMinutes: 4 }), a({ userId: 'q', firstName: 'Quinn', online: false })], null), 6)
    expect(opts.find((o) => o.key === 'agent:p')).toMatchObject({ person: 'Priya', detail: 'Online · usually replies in 4 min' })
    expect(opts.find((o) => o.key === 'agent:q')).toMatchObject({ person: 'Quinn', detail: 'Not online' })
    expect(opts.find((o) => o.key === 'pool')?.detail).toBeUndefined()
  })
})

describe('the lines reach every channel', () => {
  const people: DecisionOption[] = [
    { key: 'agent:u1', label: 'Anu · 2 leads', person: 'Anu', detail: 'Online · usually replies in 6 min', online: true, recommended: true, why: 'online' },
    { key: 'agent:u2', label: 'Biju · 5 leads', person: 'Biju', detail: 'On a call · until 6:00 PM', online: true },
    { key: 'agent:u3', label: 'Cini · 1 lead', person: 'Cini', detail: 'Online', online: true },
    { key: 'agent:u4', label: 'Dev · 0 leads', person: 'Dev', detail: 'Not online' },
    { key: 'pool', label: 'Leave in pool' },
  ]

  it('Telegram shows each person with their line', () => {
    const html = renderTelegram([ask(people)], 'tg:1', links).html
    expect(html).toContain('Biju')
    expect(html).toContain('On a call · until 6:00 PM')
    expect(html).toContain('Not online')
  })

  it('WhatsApp shows only the people it offers, and the list rows carry the line', () => {
    const r = renderWhatsApp([ask(people)], 'wa:1', links)
    expect(r?.kind).toBe('list')
    if (r?.kind !== 'list') return
    expect(r.body).toContain('On a call · until 6:00 PM')
    expect(r.body).not.toContain('Dev')
    expect(r.rows.find((x) => x.title.includes('Biju'))?.description).toBe('On a call · until 6:00 PM')
  })

  it('WhatsApp buttons (three or fewer choices) keep the lines in the message', () => {
    const r = renderWhatsApp([ask([people[0], people[1], people[4]])], 'wa:1', links)
    expect(r?.kind).toBe('buttons')
    expect(r?.body).toContain('On a call · until 6:00 PM')
  })

  it('the app card gets them as lines under the question, numbers masked', () => {
    const row = decisionRow({
      kind: 'assign',
      question: {
        headline: 'Who should take Anu?', fields: [{ label: 'Lead', value: 'Anu' }],
        options: [{ key: 'agent:u1', label: 'Anu · 2 leads', person: '9876543210', detail: 'Online · call 9876543210' }, { key: 'pool', label: 'Leave in pool' }],
      },
    })
    const v = decisionView(row as unknown as DecisionRow, 'owner')
    expect(v.fields[0]).toEqual({ label: 'Lead', value: 'Anu' })
    expect(v.fields).toHaveLength(3)
    expect(JSON.stringify(v.fields)).not.toContain('9876543210')
  })

  it('two people with the same first name are told apart', () => {
    const lines = peopleLines([
      { key: 'agent:u1', label: 'Mo · 1 lead', person: 'Mohammed', detail: 'Not online' },
      { key: 'agent:u2', label: 'Mo · 2 leads', person: 'Mohammed', detail: 'Not online' },
    ])
    expect(new Set(lines.map((l) => `${l.label}-${l.value}`)).size).toBe(2)
  })

  it('the out-of-window WhatsApp text keeps what to do and lists nobody', () => {
    const f = renderWhatsAppFallback([ask(people)], links)
    expect(f.plain).toContain('Open it in the CRM and decide there.')
    expect(f.plain).not.toContain('On a call · until 6:00 PM')
  })

  it('the app card says the lines are from when it was asked', () => {
    const row = decisionRow({
      kind: 'assign',
      question: { headline: 'h', fields: [], options: [{ key: 'agent:u1', label: 'Anu · 2 leads', person: 'Anu', detail: 'Online' }] },
    })
    const v = decisionView(row as unknown as DecisionRow, 'owner')
    expect(v.fields[0].label).toBe('Team')
    expect(v.fields[1]).toEqual({ label: 'Anu', value: 'Online' })
  })

  it('old questions without lines look as before', () => {
    const v = decisionView(decisionRow({}) as unknown as DecisionRow, 'owner')
    expect(v.fields).toEqual([{ label: 'Customer', value: 'Anu' }])
  })
})
