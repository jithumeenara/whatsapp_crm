/**
 * The business's own phone numbers and e-mail addresses, for the "is this
 * personal?" check: a reception number in an answer is the business's own
 * knowledge, not a customer's data. Account-scoped; read from the sender
 * address of the e-mail channel and from the account's own customer-facing
 * knowledge (text, website and document entries, which the business wrote
 * or published). A failure gives an empty list, so the check only gets
 * stricter. No next/server import.
 */
import { prisma } from '@/lib/db'
import { asciiDigits, type OwnContacts } from './mask'

export async function loadOwnContacts(accountId: string): Promise<OwnContacts> {
  const phones = new Set<string>()
  const emails = new Set<string>()
  const scan = (raw: string | null | undefined) => {
    if (!raw) return
    const t = asciiDigits(raw)
    for (const m of t.match(/[^\s@]+@[^\s@]+\.[^\s@]+/g) ?? []) emails.add(m.toLowerCase())
    for (const m of t.match(/(?<![\w.])\+?\d[\d\s().-]{6,}\d(?![\w])/g) ?? []) {
      const d = m.replace(/\D/g, '')
      if (d.length >= 8 && d.length <= 13) phones.add(d)
    }
  }
  try {
    const cfg = await prisma.emailConfig.findUnique({ where: { account_id: accountId }, select: { from_email: true } })
    if (cfg?.from_email) emails.add(cfg.from_email.trim().toLowerCase())
    const items = await prisma.aiKnowledgeItem.findMany({
      where: { account_id: accountId, audience: 'customer', kind: { in: ['text', 'website', 'document'] }, content: { not: null } },
      select: { content: true },
      take: 40,
    })
    for (const i of items) scan(i.content)
  } catch (err) {
    console.error('[own-contacts] could not read the business contact details:', err instanceof Error ? err.message : err)
  }
  return { phones: [...phones], emails: [...emails] }
}
