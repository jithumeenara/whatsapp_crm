/**
 * A customer saying "no more promotions" — or "start again".
 *
 * Two ways in: Meta's own "Stop promotions" button (a user_preferences
 * webhook) and a message that is just STOP / START in one of several
 * languages (rules.ts optOutIntent). Either sets the contact's
 * opt_in_status, which every broadcast, follow-up and event send already
 * honours (sendable.ts, send-skip.ts). Conversations and replies to their
 * own questions are not affected — this is about campaigns.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export type OptOutSource = 'meta_stop_button' | 'stop_keyword' | 'manual' | 'staff' | 'merge' | 'api'

/** Returns true when the contact's state actually changed. */
export async function setMarketingConsent(args: {
  accountId: string
  contactId: string
  intent: 'stop' | 'start'
  source: OptOutSource
  at?: Date
}): Promise<boolean> {
  const at = args.at ?? new Date()
  if (args.intent === 'stop') {
    const r = await prisma.contact.updateMany({
      where: { id: args.contactId, account_id: args.accountId, opt_in_status: { not: 'opted_out' } },
      data: { opt_in_status: 'opted_out', opted_out_at: at, opt_in_source: args.source },
    })
    if (r.count > 0) await logConsent(args.accountId, args.contactId, 'opted_out', args.source, at)
    return r.count > 0
  }
  const r = await prisma.contact.updateMany({
    where: { id: args.contactId, account_id: args.accountId, opt_in_status: 'opted_out' },
    data: { opt_in_status: 'opted_in', opt_in_at: at, opted_out_at: null, opt_in_source: args.source },
  })
  if (r.count > 0) await logConsent(args.accountId, args.contactId, 'opted_in', args.source, at)
  return r.count > 0
}

/**
 * A team member sets a contact's consent by hand on the contact page (step 7c),
 * or an integration does through an API key ('api', no person's name).
 * Only agreeing or stopping: once known, consent never goes back to "unknown".
 * Conditional on the status the person saw (`from`), so a STOP that arrived
 * while the page was open is never undone by a save; twice is once.
 * Returns true when the contact's state actually changed.
 */
export async function staffSetConsent(args: {
  accountId: string
  contactId: string
  status: 'opted_in' | 'opted_out'
  from: string
  userId: string | null
  source?: 'staff' | 'api'
  at?: Date
}): Promise<boolean> {
  const at = args.at ?? new Date()
  const source = args.source ?? 'staff'
  const data =
    args.status === 'opted_out'
      ? { opt_in_status: 'opted_out', opted_out_at: at, opt_in_source: source }
      : { opt_in_status: 'opted_in', opt_in_at: at, opted_out_at: null, opt_in_source: source }
  try {
    // A unique-id update with extra conditions: no row matches (P2025) when the status moved on.
    await prisma.contact.update({ where: { id: args.contactId, account_id: args.accountId, opt_in_status: args.from }, data, select: { id: true } })
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') return false
    throw err
  }
  await logConsent(args.accountId, args.contactId, args.status, source, at, source === 'api' ? null : args.userId)
  return true
}

/**
 * Consent history (S8, migration 240): the contact row keeps only the
 * latest, so each change is also appended here — DPDP asks a business to
 * show when and how a person agreed or withdrew. Who changed it (step 7c,
 * migration 250) when a team member did. A server without the table still
 * changes the consent; only the history is missing.
 */
export async function logConsent(accountId: string, contactId: string, status: 'opted_in' | 'opted_out', source: OptOutSource, at: Date, changedBy?: string | null): Promise<void> {
  try {
    await prisma.$executeRaw(
      changedBy
        ? Prisma.sql`INSERT INTO contact_consent_events (account_id, contact_id, phone, status, source, at, changed_by)
                   SELECT ${accountId}::uuid, c.id, left(c.phone, 32), ${status}, ${source}, ${at}, ${changedBy}::uuid
                     FROM contacts c WHERE c.id = ${contactId}::uuid AND c.account_id = ${accountId}::uuid`
        : Prisma.sql`INSERT INTO contact_consent_events (account_id, contact_id, phone, status, source, at)
                   SELECT ${accountId}::uuid, c.id, left(c.phone, 32), ${status}, ${source}, ${at}
                     FROM contacts c WHERE c.id = ${contactId}::uuid AND c.account_id = ${accountId}::uuid`,
    )
  } catch (err) {
    console.error('[consent] history not written:', err instanceof Error ? err.message : err)
  }
}

export const CONSENT_REPLY: Record<'stop' | 'start', string> = {
  stop: 'You will not get offers or updates from us any more. You can still message us any time. Reply START to receive them again.',
  start: 'Welcome back — you will receive our offers and updates again. Reply STOP any time to stop them.',
}

/** Meta's "Stop promotions" / "Resume" button. Value shape:
 *  { user_preferences: [{ wa_id, category: 'marketing_messages', value: 'stop' | 'resume', timestamp }] } */
export interface MetaUserPreference {
  wa_id?: string
  category?: string
  value?: string
  timestamp?: string | number
}

export function preferenceIntent(p: MetaUserPreference): 'stop' | 'start' | null {
  if (p.category && p.category !== 'marketing_messages') return null
  if (p.value === 'stop') return 'stop'
  if (p.value === 'resume') return 'start'
  return null
}

/** Applies a user_preferences webhook for the number it came to. */
export async function applyMetaUserPreferences(phoneNumberId: string | undefined, prefs: MetaUserPreference[]): Promise<number> {
  if (!phoneNumberId || prefs.length === 0) return 0
  const configs = await prisma.whatsAppConfig.findMany({ where: { phone_number_id: phoneNumberId }, select: { account_id: true } })
  if (configs.length !== 1) {
    console.warn(`[opt-out] user_preferences for ${phoneNumberId}: ${configs.length} matching numbers, ignored`)
    return 0
  }
  const accountId = configs[0].account_id
  const { findExistingContact } = await import('@/lib/contacts/dedupe')
  let changed = 0
  for (const p of prefs) {
    const intent = preferenceIntent(p)
    if (!intent || !p.wa_id) continue
    const contact = await findExistingContact(accountId, p.wa_id)
    if (!contact) continue
    const ts = Number(p.timestamp)
    const at = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date()
    if (await setMarketingConsent({ accountId, contactId: contact.id, intent, source: 'meta_stop_button', at })) changed++
  }
  return changed
}
