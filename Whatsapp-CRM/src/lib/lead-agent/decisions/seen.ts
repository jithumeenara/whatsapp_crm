/**
 * "Seen" marks for WhatsApp messages that were answers to Lead AI asks, so a
 * webhook Meta delivers twice is acted on once. It uses the same table as
 * Admin Chat (admin_chat_seen) under its own key prefix, so it never takes
 * the mark Admin Chat uses for the same message. No next/server imports.
 */
import { prisma } from '@/lib/db'

/** True when this call is the first to see the message; false when it was already handled. */
export async function claimWhatsAppMessage(accountId: string, messageKey: string): Promise<boolean> {
  const inserted = await prisma.$executeRaw`
    INSERT INTO admin_chat_seen (account_id, message_key) VALUES (${accountId}::uuid, ${messageKey})
    ON CONFLICT DO NOTHING`
  return inserted > 0
}
