/**
 * Which chat channels the Lead AI agent reads and sends on, and each one's
 * rules. Pure: no database, no next/server.
 *
 *   whatsapp   24-hour window; outside it only an approved template.
 *   instagram  Meta's 24-hour window; outside it nothing is sent (no
 *   facebook   human-agent tag), so the draft is skipped with a reason.
 *   telegram   no window, but only a chat the customer started.
 *   website    same as Telegram.
 *   email      no window; plain text, and only a conversation the customer
 *              started: an outbound-only email thread is never cold-emailed.
 *
 * Templates exist only on WhatsApp. SMS and RCS are not agent channels.
 */

export const AGENT_CHANNELS = ['whatsapp', 'instagram', 'facebook', 'telegram', 'website', 'email'] as const
export type AgentChannel = (typeof AGENT_CHANNELS)[number]

export function normalizeChannel(value: string | null | undefined): AgentChannel {
  return (AGENT_CHANNELS as readonly string[]).includes(value ?? '') ? (value as AgentChannel) : 'whatsapp'
}

const LABEL: Record<AgentChannel, string> = {
  whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Messenger', telegram: 'Telegram', website: 'the website chat', email: 'email',
}
export const channelLabel = (c: AgentChannel): string => LABEL[c]

/** Channels where the customer's last message opens a 24-hour reply window. */
export const hasReplyWindow = (c: AgentChannel): boolean => c === 'whatsapp' || c === 'instagram' || c === 'facebook'

/** Channels where only a chat the customer started may be written to by the agent (Telegram, website, email). */
export const needsCustomerStart = (c: AgentChannel): boolean => c === 'telegram' || c === 'website' || c === 'email'

/** Why a text cannot go out on Instagram or Messenger once Meta's 24 hours have passed. */
export const outsideWindowReason = (c: AgentChannel): string =>
  `${LABEL[c]} only allows a reply within 24 hours of the customer's last message. Nothing was sent; it can go out once the customer writes again.`

export const TEMPLATE_WHATSAPP_ONLY_REASON = 'Templates exist only on WhatsApp.'

/** Why a follow-up cannot be chosen outside 24 hours on WhatsApp when no template was picked in Settings. */
export const NO_TEMPLATE_REASON = 'Outside 24 hours only an approved template can be sent — choose a follow-up template in Settings → AI Agents'
