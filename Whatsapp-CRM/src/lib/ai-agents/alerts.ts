/**
 * Alerts from an AI agent to the team, on Telegram and WhatsApp together.
 *
 * Off until the business switches the agent's alerts on (Settings → AI
 * Agents), and then only for the kinds it picked: stuck, needs advice, error.
 * The recipients and senders are the ones the handover alert already uses, so
 * nothing goes out here that a handover would not:
 *
 *   Telegram  src/lib/ai/staff-telegram.ts — the numbers set in Settings → AI
 *             when verified, otherwise owners/admins linked in Admin Chat who
 *             are active, inside their access dates and hours, with alerts on.
 *             A member whose scope is "reports" is sent no customer name.
 *             Follows "Alert staff on Telegram".
 *   WhatsApp  the handover alert's numbers, when handover alerts are on. A
 *             number that wrote to the business in the last 24 hours gets the
 *             interactive message with a button; any other number goes through
 *             the same template path the handover alert uses (an approved
 *             template when one is set, otherwise plain text).
 *
 * Never throws: an alert must not break the work it reports. One alert per
 * agent, kind and lead per business day (a UNIQUE row in ai_agent_alerts), so
 * a sweep that keeps finding the same stuck lead cannot message anyone twice.
 * Every send goes through fetch, so APP_ENV=development stops it
 * (src/lib/dev/send-guard.ts); there is no other path.
 */
import { createHash } from 'node:crypto'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayKey } from '@/lib/audit/zoned'
import { withinServiceWindow } from '@/lib/admin-chat/brief-rules'
import { sendTelegramStaffMessage } from '@/lib/ai/staff-telegram'
import { telegramAlertsOn } from '@/lib/ai/telegram-alert-setting'
import { cleanNumbers, sendStaffAlert } from '@/lib/whatsapp/staff-alert'
import { maskForLog, phonesMatch } from '@/lib/whatsapp/phone-utils'
import { mappingFor } from '@/lib/whatsapp/alert-fields'
import { resolveWhatsAppConfig } from '@/lib/whatsapp/resolve-config'
import { decrypt } from '@/lib/whatsapp/encryption'
import { sendCtaUrlButton, sendTextMessage } from '@/lib/whatsapp/meta-api'
import { formatAgentAlert, type AgentAlertContent } from './alert-format'
import { loadProfile } from './profile-store'
import { ALERT_KINDS, DEFAULT_PROFILE, isAgentKey, type AgentKey, type AlertKind } from './profile'

export const AGENT_NAMES: Record<AgentKey, string> = { lead: 'Lead AI' }

export interface AgentAlertInput {
  accountId: string
  agentKey: AgentKey
  kind: AlertKind
  /** One line: what happened. */
  title: string
  /** Why, in plain words. */
  text: string
  /** The links are built from leadId / conversationId and the app's configured address only. */
  leadId?: string | null
  conversationId?: string | null
  /** The customer's name; never a phone number. */
  customerName?: string | null
  channel?: string | null
  /** When the lead started waiting. */
  since?: Date | null
  actions?: string[]
  /** A test alert: ignores the on/off switch and the daily limit, one button only. */
  test?: boolean
  now?: Date
}

export type AgentAlertSkip = 'off' | 'kind_not_selected' | 'no_channels' | 'already_alerted' | 'bad_input' | 'error'

export interface AgentAlertResult {
  telegram: number
  whatsapp: number
  skipped: AgentAlertSkip | null
  /** Plain-words reasons something did not arrive. */
  notes: string[]
}

const none = (skipped: AgentAlertSkip | null, notes: string[] = []): AgentAlertResult => ({ telegram: 0, whatsapp: 0, skipped, notes })

/** Used only when the table is missing (migration 217 not applied yet), never for another error. */
const claimedInMemory = new Set<string>()

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
}

/** The links an alert may carry, built only from the app's configured address. */
export function alertLinks(args: { leadId?: string | null; conversationId?: string | null }) {
  const base = appBase()
  const id = (v: string | null | undefined) => (typeof v === 'string' && /^[0-9a-f-]{8,40}$/i.test(v) ? v : null)
  const lead = id(args.leadId)
  const chat = id(args.conversationId)
  return {
    leadUrl: base && lead ? `${base}/leads/${lead}` : null,
    chatUrl: base && chat ? `${base}/inbox?c=${chat}` : null,
    settingsUrl: base ? `${base}/settings?tab=ai-agents` : null,
  }
}

