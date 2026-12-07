/**
 * Who will be asked, for the settings screen: owners and admins with an active, alert-enabled Admin Chat link on Telegram
 * or WhatsApp (and not the "reports" scope, which is promised no details). First names and channels only. No next/server imports.
 */
import { prisma } from '@/lib/db'

export interface RecipientView {
  name: string
  channels: Array<'telegram' | 'whatsapp'>
}

export async function decisionRecipients(accountId: string): Promise<RecipientView[]> {
  const members = await prisma.adminChatMember.findMany({
    where: { account_id: accountId, status: 'active', alerts_enabled: true, scope: { not: 'reports' }, channel: { in: ['telegram', 'whatsapp'] } },
    select: { user_id: true, channel: true },
  })
  if (members.length === 0) return []
  const people = await prisma.profile.findMany({
    where: { account_id: accountId, user_id: { in: [...new Set(members.map((m) => m.user_id))] }, account_role: { in: ['owner', 'admin'] } },
    select: { user_id: true, full_name: true },
  })
  const out: RecipientView[] = []
  for (const p of people) {
    const channels = [...new Set(members.filter((m) => m.user_id === p.user_id).map((m) => m.channel))].filter((c): c is 'telegram' | 'whatsapp' => c === 'telegram' || c === 'whatsapp')
    out.push({ name: (p.full_name ?? '').trim().split(/\s+/)[0] || 'Someone', channels })
  }
  return out
}
