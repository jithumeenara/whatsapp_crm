/**
 * The hard limits on a message the agent sends to a customer by itself.
 *
 * These are code, not prompts: the model is never asked to remember them.
 * Every one of them is checked immediately before sending, and the first
 * one that fails is recorded as the reason the message was kept as a draft.
 */

import type { AgentMode } from './modes'
import { channelLabel, hasReplyWindow, needsCustomerStart, outsideWindowReason, TEMPLATE_WHATSAPP_ONLY_REASON, type AgentChannel } from './channels'

export const NO_EMAIL_REASON = 'This contact has no email address, so nothing can be sent by email.'
export const PER_LEAD_PER_DAY = 1
export const PER_LEAD_PER_WEEK = 3
/** Outside 24 hours (S8): templates with no reply from the customer, at most. */
export const MAX_TEMPLATES_WITHOUT_REPLY = 2
/** …and this long between them. */
export const TEMPLATE_GAP_HOURS = 72
/** After Meta's per-person marketing limit (131049), wait this long. */
export const MARKETING_LIMIT_WAIT_HOURS = 24

export interface SendFacts {
  mode: AgentMode
  /** The channel of the chat the message would go out on. Absent = WhatsApp. */
  channel?: AgentChannel
  /** The customer has written in that chat (Telegram and website need it). Absent = not known = no. */
  customerStarted?: boolean
  /** Email only: the contact has an email address. Absent = not checked. */
  hasEmail?: boolean
  /** contacts.opt_in_status */
  optInStatus: string
  /** The contact carries a do-not-disturb / do-not-contact tag. */
  doNotDisturb: boolean
  leadStatus: string
  leadLost: boolean
  leadWon: boolean
  /** The team's working hours are open now, in the business time zone. */
  inWorkingHours: boolean
  /**
   * The chat can be written to now: on WhatsApp, Instagram and Messenger the
   * customer's last message was less than 24 hours ago; channels with no
   * window (Telegram, website, email) are always true.
   */
  windowOpen: boolean
  kind: 'text' | 'template'
  /** There is an approved template the agent may use. */
  hasApprovedTemplate: boolean
  /** Who wrote the last message in the thread. */
  lastSender: 'customer' | 'agent' | 'bot' | null
  /** A person (not a bot) wrote to this customer in the last 7 days. */
  humanActiveRecently: boolean
  /** The customer wrote after the agent's last automatic message. */
  customerRepliedSinceAuto: boolean
  sentToLeadLast24h: number
  sentToLeadLast7d: number
  sentTodayInWorkspace: number
  dailyCap: number
  // S8 — absent means not known, which blocks nothing.
  /** The lead-temperature reading (S5) is "not interested", newer than their last message. */
  notInterested?: boolean
  /** Meta said this number opted out of marketing (131050) or cannot receive messages (131026/131030). */
  metaStop?: 'opted_out_marketing' | 'unreachable' | null
  /** Meta held back a marketing message to this person in the last day (131049). */
  marketingLimitRecently?: boolean
  /** Templates the agent sent since the customer last wrote. */
  templatesSinceCustomer?: number
  /** Hours since the agent's newest template; null when none. */
  hoursSinceLastTemplate?: number | null
  // Step 6d — absent means not known, which blocks nothing.
  /** It is night where the customer is (their country's label), from their phone's country code. */
  customerNight?: string | null
  /** Today is a festival day the owner turned on (its name). */
  festivalToday?: string | null
}

export type SendVerdict = { allow: true } | { allow: false; code: string; reason: string }

const no = (code: string, reason: string): SendVerdict => ({ allow: false, code, reason })

