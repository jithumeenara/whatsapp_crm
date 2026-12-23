/**
 * The statuses a lead can hold. One list for every route that sets one
 * (bulk change, single edit), so they cannot drift apart. The business's
 * own funnel stages (Settings → Reports) are separate: they are checked
 * against that business's list and map onto these.
 */
export const LEAD_STATUSES = [
  'new',
  'open',
  'call_not_connected',
  'visited',
  'appointment_fixed',
  'follow_up',
  'closed',
] as const

const LEAD_STATUS_SET: ReadonlySet<string> = new Set(LEAD_STATUSES)

export function isLeadStatus(value: unknown): value is (typeof LEAD_STATUSES)[number] {
  return typeof value === 'string' && LEAD_STATUS_SET.has(value)
}

/**
 * A status saved in a chatbot step (or sent by another system): the status
 * itself when it is a lead status, otherwise null - the caller then keeps
 * the lead's own status, or uses 'new' for a new lead.
 */
export function flowLeadStatus(value: unknown): (typeof LEAD_STATUSES)[number] | null {
  return isLeadStatus(value) ? value : null
}
