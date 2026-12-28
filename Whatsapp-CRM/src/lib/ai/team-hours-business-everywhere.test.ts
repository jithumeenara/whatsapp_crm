/**
 * Review of the business-hours fallback (28 Dec 2026): when no member has
 * working hours, the assistant was told the business's hours ("nobody is
 * working now") but the handover line, the agent offer and the call-back
 * buttons still read the members' hours only, so at 10 pm the customer was
 * told "nobody is in" and then "connecting you with a team member". Every
 * path must use the same hours.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ rotas: [] as unknown[], business: null as unknown }))
vi.mock('@/lib/db', () => ({
  prisma: { profile: { findMany: async () => db.rotas.map((r) => ({ working_hours: r })) } },
}))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: async () => ({}) }))
vi.mock('@/lib/ai/customer-hours-store', () => ({ customerHoursFor: async () => db.business }))

import { DEFAULT_WEEK } from '@/lib/agents/working-hours'
import { effectiveTeamHours, promptTeamHours } from './team-hours'
import { loadAccountHours } from '@/lib/agents/ask-callback'

const business = { timezone: 'Asia/Kolkata', week: DEFAULT_WEEK }
const allOff = {
  timezone: 'Asia/Kolkata',
  week: Object.fromEntries(Object.keys(DEFAULT_WEEK).map((d) => [d, { mode: 'off' }])),
}

/** The next Monday (India), at least 2 days out, at this time. */
function monday(hhmm: string): Date {
  const d = new Date(Date.now() + 2 * 86_400_000)
  while (new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getDay() !== 1) d.setTime(d.getTime() + 86_400_000)
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d)
  return new Date(`${day}T${hhmm}:00+05:30`)
}

beforeEach(() => {
  db.rotas = [null, null]
  db.business = null
})

describe('one set of hours for every path', () => {
  it('handovers see the business hours when no member has any', async () => {
    db.business = business
    const team = await effectiveTeamHours('acc', monday('22:00'))
    expect(team.open).toBe(false)
    expect(team.hours).toMatch(/Mon/)
  })

  it('members\' hours still win', async () => {
    db.business = business
    db.rotas = [{ timezone: 'Asia/Kolkata', week: { ...DEFAULT_WEEK, mon: { mode: 'full', from: '18:00', to: '23:00' } } }]
    expect((await effectiveTeamHours('acc', monday('22:00'))).open).toBe(true)
  })

  it('neither set: open, as before', async () => {
    expect(await effectiveTeamHours('acc', monday('23:00'))).toEqual({ open: true, hours: null, back: null })
  })

  it('a team whose only rota has no working day falls back to the business hours', () => {
    const team = promptTeamHours({ open: false, hours: 'No working days', back: null }, business, monday('22:00'))
    expect(team.hours).toMatch(/Mon/)
    expect(team.back).not.toBeNull()
  })

  it('call-back buttons use the business hours when no member has any', async () => {
    db.business = business
    expect((await loadAccountHours('acc'))?.timezone).toBe('Asia/Kolkata')
    db.rotas = [allOff]
    expect(await loadAccountHours('acc')).toEqual(business)
  })

  it('the handover line and the agent offer read the same hours', () => {
    const src = (f: string) => readFileSync(join(__dirname, f), 'utf8')
    expect(src('team-hours.ts')).toMatch(/const team = await effectiveTeamHours\(args\.accountId, now\)/)
    expect(src('handover-consent.ts')).toMatch(/await effectiveTeamHours\(accountId, now\)/)
  })
})
