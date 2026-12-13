/**
 * The business's own phone numbers and e-mail addresses, for the "is this
 * personal?" check: a reception number in an answer is the business's own
 * knowledge, not a customer's data. Account-scoped; read from the sender
 * address of the e-mail channel and from the account's own customer-facing
 * text entries (written by the business). Documents and websites are not
 * used: they may hold staff or enquiry lists, and so is any entry that
 * looks like a contact list. A failure gives an empty list, so the check
 * only gets stricter. No next/server import.
 */
import { prisma } from '@/lib/db'
import { looksLikeContactList } from '@/lib/data-store/people-tables'
import { extractEmails, phoneNumbersIn, type OwnContacts } from './mask'

export async function loadOwnContacts(accountId: string): Promise<OwnContacts> {
  const phones = new Set<string>()
  const emails = new Set<string>()
  try {
    const cfg = await prisma.emailConfig.findUnique({ where: { account_id: accountId }, select: { from_email: true } })
    for (const e of extractEmails(cfg?.from_email ?? '')) emails.add(e)
    const items = await prisma.aiKnowledgeItem.findMany({
      where: { account_id: accountId, audience: 'customer', kind: 'text', content: { not: null } },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { content: true },
      take: 40,
    })
    for (const i of items) {
      const content = i.content ?? ''
      if (looksLikeContactList(content)) continue
      for (const e of extractEmails(content)) emails.add(e)
      for (const p of phoneNumbersIn(content)) {
        const d = p.replace(/\D/g, '')
        if (d.length >= 8 && d.length <= 13) phones.add(d)
      }
    }
  } catch (err) {
    console.error('[own-contacts] could not read the business contact details:', err instanceof Error ? err.message : err)
  }
  return { phones: [...phones], emails: [...emails] }
}