/** The table is not there (migration 217 not applied), as opposed to any other database trouble. */
function isMissingTable(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === 'P2021') return true
  return /relation\b.*does not exist/i.test(err instanceof Error ? err.message : String(err))
}

/** Part of the day's key that tells lead-less alerts apart: the chat, or a short hash of the title. */
function subjectOf(input: Pick<AgentAlertInput, 'leadId' | 'conversationId' | 'title'>): string {
  if (input.leadId) return input.leadId
  if (input.conversationId) return `c${input.conversationId}`
  return `t${createHash('sha1').update(String(input.title ?? '').trim().toLowerCase()).digest('hex').slice(0, 10)}`
}

/** "Mine" for this business day, false when somebody already has it, or failed when the database is in trouble. */
async function claim(accountId: string, agentKey: string, kind: string, key: string): Promise<{ ok: boolean; id: string | null; failed?: boolean }> {
  try {
    const row = await prisma.aiAgentAlert.create({ data: { account_id: accountId, agent_key: agentKey, kind, dedupe_key: key }, select: { id: true } })
    return { ok: true, id: row.id }
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'P2002') return { ok: false, id: null }
    if (!isMissingTable(err)) {
      console.error('[agent-alert] could not record the alert, so nothing was sent:', err instanceof Error ? err.message : err)
      return { ok: false, id: null, failed: true }
    }
    // No table yet: fall back to this process's memory rather than not alerting.
    const mem = `${accountId}:${key}`
    if (claimedInMemory.has(mem)) return { ok: false, id: null }
    claimedInMemory.add(mem)
    if (claimedInMemory.size > 5000) claimedInMemory.clear()
    return { ok: true, id: null }
  }
}

/** A provider's error text for the server log, with any long number cut to its last four digits. */
function logText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\d{8,15}/g, (n) => maskForLog(n))
}

async function release(accountId: string, id: string | null): Promise<void> {
  if (!id) return
  try {
    await prisma.aiAgentAlert.deleteMany({ where: { id, account_id: accountId } })
  } catch {
    /* the claim stays; at worst one alert is skipped today */
  }
}

async function recordDelivered(accountId: string, id: string | null, delivered: number): Promise<void> {
  if (!id) return
  try {
    await prisma.aiAgentAlert.updateMany({ where: { id, account_id: accountId }, data: { delivered } })
  } catch {
    /* only a counter */
  }
}

