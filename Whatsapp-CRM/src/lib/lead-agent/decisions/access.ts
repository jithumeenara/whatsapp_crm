/**
 * Who may be asked, and who may answer, a Lead AI decision on Telegram or
 * WhatsApp. Both directions use the same linked Admin Chat members and the
 * same rules, so a person who would not be sent an ask cannot answer one:
 *
 *  - an ACTIVE AdminChatMember of THIS account (channel telegram / whatsapp),
 *    inside their access dates (asks to non-urgent decisions also inside
 *    their allowed days and hours — urgent ones go any time);
 *  - never scope "reports" ("no personal details"): no ask, no answer;
 *  - the user must still belong to this account as owner/admin — or
 *    supervisor, for an ask that was escalated to supervisors (level).
 *
 * Telegram key = the Telegram user id; WhatsApp key = the normalized phone.
 * The key is what a button is signed for (tokens.ts).
 */

import { prisma } from '@/lib/db'
import { hasMinRole, isAccountRole, type AccountRole } from '@/lib/auth/roles'
import { businessTimezone } from '@/lib/ai/human-date'
import { localNow, windowCheck } from '@/lib/admin-chat/rules'
import type { DecisionLevel } from './contract'

export type StaffChannel = 'telegram' | 'whatsapp'

export interface StaffMember {
  memberId: string
  userId: string
  firstName: string
  role: AccountRole
  channel: StaffChannel
  /** What buttons are signed for: Telegram user id, or normalized phone. */
  recipientKey: string
  /** Where to send: Telegram chat id (= user id) or the number's digits. */
  address: string
  lastInboundAt: Date | null
}

export function firstNameOf(fullName: string | null | undefined): string {
  const n = String(fullName ?? '').trim().split(/\s+/)[0] ?? ''
  return n ? n.slice(0, 40) : 'Someone'
}

/** "2026-12-07" in the business zone, against a DATE column (UTC midnight). */
export function datesOk(m: { valid_from: Date; valid_until: Date }, today: string): boolean {
  return today >= m.valid_from.toISOString().slice(0, 10) && today <= m.valid_until.toISOString().slice(0, 10)
}

interface MemberRow {
  id: string
  user_id: string
  channel: string
  phone_normalized: string | null
  telegram_id: string | null
  scope: string
  valid_from: Date
  valid_until: Date
  allowed_days: string[]
  start_minute: number
  end_minute: number
  alerts_enabled: boolean
  last_inbound_at: Date | null
}

export async function profilesFor(accountId: string, userIds: string[]): Promise<Map<string, { role: AccountRole; name: string }>> {
  const rows = await prisma.profile.findMany({
    where: { user_id: { in: [...new Set(userIds)] } },
    select: { user_id: true, account_id: true, account_role: true, full_name: true },
  })
  const out = new Map<string, { role: AccountRole; name: string }>()
  for (const p of rows) {
    // A removed member is moved to a holding account; a demoted one keeps the account but not the role.
    if (p.account_id === accountId && isAccountRole(p.account_role)) out.set(p.user_id, { role: p.account_role, name: firstNameOf(p.full_name) })
  }
  return out
}

function toStaff(m: MemberRow, who: { role: AccountRole; name: string }): StaffMember | null {
  const channel = m.channel === 'telegram' ? 'telegram' : m.channel === 'whatsapp' ? 'whatsapp' : null
  if (!channel) return null
  const key = channel === 'telegram' ? m.telegram_id : m.phone_normalized
  if (!key) return null
  return { memberId: m.id, userId: m.user_id, firstName: who.name, role: who.role, channel, recipientKey: key, address: key, lastInboundAt: m.last_inbound_at }
}

/**
 * The linked, active member behind a Telegram user id / WhatsApp number of
 * this account who may answer decisions. Null for anyone else — a stranger,
 * another account's member, a reports-scope member, a removed or demoted user.
 */
export async function findStaffMember(accountId: string, channel: StaffChannel, senderKey: string, now: Date = new Date()): Promise<StaffMember | null> {
  let row: MemberRow | null = null
  if (channel === 'telegram') {
    if (!/^\d{3,20}$/.test(senderKey)) return null
    row = await prisma.adminChatMember.findFirst({ where: { account_id: accountId, channel, status: 'active', telegram_id: senderKey } })
  } else {
    const digits = senderKey.replace(/\D/g, '')
    if (digits.length < 8) return null
    const rows = await prisma.adminChatMember.findMany({
      where: { account_id: accountId, channel, status: 'active', phone_normalized: { endsWith: digits.slice(-8) } },
    })
    // The whole number, exactly: a number that only shares its last eight digits is somebody else.
    row = rows.find((r) => r.phone_normalized && r.phone_normalized.replace(/\D/g, '') === digits) ?? null
  }
  if (!row || row.scope === 'reports') return null
  const today = localNow(await businessTimezone(accountId), now).date
  if (!datesOk(row, today)) return null
  const who = (await profilesFor(accountId, [row.user_id])).get(row.user_id)
  if (!who || !hasMinRole(who.role, 'supervisor')) return null
  return toStaff(row, who)
}

/**
 * Everyone an ask may be SENT to: the given users' linked members who pass
 * the rules above, have alerts on, and whose role fits the recipient's level
 * (owner level → owner/admin; supervisor level → supervisor).
 */
export async function recipientMembers(
  accountId: string,
  recipients: Array<{ userId: string; level: DecisionLevel }>,
  opts: { urgent: boolean; channel?: StaffChannel; now?: Date },
): Promise<StaffMember[]> {
  const now = opts.now ?? new Date()
  const levels = new Map<string, DecisionLevel>()
  for (const r of recipients) {
    // The same person listed twice keeps the stricter (owner) level.
    if (!levels.has(r.userId) || r.level === 'owner') levels.set(r.userId, r.level)
  }
  if (levels.size === 0) return []
  const rows = await prisma.adminChatMember.findMany({
    where: {
      account_id: accountId,
      status: 'active',
      alerts_enabled: true,
      scope: { not: 'reports' },
      user_id: { in: [...levels.keys()] },
      ...(opts.channel ? { channel: opts.channel } : { channel: { in: ['telegram', 'whatsapp'] } }),
    },
  })
  if (rows.length === 0) return []
  const profiles = await profilesFor(accountId, rows.map((r) => r.user_id))
  const local = localNow(await businessTimezone(accountId), now)
  const out: StaffMember[] = []
  for (const r of rows) {
    const who = profiles.get(r.user_id)
    if (!who) continue
    const needs: AccountRole = levels.get(r.user_id) === 'supervisor' ? 'supervisor' : 'admin'
    if (!hasMinRole(who.role, needs)) continue
    if (r.channel === 'telegram' && (!r.telegram_id || !r.verified_at)) continue
    if (!datesOk(r, local.date)) continue
    if (!opts.urgent && !windowCheck(r, local).ok) continue
    const staff = toStaff(r, who)
    if (staff) out.push(staff)
  }
  return out
}
