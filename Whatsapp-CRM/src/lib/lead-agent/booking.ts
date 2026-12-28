/**
 * Step 7d-1: a customer who asked to visit or book and is waiting for a
 * person gets a reply DRAFT with free times from the business's Google
 * Calendar. Code picks and writes the times; the model never writes one.
 * The reply always waits for a staff Approve, in every mode. When the
 * customer picks a time, staff (or the customer assistant, where it runs)
 * book it; bookAppointment checks it is still free.
 */
export interface OfferedSlot { start: string; label: string }

export const MAX_SLOTS = 3
/** The first offered time is at least this far ahead (the customer needs time to answer). */
export const FIRST_SLOT_MIN_HOURS = 3
/** Approving an unchanged message whose earliest time is closer than this is refused. */
export const SLOT_MARGIN_MINUTES = 60
export const SLOTS_PASSED_TEXT = 'One of the times in this message is about to pass or has passed. Edit the times in the message, or reject it.'
export const BOOKING_REPLY_WHY = 'The customer asked to visit or book and is waiting for a reply, so free times from your calendar are offered.'
/** The once-a-day marker (not shown on the card) so a waiting lead is read for booking at most once a day. */
export const BOOKING_CHECK_ACTION = 'booking_check'

/** The offered slots recorded in a draft's payload (only well-formed ones). */
export function offeredSlots(payload: unknown): OfferedSlot[] {
  const raw = (payload as { booking_slots?: unknown } | null)?.booking_slots
  if (!Array.isArray(raw)) return []
  return raw.filter((s): s is OfferedSlot => !!s && typeof (s as OfferedSlot).start === 'string' && typeof (s as OfferedSlot).label === 'string')
}

/** True when the draft offers times and one of them starts within `marginMinutes` (or is unreadable). */
export function slotTooSoon(payload: unknown, marginMinutes: number, now = Date.now()): boolean {
  const raw = (payload as { booking_slots?: unknown } | null)?.booking_slots
  if (raw === undefined || raw === null) return false
  const slots = offeredSlots(payload)
  if (!Array.isArray(raw) || slots.length !== raw.length) return true
  return slots.some((s) => {
    const t = Date.parse(s.start)
    return !Number.isFinite(t) || t < now + marginMinutes * 60_000
  })
}

function dayKey(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
  } catch {
    return iso.slice(0, 10)
  }
}

/**
 * Up to MAX_SLOTS free times, the first at least FIRST_SLOT_MIN_HOURS ahead, one per day
 * (the business's day) so the customer has a real choice; filled with the next free
 * times when there are fewer days.
 */
export function pickSpread(free: OfferedSlot[], timeZone: string, now = Date.now()): OfferedSlot[] {
  const ahead = free
    .filter((s) => Number.isFinite(Date.parse(s.start)) && Date.parse(s.start) >= now + FIRST_SLOT_MIN_HOURS * 3600_000)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
  const out: OfferedSlot[] = []
  const days = new Set<string>()
  for (const s of ahead) {
    const k = dayKey(s.start, timeZone)
    if (days.has(k)) continue
    days.add(k)
    out.push(s)
    if (out.length === MAX_SLOTS) return out
  }
  for (const s of ahead) {
    if (out.length === MAX_SLOTS) break
    if (!out.includes(s)) out.push(s)
  }
  return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
}

/** "India Standard Time", "Gulf Standard Time"… (falls back to the zone id). */
export function zoneName(timeZone: string, at = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'long' }).formatToParts(at).find((p) => p.type === 'timeZoneName')
    return part?.value || timeZone
  } catch {
    return timeZone
  }
}

/** The draft with the times listed under it, numbered. Labels already carry the zone name. */
export function withSlots(draft: string, slots: OfferedSlot[]): string {
  if (slots.length === 0) return draft
  return `${draft}\n\n${slots.map((s, i) => `${i + 1}. ${s.label}`).join('\n')}`
}
