/**
 * Has a row in a schedule table already ended?
 *
 * One rule, shared by everything that offers a table's rows as choices:
 * the assistant's registration options, the public web form's dropdowns
 * and filter lists, and the photo registration flow. It was written after
 * the assistant, on 21 December, offered a batch that ran 14–18 December
 * (owner, ACSTI chat 2026-12-21), and reworked after the security review
 * the same day.
 *
 * - Only date columns whose names say "schedule" decide anything (Date
 *   from / Date to / Start / End / Batch / Session / Valid till / Expiry
 *   …). Any other name — Date of birth, Joined on, Available from, a
 *   Malayalam heading — decides nothing. A misread can then only ever
 *   offer a row, never hide one, which matters for every business: a
 *   hospital's doctors or a shop's products must never vanish because of
 *   some unrelated date column.
 * - A row has ended when it has at least one readable schedule date and
 *   every one of them is before today. "Ends today" is still open, and a
 *   row with no dates is always open.
 * - Today is the business's today (AGENTS.md rule 10), and a stored value
 *   carrying a time zone is read on the business's calendar.
 */

/** Names that mean "when this runs". Only paired phrases: a bare
 *  "till", "ends" or "Date" is just as often a leave, an offer or a
 *  contract (security re-review 2026-12-21). */
const SCHEDULE_NAME =
  /\b(date (from|to|till|until)|(from|to|start|starting|end|ending|closing|last|batch|session|exam|class|course|programme|program|training) date|start(s|ing)? on|batch|session|valid (till|until|upto|to)|expir\w*|expires? on|deadline)\b/

/** Names that are a person's or a record's own date, never a schedule,
 *  even when a schedule word also appears ("Start date of employment"
 *  stays a risk the owner can rename; these never count). */
const NOT_SCHEDULE = /\b(birth|born|dob|joined|joining|hired|created|added|updated|modified|registered|signed up|issued|purchased|bought|manufactured|mfg|paid|received|listed|visit(ed)?|qualified|leave|offer|discount|warranty|guarantee|contract|subscription|insurance|policy|licen[cs]e|membership|employment)\b/

function normaliseName(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** The keys of a table's date columns that are a schedule. */
export function scheduleDateKeys(
  fields: ReadonlyArray<{ field_key: string; label: string; field_type: string }>,
): string[] {
  return fields
    .filter((f) => f.field_type === 'date' || f.field_type === 'datetime')
    .filter((f) => {
      // Label and key together: a Malayalam heading normalises to
      // nothing, and its key (date_to) still says what it is.
      const name = normaliseName(`${f.label} ${f.field_key}`)
      return (name === 'date' || SCHEDULE_NAME.test(name)) && !NOT_SCHEDULE.test(name)
    })
    .map((f) => f.field_key)
}

function validYmd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** Today's date where the business is, as yyyy-mm-dd. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

/**
 * A stored value as yyyy-mm-dd on the business's calendar, or null for
 * anything that is not clearly a real date (which then decides nothing).
 * Day-first (dd/mm/yyyy) is assumed for slashed dates, as in India; a
 * month above 12 is refused rather than guessed.
 */
export function dateInZone(value: unknown, timeZone: string): string | null {
  const text = value === undefined || value === null ? '' : String(value).trim()
  if (!text) return null
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (m) {
    const plain = validYmd(Number(m[1]), Number(m[2]), Number(m[3]))
    if (!plain) return null
    if (!m[6]) return plain
    const at = new Date(text)
    return Number.isNaN(at.getTime()) ? null : todayIn(timeZone, at)
  }
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text)
  if (m) return validYmd(Number(m[3]), Number(m[2]), Number(m[1]))
  return null
}

/** Whether a row has ended: every readable schedule date before today. */
export function rowEnded(
  data: Record<string, unknown>,
  keys: readonly string[],
  today: string,
  timeZone: string,
): boolean {
  if (keys.length === 0) return false
  const dates = keys.map((k) => dateInZone(data[k], timeZone)).filter((d): d is string => d !== null)
  return dates.length > 0 && dates.every((d) => d < today)
}
