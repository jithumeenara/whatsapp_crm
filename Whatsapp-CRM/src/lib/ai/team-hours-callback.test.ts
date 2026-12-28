/**
 * Bug (owner, SP Fort live test, 28 Dec 2026, 10:56 am): the assistant asked
 * "ഏത് സമയത്താണ് താങ്കളെ ഫോണിൽ ബന്ധപ്പെടേണ്ടത്?" with no word about the
 * team's hours, although every member has working hours set (Settings →
 * Members). While the team was at work it was never told to ask for a time
 * inside those hours, and schedule_callback took any future time — "10 pm"
 * or a Sunday would have been booked with nobody there to ring.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ rotas: [] as unknown[], created: 0 }))
vi.mock('@/lib/db', () => {
  const model = (o: Record<string, unknown>) => new Proxy(o, { get: (t, k: string) => (k in t ? t[k] : async () => null) })
  return {
    prisma: new Proxy(
      {
        profile: model({ findMany: async () => db.rotas.map((r) => ({ working_hours: r })) }),
        companyProfile: model({ findUnique: async () => ({ timezone: 'Asia/Kolkata' }) }),
        followUp: model({
          create: async () => { db.created++; return { id: 'f1' } },
          findMany: async () => [],
          findFirst: async () => null,
        }),
      } as Record<string, unknown>,
      { get: (t, k: string) => (k in t ? t[k] : model({})) },
    ),
  }
})
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: async () => ({ whatsapp_message_id: 'w1' }) }))

import { DEFAULT_WEEK } from '@/lib/agents/working-hours'
import { outsideTeamHours, teamHoursFrom, teamHoursPromptBlock } from './team-hours'

const { runCustomerTool } = await import('./customer-tools')

// Mon–Fri 9–6, Sat 9–1, Sun off: Pramod's hours in the owner's screenshot.
const rota = { timezone: 'Asia/Kolkata', week: DEFAULT_WEEK }
const ctx = { accountId: 'acc', contactId: 'ct1', conversationId: 'c1', userId: 'u1' }

/** The next date (India) with this weekday (0 = Sunday), at least 2 days out. */
function next(weekday: number): string {
  const d = new Date(Date.now() + 2 * 86_400_000)
  while (new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getDay() !== weekday) d.setTime(d.getTime() + 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d)
}

beforeEach(() => {
  db.rotas = [rota]
  db.created = 0
})

describe('call backs only inside the team\'s working hours', () => {
  it('knows a time outside every member\'s shift', () => {
    expect(outsideTeamHours([rota], new Date(`${next(1)}T22:00:00+05:30`))).toMatch(/Mon/)
    expect(outsideTeamHours([rota], new Date(`${next(0)}T11:00:00+05:30`))).toMatch(/Mon/)
    expect(outsideTeamHours([rota], new Date(`${next(6)}T15:00:00+05:30`))).toMatch(/Mon/)
  })

  it('a time inside somebody\'s shift is fine, and no hours set means any time', () => {
    expect(outsideTeamHours([rota], new Date(`${next(1)}T10:00:00+05:30`))).toBeNull()
    expect(outsideTeamHours([rota], new Date(`${next(6)}T12:00:00+05:30`))).toBeNull()
    expect(outsideTeamHours([], new Date(`${next(0)}T23:00:00+05:30`))).toBeNull()
  })

  // Review: a member on leave (every day off) must not block every call back.
  it('a rota with no working day is ignored', () => {
    const leave = { timezone: 'Asia/Kolkata', week: Object.fromEntries(Object.keys(DEFAULT_WEEK).map((d) => [d, { mode: 'off', from: '09:00', to: '18:00' }])) }
    expect(outsideTeamHours([leave], new Date(`${next(1)}T10:00:00+05:30`))).toBeNull()
  })

  // Review: the hours told to the customer are everyone's, not one member's.
  it('says every member\'s hours, so a weekend shift is not reported as closed', () => {
    const weekend = { timezone: 'Asia/Kolkata', week: { ...DEFAULT_WEEK, mon: { mode: 'off', from: '09:00', to: '18:00' }, tue: { mode: 'off', from: '09:00', to: '18:00' }, wed: { mode: 'off', from: '09:00', to: '18:00' }, thu: { mode: 'off', from: '09:00', to: '18:00' }, fri: { mode: 'off', from: '09:00', to: '18:00' }, sat: { mode: 'full', from: '10:00', to: '16:00' }, sun: { mode: 'full', from: '10:00', to: '16:00' } } }
    const said = outsideTeamHours([rota, weekend], new Date(`${next(0)}T20:00:00+05:30`))
    expect(said).toMatch(/Mon/)
    expect(said).toMatch(/Sun 10:00 AM/)
  })

  it('names the zone when a member works in another one', () => {
    const dubai = { timezone: 'Asia/Dubai', week: DEFAULT_WEEK }
    expect(outsideTeamHours([dubai], new Date(`${next(1)}T09:30:00+05:30`), 'Asia/Kolkata')).toMatch(/Dubai/)
  })

  it('while the team is at work, the assistant is told to ask for a time inside the hours', () => {
    const block = teamHoursPromptBlock(teamHoursFrom([rota], new Date(`${next(1)}T10:56:00+05:30`)))
    expect(block).toContain('The team is at work now')
    expect(block).toMatch(/ask for a time inside (?:these|the) working hours/i)
  })

  it('schedule_callback books nothing at 10 pm and says the hours', async () => {
    const out = (await runCustomerTool('schedule_callback', { date: next(1), time: '22:00', note: 'call me at night' }, ctx)) as { scheduled?: boolean; note?: string }
    expect(out.scheduled).toBe(false)
    expect(out.note).toMatch(/outside the team's working hours/)
    expect(db.created).toBe(0)
  })

  it('schedule_callback books nothing on a Sunday', async () => {
    const out = (await runCustomerTool('schedule_callback', { date: next(0), time: '11:00' }, ctx)) as { scheduled?: boolean; note?: string }
    expect(out.scheduled).toBe(false)
    expect(db.created).toBe(0)
  })

  it('reschedule_callback refuses a time outside the hours too', async () => {
    const out = (await runCustomerTool('reschedule_callback', { date: next(1), time: '21:30' }, ctx)) as { moved?: boolean; note?: string }
    expect(out.moved).toBe(false)
    expect(out.note).toMatch(/outside the team's working hours/)
  })
})
