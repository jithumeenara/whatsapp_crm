/**
 * Lead AI step 7b: "May be fake".
 *
 * Plain rules, no AI, the same for every industry (owner, 2026-12-27):
 * - a number that cannot be real: too short or too long, all one digit,
 *   a run like 12345678 / 98765432, or one pair over and over (12121212);
 * - a test name ("test", "asdf", "fake", "xyz"...) or a throwaway email
 *   (mailinator, yopmail...), or an email that is not an email;
 * - the same person coming in as a new lead again and again in one day
 *   (counted per person on the number, so a family booking several people
 *   is not a burst; only the leads before this one count, so the first is
 *   never flagged).
 * "Not on WhatsApp" is not a reason: a landline or walk-in is often real.
 *
 * A flagged lead is not assigned or followed up by Lead AI and goes to the
 * bottom of the pool. A person's "Not fake" clears it for good. Nothing is
 * deleted or closed (migration 248, lead_fake_flags).
 *
 * Loaded by server.ts through the sweep: no next/server in this graph.
 */
import { prisma } from '@/lib/db'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

const DAY = 86_400_000
/** This many leads for one person within a day is a burst, not interest. */
export const REPEATS_IN_A_DAY = 3

const TEST_NAMES = new Set([
  'test', 'testing', 'tester', 'asdf', 'asd', 'qwerty', 'abc', 'abcd', 'xyz', 'xxx', 'fake', 'dummy', 'sample', 'demo',
  'na', 'n/a', 'none', 'nil', 'null', 'no name', 'noname', 'aaa', 'zzz',
])
const THROWAWAY_DOMAINS = new Set([
  'mailinator.com', 'yopmail.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', '10minutemail.com',
  'tempmail.com', 'temp-mail.org', 'tempmail.net', 'throwawaymail.com', 'trashmail.com', 'getnada.com', 'maildrop.cc',
  'dispostable.com', 'fakeinbox.com', 'mailnesia.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'tempail.com',
])
const TEST_EMAIL_LOCAL = /^(test|testing|asdf|qwerty|fake|dummy|noreply|no-reply)\d*$/i

export const REASON = {
  number: 'The phone number cannot be a real number.',
  name: 'The name looks like a test.',
  email: 'The email looks like a test or a throwaway address.',
  repeats: (n: number) => `Came in as a new lead ${n} times in one day.`,
} as const

/** The subscriber part looks made up: one digit, a run up or down, or one pair repeated. */
function madeUpDigits(d: string): boolean {
  const tail = d.slice(-8)
  if (tail.length < 8) return false
  if (/^(\d)\1+$/.test(tail)) return true
  const up = '0123456789012345'
  const down = '9876543210987654'
  if (up.includes(tail) || down.includes(tail)) return true
  if (/^(\d\d)\1+$/.test(tail)) return true
  return false
}

/** Why this lead may be fake (empty = it looks real). Pure: the tests drive it directly. */
export function fakeReasons(a: {
  phone: string | null | undefined
  name: string | null | undefined
  email: string | null | undefined
  leadsToday: number
}): string[] {
  const out: string[] = []
  const phone = (a.phone ?? '').trim()
  // Only a number is checked as a number: Instagram, website and email people are stored as "ig:…", "email:…".
  if (phone && /^\+?[\d\s\-().]+$/.test(phone)) {
    const d = normalizePhone(phone)
    if (d.length < 7 || d.length > 15 || madeUpDigits(d)) out.push(REASON.number)
  }
  const name = (a.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (name && (TEST_NAMES.has(name) || /^(test|fake|dummy)[\s\d._-]*$/.test(name) || /^(.)\1{3,}$/.test(name))) out.push(REASON.name)

  const fromPhone = phone.toLowerCase().startsWith('email:') ? phone.slice(6) : ''
  // Only the first address, when a field holds several.
  const email = (((a.email ?? '').trim() || fromPhone).split(/[\s,;]+/)[0] ?? '').toLowerCase()
  if (email) {
    const at = email.lastIndexOf('@')
    const local = at > 0 ? email.slice(0, at) : ''
    const domain = at > 0 ? email.slice(at + 1) : ''
    const shaped = at > 0 && /^[^\s@]+$/.test(local) && /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u.test(domain)
    if (!shaped || THROWAWAY_DOMAINS.has(domain) || TEST_EMAIL_LOCAL.test(local) || /^(test|example)\.(com|org|net)$/.test(domain)) out.push(REASON.email)
  }
  if (a.leadsToday >= REPEATS_IN_A_DAY) out.push(REASON.repeats(a.leadsToday))
  return out
}

/**
 * The contact's own details, and how many leads this same person (same
 * person on the number, or none) came in as in the day up to this lead,
 * this one included. Hidden and AI-suggested leads do not count.
 */
export async function loadFakeInput(accountId: string, leadId: string): Promise<{ phone: string | null; name: string | null; email: string | null; leadsToday: number }> {
  const none = { phone: null, name: null, email: null, leadsToday: 0 }
  const lead = await prisma.lead.findFirst({ where: { id: leadId, account_id: accountId }, select: { contact_id: true, person_id: true, created_at: true } })
  if (!lead?.contact_id) return none
  const [contact, leadsToday] = await Promise.all([
    prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: accountId }, select: { phone: true, name: true, email: true } }),
    prisma.lead.count({
      where: {
        account_id: accountId, contact_id: lead.contact_id, person_id: lead.person_id,
        is_hidden: false, ai_suggested: false,
        // lt +1 ms: the database keeps microseconds, a JS date only milliseconds, so this lead itself is counted.
        created_at: { gte: new Date(lead.created_at.getTime() - DAY), lt: new Date(lead.created_at.getTime() + 1) },
      },
    }),
  ])
  return { phone: contact?.phone ?? null, name: contact?.name ?? null, email: contact?.email ?? null, leadsToday }
}

