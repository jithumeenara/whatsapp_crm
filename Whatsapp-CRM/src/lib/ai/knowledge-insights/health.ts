/**
 * Pure rules for the Knowledge health panel: which entries were never
 * quoted, which are about to expire.
 */

export interface EntryLite {
  id: string
  name: string
  kind: string
  status: string
  created_at: Date
  effective_until: Date | null
}

export const UNUSED_DAYS = 30
export const EXPIRING_DAYS = 14

/** Kinds whose sources the AI is shown as knowledge (and so can be cited). */
const CITABLE_KINDS = new Set(['qa', 'document', 'text', 'website', 'sheet', 'database', 'chatbot'])

/**
 * Entries in use that no AI reply cited in the window. An entry younger
 * than the window is left out (it has not had its chance), as is anything
 * switched off.
 */
export function unusedEntries(entries: EntryLite[], citedIds: Set<string>, now: Date, days = UNUSED_DAYS): EntryLite[] {
  const cutoff = now.getTime() - days * 86_400_000
  return entries.filter(
    (e) =>
      CITABLE_KINDS.has(e.kind) &&
      e.status !== 'disabled' &&
      !citedIds.has(e.id) &&
      e.created_at.getTime() <= cutoff &&
      !(e.effective_until && e.effective_until.getTime() < now.getTime()),
  )
}

/** Entries whose end date falls within the next `days` days (and has not passed). */
export function expiringEntries(entries: EntryLite[], now: Date, days = EXPIRING_DAYS): EntryLite[] {
  const end = now.getTime() + days * 86_400_000
  return entries
    .filter((e) => e.status !== 'disabled' && e.effective_until && e.effective_until.getTime() >= now.getTime() && e.effective_until.getTime() <= end)
    .sort((a, b) => a.effective_until!.getTime() - b.effective_until!.getTime())
}
