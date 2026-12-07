/**
 * How long ago an alert came, for the bell. Recent ones read as "5 min ago";
 * from a day on, the day in the BUSINESS's time zone (the server sends
 * `date_label`, made with humanDate) so a phone set to another zone does not
 * show a different day. Pure: pass `now` to fix the clock in a test.
 */
export function whenLabel(createdAt: string, dateLabel: string | null | undefined, now: Date = new Date()): string {
  const ms = now.getTime() - new Date(createdAt).getTime()
  if (!Number.isFinite(ms)) return dateLabel ?? ''
  if (ms < 60_000) return 'Just now'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h ago`
  return dateLabel ?? ''
}