/**
 * Saves the outcome of a check and says whether the lead is flagged now.
 * A lead a person cleared is never flagged again. A lead whose details now
 * look real (corrected by staff) loses its flag. Never throws: a failure
 * counts as not flagged, so a lead is never held back by a database hiccup.
 */
export async function recordFakeCheck(accountId: string, leadId: string, reasons: string[], now: Date): Promise<boolean> {
  try {
    const row = await prisma.leadFakeFlag.findFirst({ where: { lead_id: leadId, account_id: accountId }, select: { cleared_at: true, flagged_at: true, reasons: true } })
    if (row?.cleared_at) return false
    if (reasons.length === 0) {
      if (row?.flagged_at) {
        await prisma.leadFakeFlag.updateMany({ where: { lead_id: leadId, account_id: accountId, cleared_at: null }, data: { reasons: [], flagged_at: null } })
      }
      return false
    }
    const list = reasons.slice(0, 10)
    if (!row) {
      await prisma.leadFakeFlag.create({ data: { lead_id: leadId, account_id: accountId, reasons: list, flagged_at: now } }).catch(async (err) => {
        // Two rounds at once: the other one made it. Take the row as it is now.
        if ((err as { code?: string })?.code !== 'P2002') throw err
      })
      return true
    }
    const same = row.flagged_at && row.reasons.length === list.length && row.reasons.every((r, i) => r === list[i])
    if (!same) {
      await prisma.leadFakeFlag.updateMany({ where: { lead_id: leadId, account_id: accountId, cleared_at: null }, data: { reasons: list, flagged_at: row.flagged_at ?? now } })
    }
    return true
  } catch (err) {
    console.error('[lead-agent] fake check could not be saved:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * Which of these leads are flagged now, so other Lead AI steps (going-quiet
 * alerts, stuck-lead questions, customer promise follow-ups) leave them alone.
 * Never throws: on a failure nothing counts as flagged, as before step 7b.
 */
export async function flaggedAmong(accountId: string, leadIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(leadIds.filter(Boolean))]
  if (ids.length === 0) return new Set()
  try {
    const rows = await prisma.leadFakeFlag.findMany({ where: { account_id: accountId, lead_id: { in: ids }, flagged_at: { not: null } }, select: { lead_id: true } })
    return new Set(rows.map((r) => r.lead_id))
  } catch (err) {
    console.error('[lead-agent] fake flags not read:', err instanceof Error ? err.message : err)
    return new Set()
  }
}

/** A person says the lead is real: the flag is cleared for good. Conditional, so twice is once. */
export async function clearFakeFlag(accountId: string, leadId: string, userId: string, now: Date): Promise<boolean> {
  const r = await prisma.leadFakeFlag.updateMany({
    where: { lead_id: leadId, account_id: accountId, cleared_at: null },
    data: { cleared_at: now, cleared_by: userId, flagged_at: null, reasons: [] },
  })
  return r.count > 0
}
