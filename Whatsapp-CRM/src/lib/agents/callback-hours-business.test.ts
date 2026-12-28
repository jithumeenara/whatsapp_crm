/**
 * Owner, 28 Dec 2026 (SP Fort live test): no member had saved working hours,
 * so "call me at 10 pm tonight" was booked. When nobody on the team has
 * hours, the business's own hours (Settings → AI → when the business sees
 * customers) decide instead; with neither set, any time is still fine.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ rotas: [] as unknown[], business: null as unknown }))
vi.mock('@/lib/db', () => ({
  prisma: { profile: { findMany: async () => db.rotas.map((r) => ({ working_hours: r })) } },
}))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: async () => ({}) }))
vi.mock('@/lib/ai/customer-hours-store', () => ({ customerHoursFor: async () => db.business }))

import { DEFAULT_WEEK } from './working-hours'
import { callbackOutsideHours } from './callback-hours'

const business = { timezone: 'Asia/Kolkata', week: DEFAULT_WEEK }

/** The next date (India) with this weekday (0 = Sunday), at least 2 days out. */
function next(weekday: number): string {
  const d = new Date(Date.now() + 2 * 86_400_000)
  while (new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getDay() !== weekday) d.setTime(d.getTime() + 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d)
}
const at = (weekday: number, hhmm: string) => new Date(`${next(weekday)}T${hhmm}:00+05:30`)

beforeEach(() => {
  db.rotas = [null, null, null]
  db.business = null
})

describe('business hours when no member has hours', () => {
  it('refuses 10 pm when only the business hours are set', async () => {
    db.business = business
    expect(await callbackOutsideHours('acc', at(1, '22:00'), 'Asia/Kolkata')).toMatch(/Mon/)
  })

  it('takes a time inside the business hours', async () => {
    db.business = business
    expect(await callbackOutsideHours('acc', at(1, '10:00'), 'Asia/Kolkata')).toBeNull()
  })

  it('members\' hours win over the business hours', async () => {
    db.business = business
    db.rotas = [{ timezone: 'Asia/Kolkata', week: { ...DEFAULT_WEEK, mon: { mode: 'full', from: '18:00', to: '23:00' } } }]
    expect(await callbackOutsideHours('acc', at(1, '22:00'), 'Asia/Kolkata')).toBeNull()
  })

  it('neither set: any time is fine, as before', async () => {
    expect(await callbackOutsideHours('acc', at(0, '23:00'), 'Asia/Kolkata')).toBeNull()
  })
})

describe('the assistant is told the business hours when the team has none', async () => {
  const { promptTeamHours } = await import('@/lib/ai/team-hours')
  it('uses the business hours for the prompt', () => {
    const team = promptTeamHours({ open: true, hours: null, back: null }, business, at(1, '22:00'))
    expect(team.hours).toMatch(/Mon/)
    expect(team.open).toBe(false)
  })
  it('keeps the team when it has hours', () => {
    const team = { open: true, hours: 'Mon–Fri 9:00 AM–6:00 PM', back: null }
    expect(promptTeamHours(team, business, at(1, '22:00'))).toBe(team)
  })
  it('neither: unchanged', () => {
    const team = { open: true, hours: null, back: null }
    expect(promptTeamHours(team, null, at(1, '22:00'))).toBe(team)
  })
})
