/**
 * Everything that follows a new Data Store row, in one place.
 *
 * Rows arrive through nine doors — staff, the API, an Excel import, the
 * assistant on WhatsApp, a chatbot step, a WhatsApp Flow, the public web
 * form, a payment, an integration. Only the first two ever fired the
 * `record.created` webhook, so a Zapier hook "on every new registration"
 * never heard about the registrations that mattered most: the ones
 * customers made themselves. Every writer now calls `afterRecordCreated`
 * and gets the same treatment.
 *
 * Bulk arrivals (import, integration sync) are left out of both the
 * webhook and the alert, as before: two thousand webhook calls for one
 * spreadsheet is a denial of service on whoever receives them, and an
 * integration echoing its own rows back to itself is a loop.
 *
 * Never throws and never delays the caller — the row is already saved,
 * and a customer waiting on a WhatsApp reply must not wait on an email.
 */

import { prisma } from '@/lib/db'
import { scheduleKnowledgeRefresh } from '@/lib/ai/knowledge-refresh'
import { dispatchWebhooks } from '@/lib/webhooks/deliver'
import { sendPushToUser } from '@/lib/push'
import { sendStaffAlert } from '@/lib/whatsapp/staff-alert'
import { formatAlert } from '@/lib/alerts/format'
import { appLink, recordAlert } from '@/lib/alerts/staff-alerts'
import { sendEmail } from '@/lib/messaging/channels/email'
import { ALERTABLE_SOURCES, isRecordSource, sourceLabel, type RecordSource } from './sources'
import { parseAlertConfig, wantsSource, matchesCondition, summarizeRecord } from './record-alert'
import { buildRecordAlertEmail } from './record-alert-email'
import { businessTimezone, humanDate } from '@/lib/ai/human-date'

export interface CreatedRecord {
  id: string
  table_id: string
  account_id: string
  data: unknown
  contact_id?: string | null
  source: RecordSource
  created_at: Date
  updated_at: Date
}

/** Per table. A form someone is hammering, or a chatbot stuck in a loop,
 *  must not become a flood of WhatsApp template sends — each one is
 *  billed to the business by Meta. Past this the rows are still saved;
 *  only the alerts stop, and the log says so. */
const ALERT_LIMIT = { limit: 20, windowMs: 10 * 60_000 }

// Counted here rather than through lib/rate-limit: that module imports
// next/server, and this one is loaded by server.ts (through the chatbot
// engine and the scheduled-message sweep) before Next has set up its
// runtime — importing it there stops the whole server from starting.
const recentAlerts = new Map<string, number[]>()

function allowAlert(tableId: string): boolean {
  const now = Date.now()
  const recent = (recentAlerts.get(tableId) ?? []).filter((t) => now - t < ALERT_LIMIT.windowMs)
  const allowed = recent.length < ALERT_LIMIT.limit
  if (allowed) recent.push(now)
  recentAlerts.set(tableId, recent)
  return allowed
}

/**
 * Records in a table were edited or deleted (or added in bulk) — by staff,
 * the API, the AI, a payment, an integration, the data-health fixer. A
 * table kept in two-way sync with a Google Sheet follows within seconds.
 * Never throws, never waits.
 */
export function afterRecordsChanged(tableId: string, accountId: string): void {
  void import('@/lib/google/sheet-two-way')
    .then((m) => m.syncTableSoon(tableId, accountId))
    .catch((err) => console.error('[google-sheet] sync hook failed:', err instanceof Error ? err.message : err))
  // Sheet routing rules: the row reaches its sheet(s) within seconds.
  void import('@/lib/google/sheet-routing')
    .then((m) => m.routeTableSoon(tableId, accountId))
    .catch((err) => console.error('[sheet-routing] hook failed:', err instanceof Error ? err.message : err))
}

/** Several rows from one submission (a group form): the staff alert goes
 *  once per batch — from the first of its rows that meets the alert's
 *  condition — saying how many. */
export interface AfterCreateOptions {
  alertOnce?: string
  note?: string
}

/** Batches already alerted, kept for an hour. */
const alertedBatches = new Map<string, number>()
function firstOfBatch(batch: string): boolean {
  const now = Date.now()
  for (const [k, t] of alertedBatches) if (now - t > 60 * 60_000) alertedBatches.delete(k)
  if (alertedBatches.has(batch)) return false
  alertedBatches.set(batch, now)
  return true
}

export function afterRecordCreated(record: CreatedRecord, opts: AfterCreateOptions = {}): void {
  // A connected table's knowledge is brought up to date within a minute.
  scheduleKnowledgeRefresh(record.account_id, record.table_id)
  // Two-way sheet: the new row is in the sheet within seconds.
  afterRecordsChanged(record.table_id, record.account_id)
  // A table linked to a Google Sheet gets the row appended there — from
  // every channel, not only the alertable ones. Loaded lazily: most
  // tables have no link, and this file is in server.ts's import graph.
  void import('@/lib/google/sheet-sync')
    .then((m) => m.exportNewRecord(record))
    .catch((err) => console.error('[google-sheet] export hook failed:', err instanceof Error ? err.message : err))
  void (async () => {
    try {
      const table = await prisma.dataTable.findUnique({
        where: { id: record.table_id },
        select: {
          id: true,
          name: true,
          account_id: true,
          alert_config: true,
          fields: {
            orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
            select: { field_key: true, label: true, field_type: true },
          },
        },
      })
      // The row and its table must belong to the same account; anything
      // else is a bug upstream, and nothing is sent anywhere because of it.
      if (!table || table.account_id !== record.account_id) return
      if (!isRecordSource(record.source) || !ALERTABLE_SOURCES.includes(record.source)) return

      const data =
        record.data && typeof record.data === 'object' && !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : {}

      dispatchWebhooks(
        record.account_id,
        'record.created',
        table.id,
        {
          id: record.id,
          data,
          created_at: record.created_at.toISOString(),
          updated_at: record.updated_at.toISOString(),
        },
        table.name,
      )

      await sendRecordAlert({
        table,
        record,
        data,
        note: opts.note,
        batch: opts.alertOnce,
      })
    } catch (err) {
      console.error('[data-store] after-create failed:', err instanceof Error ? err.message : err)
    }
  })()
}