async function sendWhatsApp(
  accountId: string,
  wa: ReturnType<typeof formatAgentAlert>['whatsapp'],
  content: { who: string; reason: string; headline: string },
  now: Date,
  notes: string[],
): Promise<number> {
  const cfg = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { handoff_alert_enabled: true, handoff_alert_numbers: true, handoff_alert_template: true, handoff_alert_params: true },
  })
  if (!cfg?.handoff_alert_enabled) {
    notes.push('WhatsApp alerts are off (Settings → AI → Alerts).')
    return 0
  }
  const numbers = cleanNumbers(cfg.handoff_alert_numbers)
  if (numbers.length === 0) {
    notes.push('No WhatsApp alert numbers are set (Settings → AI → Alerts).')
    return 0
  }

  // Who wrote to the business in the last 24 hours: they can be sent a
  // message with a button. Everyone else goes through the template path.
  // A staff number counts when it is a linked Admin Chat member who wrote in,
  // or an ordinary contact of this workspace with a customer message in the
  // last 24 hours (numbers are compared the way the rest of the app does).
  const open = new Set<string>()
  const members = await prisma.adminChatMember
    .findMany({
      where: { account_id: accountId, channel: 'whatsapp', status: 'active', phone_normalized: { in: numbers } },
      select: { phone_normalized: true, last_inbound_at: true },
    })
    .catch(() => [] as Array<{ phone_normalized: string | null; last_inbound_at: Date | null }>)
  for (const m of members) {
    if (!withinServiceWindow(m.last_inbound_at, now)) continue
    const n = numbers.find((x) => m.phone_normalized && phonesMatch(x, m.phone_normalized))
    if (n) open.add(n)
  }
  // The free-form alert goes out from the default number, and Meta only accepts
  // it when the person wrote to THAT number. A message to another of the
  // workspace's numbers does not open this window.
  let config: Awaited<ReturnType<typeof resolveWhatsAppConfig>> | null = null
  try {
    config = await resolveWhatsAppConfig({ accountId })
  } catch (err) {
    console.error('[agent-alert] no WhatsApp number to send from:', err instanceof Error ? err.message : err)
    notes.push('No WhatsApp number is connected to send from.')
  }
  const since = new Date(now.getTime() - 24 * 60 * 60_000)
  const recent = !config ? [] : await prisma.message
    .findMany({
      where: {
        sender_type: 'customer',
        created_at: { gte: since },
        conversation: {
          account_id: accountId,
          channel: 'whatsapp',
          whatsapp_config_id: config.id,
          contact: { OR: numbers.map((n) => ({ phone_normalized: { endsWith: n.slice(-8) } })) },
        },
      },
      select: { created_at: true, conversation: { select: { contact: { select: { phone_normalized: true } } } } },
      orderBy: { created_at: 'desc' },
      take: 200,
    })
    .catch((err) => {
      console.warn('[agent-alert] could not look up staff contacts:', err instanceof Error ? err.message : err)
      return [] as Array<{ created_at: Date; conversation: { contact: { phone_normalized: string | null } | null } | null }>
    })
  for (const msg of recent) {
    const phone = msg.conversation?.contact?.phone_normalized
    if (!phone || !withinServiceWindow(msg.created_at, now)) continue
    const n = numbers.find((x) => phonesMatch(x, phone))
    if (n) open.add(n)
  }
  // Admin Chat members have no number link; without a number to send from nobody is "inside".
  if (!config) open.clear()
  const inside = numbers.filter((n) => open.has(n))
  const outside = numbers.filter((n) => !open.has(n))

  let sent = 0
  let failed = 0
  if (inside.length > 0 && config) {
    try {
      const accessToken = decrypt(config.access_token)
      for (const to of inside) {
        try {
          if (wa.button) {
            await sendCtaUrlButton({
              phoneNumberId: config.phone_number_id, accessToken, to,
              headerText: wa.header, bodyText: wa.body, displayText: wa.button.text, url: wa.button.url,
            })
          } else {
            await sendTextMessage({ phoneNumberId: config.phone_number_id, accessToken, to, text: wa.plain })
          }
          sent += 1
        } catch (err) {
          // The provider's words stay in the log; the number is shown by its last four.
          console.error('[agent-alert] could not reach', maskForLog(to), '—', logText(err))
          failed += 1
        }
      }
    } catch (err) {
      console.error('[agent-alert] could not send the alerts:', err instanceof Error ? err.message : err)
    }
  }
  if (outside.length > 0) {
    // The handover alert's own path: an approved template when one is set,
    // otherwise plain text (which only arrives if the person wrote recently).
    const r = await sendStaffAlert({
      accountId,
      numbers: outside,
      template: cfg.handoff_alert_template,
      templateParams: [content.who, '-', content.headline, content.reason],
      kind: 'handoff',
      mapping: mappingFor(cfg.handoff_alert_params, cfg.handoff_alert_template),
      values: { customer_name: content.who, customer_phone: '-', customer_message: content.headline, reason: content.reason },
      label: 'agent-alert',
      text: wa.plain,
    })
    sent += r.sent
    failed += r.failed.length
    for (const f of r.failed) console.error('[agent-alert] could not reach', maskForLog(f.to), '—', logText(f.error))
    if (!cfg.handoff_alert_template) {
      const who = outside.length === 1 ? '1 number has' : `${outside.length} numbers have`
      console.warn(`[agent-alert] plain text to ${outside.length} number(s) outside the 24-hour window`)
      notes.push(`${who} not written to your WhatsApp number in the last 24 hours, so a plain-text alert is outside the 24-hour window and may not arrive. Set an approved template (Settings → AI → Alerts).`)
    }
  }
  if (failed > 0) {
    notes.push(`WhatsApp could not be sent to ${failed} number${failed === 1 ? '' : 's'}. Check the connected WhatsApp number and the alert template (Settings → AI → Alerts).`)
  }
  return sent
}

