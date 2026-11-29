/**
 * Can the AI handover alert actually be sent? Said plainly for Settings →
 * AI, so a setup that can never deliver is visible before a customer is
 * missed — and the last alert's outcome ("Last alert: … not sent: …").
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cleanNumbers } from '@/lib/whatsapp/staff-alert'

export interface WhatsAppAlertFacts {
  enabled: boolean
  numbers: unknown
  template: string | null
  templateApproved: boolean
  hasWhatsAppNumber: boolean
}

/** Why WhatsApp alerts cannot be sent, or null when they can (or are off). Pure. */
export function whatsappAlertProblem(f: WhatsAppAlertFacts): string | null {
  if (!f.enabled) return null
  if (cleanNumbers(f.numbers).length === 0) return 'No numbers set — WhatsApp alerts cannot be sent. Add a number and save.'
  if (!f.hasWhatsAppNumber) return 'No WhatsApp number connected — alerts cannot be sent. Connect one in Settings → WhatsApp.'
  if (f.template && !f.templateApproved) {
    return `Template "${f.template}" is not approved on this account — WhatsApp alerts cannot be sent. Sync templates from Meta, or pick another.`
  }
  return null
}

export interface LastAlert {
  at: string
  reason: string
  outcome: string
  delivered: number
}

export async function alertStatus(accountId: string): Promise<{ whatsapp_problem: string | null; last: LastAlert | null }> {
  const ai = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { handoff_alert_enabled: true, handoff_alert_numbers: true, handoff_alert_template: true },
  })
  const template = ai?.handoff_alert_template?.trim() || null
  const [approved, waNumber, last] = await Promise.all([
    template
      ? prisma.messageTemplate.findFirst({ where: { account_id: accountId, name: template, status: 'APPROVED' }, select: { id: true } }).catch(() => null)
      : Promise.resolve(null),
    prisma.whatsAppConfig.findFirst({ where: { account_id: accountId }, select: { id: true } }).catch(() => null),
    prisma
      .$queryRaw<Array<{ created_at: Date; reason: string; outcome: string; delivered: number }>>(
        Prisma.sql`SELECT created_at, reason, outcome, delivered FROM handoff_alerts WHERE account_id = ${accountId}::uuid ORDER BY created_at DESC LIMIT 1`,
      )
      .then((rows) => rows[0] ?? null)
      .catch(() => null), // no table yet (migration 201)
  ])
  return {
    whatsapp_problem: whatsappAlertProblem({
      enabled: Boolean(ai?.handoff_alert_enabled),
      numbers: ai?.handoff_alert_numbers ?? [],
      template,
      templateApproved: Boolean(approved),
      hasWhatsAppNumber: Boolean(waNumber),
    }),
    last: last
      ? { at: new Date(last.created_at).toISOString(), reason: last.reason, outcome: last.outcome, delivered: Number(last.delivered) }
      : null,
  }
}
