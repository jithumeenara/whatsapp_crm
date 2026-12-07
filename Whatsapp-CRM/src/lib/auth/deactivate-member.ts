/**
 * Removing a team member switches them off. It never deletes them.
 *
 * Two things went wrong with the old ways:
 *
 *  - Agents were hard-deleted, and the database cascades a deleted user
 *    into everything they created: contacts (and with them every
 *    conversation and message), leads, follow-ups, tasks, deals. Removing
 *    an agent quietly removed their work.
 *  - Everyone else was moved into a fresh personal account as its OWNER,
 *    still able to sign in — and an owner reaches Settings → Database.
 *    A removed employee could take the business's data.
 *
 * Now: the person can no longer sign in (no password, every session
 * ended), sits as a viewer in an empty holding account that is theirs
 * alone, and every row they created stays where it was, in the team's
 * account, readable as before. Adding the same agent number again turns
 * them back on (reviveMember), history intact.
 */

import { prisma } from '@/lib/db'
import { invalidateAllSessions } from './session-invalidation'
import { forgetCachedProfile } from './account'
import { invalidateBusinessCount } from '@/lib/files/legacy-access'
import { auditInTx, type AuditContext } from '@/lib/audit'

/** Who switched the member off or on, for the audit log. The event is
 *  written in the same transaction (fail closed, plan §7). */
export interface MemberAudit {
  ctx: AuditContext
  before?: Record<string, unknown>
}

export async function deactivateMember(userId: string, displayName: string | null, who?: MemberAudit): Promise<void> {
  // The workspace they are leaving: their Telegram alert link lives there.
  const left: { accountId: string | null } = { accountId: null }
  await prisma.$transaction(async (tx) => {
    left.accountId = (await tx.profile.findUnique({ where: { user_id: userId }, select: { account_id: true } }))?.account_id ?? null
    const holding = await tx.account.create({
      data: { name: `${displayName?.trim() || 'Former member'} (removed)`, owner_user_id: userId },
    })
    await tx.profile.update({ where: { user_id: userId }, data: { account_id: holding.id, account_role: 'viewer' } })
    await tx.user.update({
      where: { id: userId },
      data: { password_hash: null, totp_secret: null, mfa_method: 'disabled', mfa_phone: null },
    })
    // Their API keys end with them. verifyApiKey would already refuse
    // them (creator no longer in the account), but marking them revoked
    // keeps that true if they are ever revived, and records when.
    await tx.apiKey.updateMany({
      where: { created_by_user_id: userId, revoked_at: null },
      data: { revoked_at: new Date() },
    })
    // Their Admin Chat links (WhatsApp / Telegram) end too. A link left
    // active kept receiving handover alerts with customer details until
    // its end date (security review 2026-11-21).
    await tx.adminChatMember.updateMany({
      where: { user_id: userId, status: { not: 'disabled' } },
      data: { status: 'disabled', alerts_enabled: false, brief_enabled: false, verify_code_hash: null },
    })
    if (who) {
      await auditInTx(tx, who.ctx, {
        action: 'member.deactivated',
        target: { type: 'member', id: userId, label: displayName },
        meta: { previous_role: (who.before?.role as string | undefined) ?? null, api_keys_revoked: true, sessions_ended: true },
      })
    }
  }, { timeout: 10_000, maxWait: 5_000 })
  // Free their Telegram link (it would keep that Telegram account "taken" in the workspace).
  // They get no alerts either way (notifyMember checks the account); a failure here must not undo the switch-off.
  if (left.accountId) {
    try {
      const { unlinkMember } = await import('@/lib/notifications/member-telegram')
      await unlinkMember(left.accountId, userId)
    } catch (err) {
      console.error('[deactivate-member] could not clear the Telegram link:', err instanceof Error ? err.message : err)
    }
  }
  // The cached copy of their team role would otherwise outlive the move
  // by up to a minute.
  forgetCachedProfile(userId)
  // A holding account was created; legacy-file access counts businesses
  // (security review R4a).
  invalidateBusinessCount()
  // Also closes their live-update sockets (session-invalidation.ts).
  await invalidateAllSessions(userId)
}

/**
 * Whether a user is a switched-off member: no password, alone in a
 * holding account of their own. Only such a user may be taken back into
 * an account — never somebody who works in another workspace.
 */
export async function isDeactivatedMember(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { password_hash: true, profile: { select: { account_id: true } }, owned_accounts: { select: { id: true } } },
  })
  if (!user || user.password_hash || !user.profile) return false
  const home = user.profile.account_id
  if (!user.owned_accounts.some((a) => a.id === home)) return false
  const others = await prisma.profile.count({ where: { account_id: home, user_id: { not: userId } } })
  return others === 0
}

/** Back into an account with a new password. The empty holding account goes. */
export async function reviveMember(args: {
  userId: string
  accountId: string
  role: 'admin' | 'supervisor' | 'agent' | 'viewer'
  fullName: string
  passwordHash: string
  /** Who brought them back — recorded in the same transaction. */
  audit?: MemberAudit
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const profile = await tx.profile.findUnique({ where: { user_id: args.userId }, select: { account_id: true } })
    await tx.profile.update({
      where: { user_id: args.userId },
      data: { account_id: args.accountId, account_role: args.role, full_name: args.fullName },
    })
    await tx.user.update({ where: { id: args.userId }, data: { password_hash: args.passwordHash, session_invalidated_at: new Date() } })
    // The holding account held nothing but this person.
    // Checked, not assumed: deleting an account takes everything in it, so
    // one that has any contact, chat or other member is kept.
    if (profile && profile.account_id !== args.accountId) {
      const [contacts, conversations, others] = await Promise.all([
        tx.contact.count({ where: { account_id: profile.account_id } }),
        tx.conversation.count({ where: { account_id: profile.account_id } }),
        tx.profile.count({ where: { account_id: profile.account_id } }),
      ])
      if (contacts === 0 && conversations === 0 && others === 0) {
        await tx.account.deleteMany({ where: { id: profile.account_id, owner_user_id: args.userId } })
      } else {
        console.warn(`[revive-member] holding account ${profile.account_id} is not empty — kept`)
      }
    }
    if (args.audit) {
      await auditInTx(tx, args.audit.ctx, {
        action: 'member.revived',
        target: { type: 'member', id: args.userId, label: args.fullName },
        meta: { role: args.role },
      })
    }
  }, { timeout: 10_000, maxWait: 5_000 })
  forgetCachedProfile(args.userId)
  invalidateBusinessCount()
}