/**
 * Tells the team. Returns what happened; never throws.
 *
 * Quietly returns when the agent's alerts are off or the kind was not picked
 * (a test alert ignores that), and when the same agent, kind and lead already
 * alerted today in the business's time zone.
 */
export async function sendAgentAlert(input: AgentAlertInput): Promise<AgentAlertResult> {
  try {
    if (!input?.accountId || !isAgentKey(input.agentKey) || !(ALERT_KINDS as readonly string[]).includes(input.kind)) return none('bad_input')
    const profile = (await loadProfile(input.accountId, input.agentKey)) ?? DEFAULT_PROFILE
    if (!input.test) {
      if (!profile.alerts_enabled) return none('off')
      if (!profile.alert_on.includes(input.kind)) return none('kind_not_selected')
    }
    if (profile.alert_channels.length === 0) return none('no_channels', ['No channel is ticked for this agent’s alerts.'])

    const now = input.now ?? new Date()
    const zone = await businessTimezone(input.accountId)

    let claimId: string | null = null
    if (!input.test) {
      const key = `${input.agentKey}:${input.kind}:${subjectOf(input)}:${dayKey(now, zone)}`
      const c = await claim(input.accountId, input.agentKey, input.kind, key)
      if (c.failed) return none('error', ['The alert could not be recorded, so nothing was sent.'])
      if (!c.ok) return none('already_alerted')
      claimId = c.id
    }

    const links = alertLinks({ leadId: input.leadId, conversationId: input.conversationId })
    const content = (customerName: string | null | undefined): AgentAlertContent => ({
      agentName: AGENT_NAMES[input.agentKey],
      kind: input.kind,
      headline: input.title,
      customerName,
      channel: input.channel,
      since: input.since,
      why: input.text,
      actions: input.actions,
      isTest: input.test,
      timeZone: zone,
      now,
      ...links,
    })

    const notes: string[] = []
    let telegram = 0
    let whatsapp = 0

    if (profile.alert_channels.includes('telegram')) {
      if (await telegramAlertsOn(input.accountId)) {
        // A "reports" member is promised no personal details: nothing about the
        // customer or the case, only the kind, the agent and the button.
        telegram = await sendTelegramStaffMessage(
          input.accountId,
          (scope) => formatAgentAlert(scope === 'reports' ? { ...content(null), headline: '', why: null, channel: null, since: null, actions: undefined } : content(input.customerName)).telegram,
          now,
        )
        if (telegram === 0) notes.push('Nobody was reachable on Telegram (Settings → AI → Alerts).')
      } else {
        notes.push('Telegram alerts are switched off (Settings → AI → Alerts).')
      }
    }
    if (profile.alert_channels.includes('whatsapp')) {
      const f = formatAgentAlert(content(input.customerName))
      try {
        whatsapp = await sendWhatsApp(
          input.accountId,
          f.whatsapp,
          { who: input.customerName?.trim() || 'a lead', reason: input.text || input.title, headline: input.title },
          now,
          notes,
        )
      } catch (err) {
        console.error('[agent-alert] WhatsApp failed:', err instanceof Error ? err.message : err)
        notes.push('WhatsApp could not be reached.')
      }
    }

    const delivered = telegram + whatsapp
    if (!input.test) {
      // Nothing got through: free the day's slot so a later sweep can try again.
      if (delivered === 0) await release(input.accountId, claimId)
      else await recordDelivered(input.accountId, claimId, delivered)
    }
    const log = delivered > 0 ? console.log : console.warn
    log(`[agent-alert] ${input.agentKey}/${input.kind}: telegram ${telegram}, whatsapp ${whatsapp}${notes.length ? ` — ${notes.join(' ')}` : ''}`)
    return { telegram, whatsapp, skipped: null, notes }
  } catch (err) {
    console.error('[agent-alert] failed:', err instanceof Error ? err.message : err)
    return none('error')
  }
}
