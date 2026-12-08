/**
 * "A customer wants a person" → the agent who owns that customer's lead.
 *
 * The handover alert goes to the owner's list as before; IN ADDITION the
 * member the lead is assigned to hears about it on their own Telegram and in
 * their bell, as an urgent alert. Looked up inside the account only. Never
 * throws: it runs on the tail of a handover that has already happened.
 */
import { prisma } from '@/lib/db'
import { hasMinRole, isAccountRole } from '@/lib/auth/roles'
import { notifyMember } from './notify-member'

const SIX_HOURS = 6 * 3_600_000

/**
 * True when the owner's Telegram list will already message this member about the handover (so a
 * second personal Telegram message would be a duplicate): their Telegram is one of the verified alert
 * numbers, or — with no numbers set — they are an active owner/admin Admin Chat member with alerts on
 * (or picked), Admin Chat is on, and "Alert staff on Telegram" is on. Any doubt answers false: the
 * member then gets their own message, never less than before.
 */
async function ownerListAlreadyReaches(accountId: string, userId: string): Promise<boolean> {
  try {
    const { telegramAlertsOn, telegramAlertMembers } = await import('@/lib/ai/telegram-alert-setting')
    if (!(await telegramAlertsOn(accountId))) return false
    const { verifiedAlertChats } = await import('@/lib/ai/telegram-alert-numbers')
    const numbers = await verifiedAlertChats(accountId)
    if (numbers.length > 0) {
      // When numbers are set, ONLY they get it.
      const link = await prisma.memberTelegramLink.findUnique({
        where: { account_id_user_id: { account_id: accountId, user_id: userId } },
        select: { telegram_chat_id: true, verified_at: true },
      })
      return Boolean(link?.verified_at && link.telegram_chat_id && numbers.includes(link.telegram_chat_id))
    }
    const settings = await prisma.adminChatSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
    if (!settings?.enabled) return false
    const chosen = await telegramAlertMembers(accountId)
    const member = await prisma.adminChatMember.findFirst({
      where: {
        account_id: accountId, user_id: userId, channel: 'telegram', status: 'active',
        telegram_id: { not: null }, verified_at: { not: null },
        ...(chosen.length > 0 ? { id: { in: chosen } } : { alerts_enabled: true }),
      },
      select: { id: true },
    })
    if (!member) return false
    const profile = await prisma.profile.findFirst({ where: { account_id: accountId, user_id: userId }, select: { account_role: true } })
    return Boolean(profile && isAccountRole(profile.account_role) && hasMinRole(profile.account_role, 'admin'))
  } catch {
    return false
  }
}

export async function notifyLeadOwnerOfHandover(a: {
  accountId: string
  conversationId: string
  who: string
  reason: string
  /** The owner list will message on Telegram for this handover. Left out = unknown: the agent gets their own message. */
  ownerListTelegram?: boolean
}): Promise<void> {
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { id: a.conversationId, account_id: a.accountId },
      select: { contact_id: true },
    })
    if (!conversation?.contact_id) return
    const lead = await prisma.lead.findFirst({
      where: { account_id: a.accountId, contact_id: conversation.contact_id, assigned_to: { not: null } },
      orderBy: { updated_at: 'desc' },
      select: { id: true, assigned_to: true },
    })
    if (!lead?.assigned_to) return
    // Already on the owner's Telegram list: they still get it in their bell, but not twice on Telegram.
    const skipTelegram = a.ownerListTelegram === true && (await ownerListAlreadyReaches(a.accountId, lead.assigned_to))
    await notifyMember({
      ...(skipTelegram ? { skipTelegram: true } : {}),
      accountId: a.accountId,
      userId: lead.assigned_to,
      kind: 'customer_wants_person',
      title: 'A customer needs a person',
      body: `${a.who} — ${a.reason}`,
      link: `/inbox?c=${a.conversationId}`,
      leadId: lead.id,
      conversationId: a.conversationId,
      urgent: true,
      // At most one per chat per six hours: a stuck assistant must not page the agent on every message.
      dedupeKey: `wants_person:${a.conversationId}:${Math.floor(Date.now() / SIX_HOURS)}`,
    })
  } catch (err) {
    console.error('[member-handoff] could not tell the lead owner:', err instanceof Error ? err.message : err)
  }
}
