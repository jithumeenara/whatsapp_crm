/**
 * The hand-over brief to the agent who was given a lead, on Telegram and
 * WhatsApp — only when that person linked Admin Chat (active, verified,
 * not a "reports" scope). Everyone else gets the push alone. The brief holds
 * the customer's first name and short masked lines, never a phone number.
 * Best effort: never throws. Every send goes through fetch, so APP_ENV=development stops it.
 */
import { prisma } from '@/lib/db'
import { alertLinks } from '@/lib/ai-agents/alerts'
import { withinServiceWindow } from '@/lib/admin-chat/brief-rules'
import { formatAlert } from '@/lib/alerts/format'
import { resolveWhatsAppConfig } from '@/lib/whatsapp/resolve-config'
import { decrypt } from '@/lib/whatsapp/encryption'
import { maskForLog } from '@/lib/whatsapp/phone-utils'
import { businessTimezone } from '@/lib/ai/human-date'
import { localNow } from '@/lib/admin-chat/rules'
import { datesOk, profilesFor } from './access'

export async function sendBriefToAgent(args: {
  accountId: string
  userId: string
  leadId: string
  conversationId: string | null
  customerName: string | null
  lines: string[]
  now: Date
}): Promise<void> {
  try {
    const linked = await prisma.adminChatMember.findMany({
      where: { account_id: args.accountId, user_id: args.userId, status: 'active', scope: { not: 'reports' }, channel: { in: ['telegram', 'whatsapp'] } },
    })
    if (linked.length === 0) return
    // The same rules as every other staff message: still in this workspace, and inside the member's access dates.
    const still = (await profilesFor(args.accountId, [args.userId])).has(args.userId)
    const today = localNow(await businessTimezone(args.accountId), args.now).date
    const members = still ? linked.filter((m) => datesOk(m, today)) : []
    if (members.length === 0) return
    const links = alertLinks({ leadId: args.leadId, conversationId: args.conversationId })
    const buttons = links.chatUrl ? [{ text: 'Open chat', url: links.chatUrl }] : links.leadUrl ? [{ text: 'Open lead', url: links.leadUrl }] : []
    const alert = formatAlert({
      tone: 'info',
      title: 'Lead AI — a lead was handed to you',
      headline: args.customerName ? `${args.customerName} needs your help` : 'A customer needs your help',
      fields: args.lines.map((l, i) => ({ label: String(i + 1), value: l })),
      buttons,
    })
    for (const m of members) {
      try {
        if (m.channel === 'telegram' && m.telegram_id && m.verified_at) {
          const { botForAccount } = await import('@/lib/telegram/store')
          const bot = await botForAccount(args.accountId).catch(() => null)
          if (!bot) continue
          const { tgCall } = await import('@/lib/telegram/api')
          await tgCall(bot.token, 'sendMessage', {
            chat_id: m.telegram_id, text: alert.telegram.html, parse_mode: 'HTML', protect_content: true,
            ...(alert.telegram.replyMarkup ? { reply_markup: alert.telegram.replyMarkup } : {}),
          })
        } else if (m.channel === 'whatsapp' && m.phone_normalized && withinServiceWindow(m.last_inbound_at, args.now)) {
          // Free text needs the person's own 24-hour window to be open.
          const cfg = await resolveWhatsAppConfig({ accountId: args.accountId })
          const { sendTextMessage } = await import('@/lib/whatsapp/meta-api')
          await sendTextMessage({ phoneNumberId: cfg.phone_number_id, accessToken: decrypt(cfg.access_token), to: m.phone_normalized, text: alert.whatsapp.plain })
        }
      } catch (err) {
        const to = m.telegram_id ?? m.phone_normalized ?? ''
        console.warn('[lead-decisions] brief not delivered to', maskForLog(to), '—', (err instanceof Error ? err.message : String(err)).replace(/\d{8,15}/g, (n) => maskForLog(n)))
      }
    }
  } catch (err) {
    console.error('[lead-decisions] brief failed:', err instanceof Error ? err.message : err)
  }
}
