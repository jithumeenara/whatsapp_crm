import { prisma } from '@/lib/db'

/**
 * Templates are approved per WhatsApp Business Account (WABA). With
 * several numbers on different WABAs, a template looked up by name alone
 * can be another WABA's row — the send then names a template Meta does
 * not have on that number, and fails.
 *
 * Rows saved before multi-number (waba_id NULL) still count everywhere;
 * another WABA's row never does.
 */

type Lookup = { accountId: string; name: string; language: string; wabaId: string | null | undefined }

export async function findTemplateForWaba({ accountId, name, language, wabaId }: Lookup) {
  const base = { account_id: accountId, name, language }
  if (!wabaId) return prisma.messageTemplate.findFirst({ where: base })
  return (
    (await prisma.messageTemplate.findFirst({ where: { ...base, waba_id: wabaId } })) ??
    (await prisma.messageTemplate.findFirst({ where: { ...base, waba_id: null } }))
  )
}

/**
 * True when this workspace knows the template, but only under OTHER
 * WABAs — sending it from this number would fail at Meta. A template not
 * stored here at all returns false: Meta decides, as before.
 */
export async function templateOnlyOnOtherWabas({ accountId, name, language, wabaId }: Lookup): Promise<boolean> {
  if (!wabaId) return false
  const rows = await prisma.messageTemplate.findMany({
    where: { account_id: accountId, name, language },
    select: { waba_id: true },
    take: 50,
  })
  if (rows.length === 0) return false
  return !rows.some((r) => r.waba_id === wabaId || r.waba_id === null)
}
