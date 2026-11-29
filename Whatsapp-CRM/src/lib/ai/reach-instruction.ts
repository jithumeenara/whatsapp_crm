/**
 * Customers the team cannot call yet: a website visitor, or someone on
 * Instagram or Messenger (Meta gives no phone there). Until they share a
 * number, registrations/bookings are withheld (customer-tools `anonymous`)
 * and the assistant is told how to get one.
 *
 * Instagram/Messenger (owner's decision, 2026-11-29): when the customer
 * shows real interest, answer, then ask ONCE for their WhatsApp number and
 * offer a link to continue on the business's WhatsApp. A typed number goes
 * to alternate_phone (update-field.ts) — it never merges contacts, so
 * nobody can claim another person's records by typing their number.
 */

import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api'

const SOCIAL_LABEL: Record<string, string> = { instagram: 'Instagram', facebook: 'Messenger' }

/** Channels where a customer can be anonymous (no number on file). */
export function asksForNumber(channel: string | null | undefined): boolean {
  return channel === 'website' || channel === 'instagram' || channel === 'facebook'
}

export function isSocialChannel(channel: string | null | undefined): boolean {
  return channel === 'instagram' || channel === 'facebook'
}

export const WEBSITE_VISITOR_INSTRUCTION = [
  'WEBSITE VISITOR:',
  '- This customer is chatting from the website and has not given a phone number yet.',
  '- Answer their questions normally. Only when they ask for something to be done for them that needs a way to reach them, ask for their name and WhatsApp number (with country code) and save them with save_my_details.',
  '- This note does not say what the business offers. Offer and promise only what the business profile and knowledge above say it does — never a service because a tool or this note mentions it.',
  '- Once saved, carry on with what they asked. Never ask for the number again after it is saved.',
].join('\n')

export function socialReachInstruction(channel: string, whatsappLink: string | null): string {
  const where = SOCIAL_LABEL[channel] ?? 'social media'
  return [
    `${where.toUpperCase()} CUSTOMER WITHOUT A NUMBER:`,
    `- This customer is messaging on ${where}. The team has no phone number for them, so nobody can call them back yet.`,
    '- Always answer their question first, from the knowledge above.',
    '- When they show real interest — fees or prices, an appointment or booking, admission, course or training details, or something they want done for them — then, after answering, ask once for their WhatsApp number with country code so the team can follow up.' +
      (whatsappLink ? ` In the same message, offer this link to continue on WhatsApp instead: ${whatsappLink}` : ''),
    '- Save a number they give with save_my_details (with their name if they gave it).',
    '- Ask at most once in this conversation. If you already asked, or they decline or ignore it, do not ask again — keep helping.',
    '- Never ask for the number again after it is saved. Never ask just for chit-chat or a greeting.',
    '- This note does not say what the business offers. Offer and promise only what the business profile and knowledge above say it does.',
  ].join('\n')
}

export function anonymousInstruction(channel: string | null | undefined, whatsappLink: string | null): string {
  return isSocialChannel(channel) ? socialReachInstruction(channel as string, whatsappLink) : WEBSITE_VISITOR_INSTRUCTION
}

// ── The business's WhatsApp link ───────────────────────────────────

const LINK_TTL_MS = 6 * 60 * 60_000
/** A failed read is retried soon — not left without a link for hours. */
const FAIL_TTL_MS = 5 * 60_000
/** The customer is waiting on this reply; never hold it for Meta. */
const META_TIMEOUT_MS = 3_000
const linkCache = new Map<string, { at: number; link: string | null; ttl: number }>()

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

/** wa.me link to the account's default connected WhatsApp number, or null.
 *  Read from Meta (the CRM stores only Meta's number id), cached 6 h. */
export async function businessWhatsAppLink(accountId: string, now: number = Date.now()): Promise<string | null> {
  const hit = linkCache.get(accountId)
  if (hit && now - hit.at < hit.ttl) return hit.link
  let link: string | null = null
  let failed = false
  try {
    const config = await prisma.whatsAppConfig.findFirst({
      where: { account_id: accountId, status: 'connected' },
      orderBy: [{ is_default: 'desc' }, { created_at: 'asc' }],
      select: { phone_number_id: true, access_token: true },
    })
    if (config) {
      const info = await withTimeout(
        verifyPhoneNumber({ phoneNumberId: config.phone_number_id, accessToken: decrypt(config.access_token) }),
        META_TIMEOUT_MS,
      )
      const digits = String(info?.display_phone_number ?? '').replace(/\D/g, '')
      if (digits.length >= 8 && digits.length <= 15) link = `https://wa.me/${digits}`
    }
  } catch (err) {
    failed = true
    console.error('[reach] could not read the business WhatsApp number:', err instanceof Error ? err.message : err)
  }
  linkCache.set(accountId, { at: now, link, ttl: failed ? FAIL_TTL_MS : LINK_TTL_MS })
  return link
}

/** Tests only. */
export function clearWhatsAppLinkCache(): void {
  linkCache.clear()
}
