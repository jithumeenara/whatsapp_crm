/**
 * Whether a plain text may go to the customer on the lead's recorded chat.
 * The same rules decide.ts applies when a person approves an agent draft
 * (opt-out, do-not-disturb, chats the customer must start, email address,
 * the 24-hour window) — kept here as one pure function so the decisions
 * flow and its tests state them once. Pure: no database.
 */
import { channelLabel, needsCustomerStart, normalizeChannel } from '../channels'
import { NO_EMAIL_REASON, type SendFacts } from '../limits'

export type SendBlock = { code: 'opted_out' | 'dnd' | 'customer_not_started' | 'no_email' | 'outside_window' | 'no_chat'; reason: string }

export function textSendBlock(facts: Pick<SendFacts, 'channel' | 'customerStarted' | 'hasEmail' | 'optInStatus' | 'doNotDisturb' | 'windowOpen'>): SendBlock | null {
  const channel = normalizeChannel(facts.channel)
  // STOP means stop — inside the 24-hour window too.
  if (facts.optInStatus === 'opted_out') return { code: 'opted_out', reason: 'This person asked to stop messages, so nothing can be sent.' }
  if (facts.doNotDisturb) return { code: 'dnd', reason: 'This person is marked do-not-disturb, so nothing can be sent.' }
  if (needsCustomerStart(channel) && facts.customerStarted !== true) {
    return { code: 'customer_not_started', reason: `The customer has not written on ${channelLabel(channel)}, so a message cannot be sent there.` }
  }
  if (channel === 'email' && facts.hasEmail === false) return { code: 'no_email', reason: NO_EMAIL_REASON }
  if (!facts.windowOpen) {
    return {
      code: 'outside_window',
      reason: channel === 'instagram' || channel === 'facebook'
        ? `More than 24 hours since the customer wrote on ${channelLabel(channel)} — Meta allows no message now. Reply when they write again.`
        : 'The customer last wrote over 24 hours ago, so a text cannot be sent now. Reach them another way.',
    }
  }
  return null
}
