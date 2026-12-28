/**
 * A call back is only booked when somebody can ring then (owner,
 * 2026-12-28): the time must fall inside at least one reply-capable
 * member's working hours (Settings → Members). Nobody has hours set: the
 * business's own customer hours decide; neither set, any time is fine. Kept apart from team-hours.ts so the assistant's tools do
 * not load the sending code.
 */
import { prisma } from '@/lib/db'
import { customerHoursFor } from '@/lib/ai/customer-hours-store'
import { DAY_KEYS, isOnShift, parseWorkingHours, summariseWeek, type WorkingHours } from './working-hours'

/** Who can reply to a customer (same list as team-hours.ts). */
const REPLY_CAPABLE = ['owner', 'supervisor', 'admin', 'agent']

/** Rotas with at least one working day. */
export function usableRotas(rotaValues: unknown[]): WorkingHours[] {
  return rotaValues
    .map((v) => parseWorkingHours(v))
    .filter((r): r is WorkingHours => r !== null && DAY_KEYS.some((d) => r.week[d].mode !== 'off'))
}

/** One rota's week, with its zone when that differs from the business's. */
function weekOf(r: WorkingHours, businessZone?: string): string {
  const zone = businessZone && r.timezone !== businessZone ? ` (${(r.timezone.split('/').pop() ?? r.timezone).replace(/_/g, ' ')} time)` : ''
  return `${summariseWeek(r)}${zone}`
}

/**
 * The team's hours when `at` is outside every member's shift; else null.
 * A rota with no working day (someone on leave) is left out, or it would
 * block every call back; the hours said are everyone's, so a weekend shift
 * is not reported as closed (review). Pure.
 */
export function outsideTeamHours(rotaValues: unknown[], at: Date, businessZone?: string): string | null {
  const rotas = usableRotas(rotaValues)
  if (rotas.length === 0 || rotas.some((r) => isOnShift(r, at))) return null
  return [...new Set(rotas.map((r) => weekOf(r, businessZone)))].sort().join('; ')
}

/** outsideTeamHours for this account. Never throws: unreadable hours never block a call back. */
export async function callbackOutsideHours(accountId: string, at: Date, businessZone?: string): Promise<string | null> {
  try {
    const profiles = await prisma.profile.findMany({
      where: { account_id: accountId, account_role: { in: REPLY_CAPABLE as never } },
      select: { working_hours: true },
    })
    const rotas = Array.isArray(profiles) ? profiles.map((p) => p.working_hours) : []
    // Nobody on the team has hours: the business's own hours decide
    // (owner, 2026-12-28); neither set, any time is fine.
    const fromTeam = usableRotas(rotas)
    if (fromTeam.length > 0) return outsideTeamHours(fromTeam, at, businessZone)
    const business = await customerHoursFor(accountId).catch(() => null)
    return business ? outsideTeamHours([business], at, businessZone) : null
  } catch (err) {
    console.error('[callback-hours] could not read working hours:', err instanceof Error ? err.message : err)
    return null
  }
}

/** What schedule/reschedule_callback say when the time is outside the hours. */
export const outsideHoursNote = (hours: string) =>
  `That time is outside the team's working hours (${hours}), so nobody could ring then. Nothing was booked. Tell the customer the working hours and ask for a time inside them.`