export function checkAutoSend(f: SendFacts): SendVerdict {
  if (f.mode !== 'autopilot') return no('mode', 'Autopilot is not switched on, so this stays a draft for your team.')
  if (f.optInStatus === 'opted_out') return no('opted_out', 'This person asked to stop messages.')
  if (f.doNotDisturb) return no('dnd', 'This person is marked do-not-disturb.')
  if (f.notInterested) return no('not_interested', 'The customer said they are not interested, so no follow-up is sent.')
  if (f.metaStop === 'opted_out_marketing') return no('meta_opted_out', 'WhatsApp says this person opted out of marketing messages.')
  if (f.metaStop === 'unreachable') return no('meta_unreachable', 'WhatsApp says this number cannot receive messages.')
  if (f.leadStatus === 'closed' || f.leadLost || f.leadWon) return no('closed', 'The lead is already won or lost.')
  if (f.customerRepliedSinceAuto || f.lastSender === 'customer') {
    return no('customer_replied', 'The customer wrote last, so a person should answer them.')
  }
  if (f.humanActiveRecently) return no('human_active', 'A team member is already talking to this customer.')
  if (!f.inWorkingHours) return no('outside_hours', 'Outside the team working hours.')
  if (f.festivalToday) return no('festival', `Today is ${f.festivalToday}, so no sales follow-ups go out.`)
  if (f.customerNight) return no('customer_night', `It is night where the customer is (${f.customerNight}). It waits as a draft until it is day there.`)
  if (f.sentToLeadLast24h >= PER_LEAD_PER_DAY) return no('lead_daily', 'Already messaged this lead in the last 24 hours.')
  if (f.sentToLeadLast7d >= PER_LEAD_PER_WEEK) return no('lead_weekly', 'Already messaged this lead three times this week.')
  if (f.sentTodayInWorkspace >= f.dailyCap) return no('daily_cap', `The daily limit of ${f.dailyCap} automatic messages is reached.`)
  const channel = f.channel ?? 'whatsapp'
  if (f.kind === 'template' && channel !== 'whatsapp') return no('template_whatsapp_only', TEMPLATE_WHATSAPP_ONLY_REASON)
  if (channel === 'email' && f.hasEmail === false) return no('no_email', NO_EMAIL_REASON)
  if (needsCustomerStart(channel) && f.customerStarted !== true) {
    return no('customer_not_started', `The customer has not written on ${channelLabel(channel)}, so the agent does not start the conversation.`)
  }
  // Meta's 24 hours on Instagram and Messenger: no template, no tag — nothing goes out. (WhatsApp is handled below.)
  if (hasReplyWindow(channel) && channel !== 'whatsapp' && !f.windowOpen) return no('outside_window', outsideWindowReason(channel))
  if (f.kind === 'template' && !f.hasApprovedTemplate) return no('no_template', 'No approved template to send outside the 24-hour window.')
  if (f.kind === 'template' && f.marketingLimitRecently) {
    return no('marketing_limit', 'WhatsApp held back a marketing message to this person in the last day. Trying again tomorrow.')
  }
  if (f.kind === 'template' && (f.templatesSinceCustomer ?? 0) >= MAX_TEMPLATES_WITHOUT_REPLY) {
    return no('template_limit', `${MAX_TEMPLATES_WITHOUT_REPLY} follow-up templates have gone with no reply. No more until the customer writes.`)
  }
  if (f.kind === 'template' && f.hoursSinceLastTemplate != null && f.hoursSinceLastTemplate < TEMPLATE_GAP_HOURS) {
    return no('template_gap', `The last follow-up template went less than ${TEMPLATE_GAP_HOURS / 24} days ago.`)
  }
  if (!f.windowOpen && f.kind === 'text') return no('needs_template', 'Outside 24 hours only an approved template may be sent.')
  return { allow: true }
}

/**
 * The S8 facts from what the database holds. Pure.
 *
 * A customer message newer than a Meta failure means the number does
 * receive messages again; newer than a "not interested" reading means
 * they came back, so neither holds any more.
 */
export function followUpGuardFacts(a: {
  now: Date
  lastCustomerAt: Date | null
  autoSends: Array<{ at: Date; kind: 'text' | 'template' }>
  broadcastErrors: Array<{ at: Date; message: string }>
  stage: { stage: string; at: string } | null
}): Required<Pick<SendFacts, 'notInterested' | 'metaStop' | 'marketingLimitRecently' | 'templatesSinceCustomer' | 'hoursSinceLastTemplate'>> {
  const after = (d: Date) => !a.lastCustomerAt || d > a.lastCustomerAt
  const templates = a.autoSends.filter((s) => s.kind === 'template' && after(s.at))
  const newest = templates.reduce<Date | null>((m, s) => (!m || s.at > m ? s.at : m), null)
  const errors = a.broadcastErrors.filter((e) => after(e.at))
  const has = (re: RegExp) => errors.some((e) => re.test(e.message))
  const stageAt = a.stage ? Date.parse(a.stage.at) : NaN
  return {
    notInterested: a.stage?.stage === 'not_interested' && !(a.lastCustomerAt && Number.isFinite(stageAt) && a.lastCustomerAt.getTime() > stageAt),
    metaStop: has(/\(code 131050(\.\d+)?\)/) ? 'opted_out_marketing' : has(/\(code 1310(26|30)(\.\d+)?\)/) ? 'unreachable' : null,
    marketingLimitRecently: errors.some((e) => /\(code 131049(\.\d+)?\)/.test(e.message) && a.now.getTime() - e.at.getTime() < MARKETING_LIMIT_WAIT_HOURS * 3600_000),
    templatesSinceCustomer: templates.length,
    hoursSinceLastTemplate: newest ? (a.now.getTime() - newest.getTime()) / 3600_000 : null,
  }
}
