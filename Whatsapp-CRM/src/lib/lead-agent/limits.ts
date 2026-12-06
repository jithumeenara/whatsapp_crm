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
}

export type SendVerdict = { allow: true } | { allow: false; code: string; reason: string }

const no = (code: string, reason: string): SendVerdict => ({ allow: false, code, reason })

export function checkAutoSend(f: SendFacts): SendVerdict {
  if (f.mode !== 'autopilot') return no('mode', 'Autopilot is not switched on, so this stays a draft for your team.')
  if (f.optInStatus === 'opted_out') return no('opted_out', 'This person asked to stop messages.')
  if (f.doNotDisturb) return no('dnd', 'This person is marked do-not-disturb.')
  if (f.leadStatus === 'closed' || f.leadLost || f.leadWon) return no('closed', 'The lead is already won or lost.')
  if (f.customerRepliedSinceAuto || f.lastSender === 'customer') {
    return no('customer_replied', 'The customer wrote last, so a person should answer them.')
  }
  if (f.humanActiveRecently) return no('human_active', 'A team member is already talking to this customer.')
  if (!f.inWorkingHours) return no('outside_hours', 'Outside the team working hours.')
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
  if (!f.windowOpen && f.kind === 'text') return no('needs_template', 'Outside 24 hours only an approved template may be sent.')
  return { allow: true }
}