/** The business as staff know it: Settings → Company display name, then
 *  its legal name, then the account name. Never stops the alert. */
async function alertBusinessName(accountId: string): Promise<string | null> {
  try {
    const [profile, account] = await Promise.all([
      prisma.companyProfile.findFirst({
        where: { account_id: accountId },
        select: { display_name: true, legal_name: true },
      }),
      prisma.account.findUnique({ where: { id: accountId }, select: { name: true } }),
    ])
    return profile?.display_name?.trim() || profile?.legal_name?.trim() || account?.name?.trim() || null
  } catch {
    return null
  }
}

/** "29 November 2026, 3:05 pm (Asia/Kolkata)" — in the business's zone,
 *  never the server's clock. */
function arrivalText(at: Date, timeZone: string): string {
  const date = humanDate(at, timeZone) ?? ''
  const time = at.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone })
  return `${date}, ${time} (${timeZone})`
}

async function sendRecordAlert({
  table,
  record,
  data,
  note,
  batch,
}: {
  note?: string
  batch?: string
  table: {
    id: string
    name: string
    account_id: string
    alert_config: unknown
    fields: Array<{ field_key: string; label: string; field_type: string }>
  }
  record: CreatedRecord
  data: Record<string, unknown>
}): Promise<void> {
  const config = parseAlertConfig(
    table.alert_config,
    table.fields.map((f) => f.field_key),
  )
  if (!config.enabled) return
  if (!wantsSource(config, record.source)) return
  if (!matchesCondition(config.condition, data)) return
  // Checked and claimed in one step (no await between): one alert a batch.
  if (batch && !firstOfBatch(batch)) return
  const hasChannel =
    config.push_user_ids.length > 0 || config.emails.length > 0 || config.whatsapp_numbers.length > 0
  if (!hasChannel) return

  if (!allowAlert(table.id)) {
    console.warn(`[record-alert] ${table.id}: more than ${ALERT_LIMIT.limit} in 10 minutes — alerts paused, rows still saved`)
    return
  }

  const contact = record.contact_id
    ? await prisma.contact.findFirst({
        where: { id: record.contact_id, account_id: record.account_id },
        select: { name: true, phone: true },
      })
    : null

  const lines = summarizeRecord(table.fields, data)
  const via = sourceLabel(record.source)
  const who = contact ? `${contact.name?.trim() || 'Customer'} · ${contact.phone}` : null
  const oneLine = [note, lines.slice(0, 3).map((l) => `${l.label}: ${l.value}`).join(' · ')].filter(Boolean).join(' · ') || 'No details'

  // In the app. Only to people who are still members of this account —
  // somebody removed since the setting was saved gets nothing.
  if (config.push_user_ids.length > 0) {
    const members = await prisma.profile.findMany({
      where: { account_id: record.account_id, user_id: { in: config.push_user_ids } },
      select: { user_id: true },
    })
    await Promise.allSettled(
      members.map((m) =>
        sendPushToUser(m.user_id, {
          title: `New in ${table.name}`,
          body: [oneLine, `via ${via}`].join('\n'),
          tag: `data-record-${table.id}`,
          data: { type: 'data_record', tableId: table.id },
        }),
      ),
    )
  }

  if (config.emails.length > 0) {
    try {
      const [businessName, timeZone] = await Promise.all([
        alertBusinessName(record.account_id),
        businessTimezone(record.account_id),
      ])
      const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
      const tableUrl = base ? `${base}/data/${encodeURIComponent(table.id)}` : null
      const email = buildRecordAlertEmail({
        businessName,
        tableName: table.name,
        fields: table.fields,
        data,
        sourceLabel: via,
        arrivedAt: arrivalText(record.created_at, timeZone),
        contact: contact ? { name: contact.name, phone: contact.phone } : null,
        note,
        recordUrl: tableUrl ? `${tableUrl}?r=${encodeURIComponent(record.id)}` : null,
        tableUrl,
      })
      await sendEmail({
        accountId: record.account_id,
        to: config.emails,
        subject: email.subject,
        text: email.text,
        html: email.html,
        kind: 'new',
      })
    } catch (err) {
      console.error('[record-alert] email failed:', err instanceof Error ? err.message : err)
    }
  }

  if (config.whatsapp_numbers.length > 0) {
    await sendStaffAlert({
      accountId: record.account_id,
      numbers: config.whatsapp_numbers,
      template: config.whatsapp_template,
      templateParams: [table.name, oneLine, via],
      label: 'record-alert',
      text: formatAlert(
        recordAlert({
          tableName: table.name,
          via,
          note,
          lines,
          customer: who,
          recordUrl: appLink(`/data/${encodeURIComponent(table.id)}?r=${encodeURIComponent(record.id)}`),
        }),
      ).whatsapp.plain,
    })
  }
}
