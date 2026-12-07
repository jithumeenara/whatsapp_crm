/**
 * Answers to Lead AI decisions coming back from Telegram and WhatsApp.
 *
 * Two entry points, shared by both channels:
 *  - handleDecisionButton: a button / list row whose id starts with "lad:".
 *  - handleDecisionReply:  a typed or voice reply to a remembered ask message.
 *
 * Every answer passes the same gate, in this order:
 *  1. the payload has the exact shape (tokens.ts);
 *  2. the sender is a linked, active Admin Chat member of THIS account, inside
 *     their access dates, not "reports" scope, still owner/admin/supervisor
 *     (access.ts) — anyone else gets "This button isn't for you";
 *  3. the decision is found by reference inside this account;
 *  4. the signature is right for THIS decision, THIS option and THIS person
 *     (a forwarded button pressed by someone else fails here);
 *  5. a supervisor must have been asked (core.mayAnswer);
 *  then the core decides atomically who wins.
 *
 * What staff see is only the core's message or one of the plain sentences
 * here — never an error from a library. Nothing here throws.
 */

import type { AnswerChannel, DecisionAsk, DecisionCore } from './contract'
import { findStaffMember, type StaffChannel, type StaffMember } from './access'
import { candidatesByRef } from './lookup'
import { optionFromCode, parseButton, splitCode, verifyButton } from './tokens'
import { hasMinRole } from '@/lib/auth/roles'

export const MAX_REPLY_CHARS = 1000

export const SAY = {
  invalid: "This button isn't valid any more.",
  notForYou: "This button isn't for you.",
  gone: "This question isn't available any more.",
  badOption: "That choice isn't available any more.",
  failed: 'Something went wrong. Please try again, or answer in the CRM.',
  noAudio: "I couldn't hear that. Please type your reply.",
  tooLong: `That reply is too long. Please keep it under ${MAX_REPLY_CHARS} characters.`,
} as const

export interface HandledAnswer {
  text: string
  /** A follow-up ask (Send / Edit) to show to this one person. */
  next?: DecisionAsk
  /** True when the pressed message's own buttons should now be removed (the answer moved on to a next step). */
  clearButtons?: boolean
}

async function getCore(): Promise<DecisionCore> {
  return (await import('@/lib/lead-agent/decisions/core')).core
}

function actorFor(m: StaffMember, via: AnswerChannel) {
  return { userId: m.userId, firstName: m.firstName, via }
}

/** A supervisor may answer only an ask that reached supervisors; owners and admins always may. */
async function mayAnswer(core: DecisionCore, accountId: string, decisionId: string, m: StaffMember): Promise<boolean> {
  if (hasMinRole(m.role, 'admin')) return true
  return core.mayAnswer({ accountId, decisionId, userId: m.userId })
}

export async function handleDecisionButton(args: {
  accountId: string
  channel: StaffChannel
  /** Telegram user id, or the sender's WhatsApp number. */
  senderKey: string
  payload: string
  now?: Date
}): Promise<HandledAnswer> {
  try {
    const parts = parseButton(args.payload)
    if (!parts) return { text: SAY.invalid }
    const member = await findStaffMember(args.accountId, args.channel, args.senderKey, args.now)
    if (!member) return { text: SAY.notForYou }

    const candidates = await candidatesByRef(args.accountId, parts.ref)
    if (candidates.length === 0) return { text: SAY.gone }
    // The button is signed for the option it meant when it was sent. One signed before that was added
    // (no option key in it) is still accepted, so questions already on people's phones keep working.
    const { base, version } = splitCode(parts.code)
    const match = candidates.find((c) => {
      const key = optionFromCode(base, c.options)
      return (key !== null && verifyButton(args.payload, c.id, member.recipientKey, key) !== null) || verifyButton(args.payload, c.id, member.recipientKey) !== null
    })
    if (!match) return { text: SAY.notForYou }
    const option = optionFromCode(base, match.options)
    if (!option) return { text: SAY.badOption }

    const core = await getCore()
    if (!(await mayAnswer(core, args.accountId, match.id, member))) return { text: SAY.notForYou }
    const result = await core.answer({ accountId: args.accountId, decisionId: match.id, option, actor: actorFor(member, args.channel), ...(version > 0 ? { pendingVersion: version } : {}) })
    if (!result.ok) return { text: result.message || SAY.failed }
    return { text: result.message, ...(result.next ? { next: result.next, clearButtons: true } : {}) }
  } catch (err) {
    console.error('[lead-decisions] button handling failed:', err instanceof Error ? err.message : err)
    return { text: SAY.failed }
  }
}

/**
 * A reply to an ask message. `handled: false` means "not mine" — no member,
 * no remembered ask behind that message — and the message goes on to Admin
 * Chat and everything else exactly as before.
 */
export async function handleDecisionReply(args: {
  accountId: string
  channel: StaffChannel
  senderKey: string
  /** Telegram reply_to_message id / WhatsApp context id. */
  repliedToMessageId: string
  text?: string | null
  /** A voice note's bytes, loaded only when the reply turns out to be to an ask. */
  audio?: () => Promise<{ buffer: Buffer; mimeType: string }>
  /** Called once the reply is known to be for an ask: false means this very message was already handled. */
  claim?: () => Promise<boolean>
  now?: Date
}): Promise<{ handled: false } | ({ handled: true } & HandledAnswer)> {
  try {
    if (!args.repliedToMessageId || (!args.text?.trim() && !args.audio)) return { handled: false }
    const member = await findStaffMember(args.accountId, args.channel, args.senderKey, args.now)
    if (!member) return { handled: false }
    const core = await getCore()
    const decisionId = await core.findByMessage({
      accountId: args.accountId,
      channel: args.channel,
      recipientKey: member.recipientKey,
      messageId: args.repliedToMessageId,
    })
    if (!decisionId) return { handled: false }
    if (args.claim && !(await args.claim())) return { handled: true, text: '' }

    let text = (args.text ?? '').trim()
    if (!text && args.audio) {
      const clip = await args.audio().catch((err) => {
        console.error('[lead-decisions] voice download failed:', err instanceof Error ? err.message : err)
        return null
      })
      const { transcribeForAdmin } = await import('@/lib/admin-chat/voice')
      const heard = clip ? await transcribeForAdmin(args.accountId, clip).catch(() => null) : null
      if (!heard) return { handled: true, text: SAY.noAudio }
      text = heard.trim()
    }
    if (!text) return { handled: false }
    if (text.length > MAX_REPLY_CHARS) return { handled: true, text: SAY.tooLong }

    if (!(await mayAnswer(core, args.accountId, decisionId, member))) return { handled: true, text: SAY.notForYou }
    const result = await core.answerWithText({ accountId: args.accountId, decisionId, text, actor: actorFor(member, args.channel) })
    if (!result.ok) return { handled: true, text: result.message || SAY.failed }
    return { handled: true, text: result.message, ...(result.next ? { next: result.next } : {}) }
  } catch (err) {
    console.error('[lead-decisions] reply handling failed:', err instanceof Error ? err.message : err)
    return { handled: false }
  }
}

/**
 * WhatsApp: everything the webhook needs for a message from a number that may
 * be staff. Returns true when the message was a decision answer (the caller
 * stops there); false hands it on untouched to Admin Chat and the customer path.
 */
export async function handleWhatsAppStaffMessage(args: {
  accountId: string
  senderPhone: string
  /** interactive.button_reply.id / list_reply.id, when it starts with "lad:". */
  buttonId?: string | null
  /** message.context.id — the message a text / audio quotes. */
  repliedToMessageId?: string | null
  text?: string | null
  audio?: () => Promise<{ buffer: Buffer; mimeType: string }>
  /** Meta's id for this message with a "lad:" prefix: a webhook delivered twice is acted on once. */
  messageKey?: string
  /** Plain text back to the sender, from the number they wrote to. */
  send: (text: string) => Promise<void>
  /** That number's credentials, for the follow-up ask. */
  from: { phoneNumberId: string; accessToken: string }
}): Promise<boolean> {
  try {
    let outcome: HandledAnswer | null = null
    const key = args.messageKey
    const claim = key ? async () => (await import('./seen')).claimWhatsAppMessage(args.accountId, key) : undefined
    if (args.buttonId && args.buttonId.startsWith('lad:')) {
      if (claim && !(await claim())) return true
      outcome = await handleDecisionButton({ accountId: args.accountId, channel: 'whatsapp', senderKey: args.senderPhone, payload: args.buttonId })
    } else if (args.repliedToMessageId) {
      const r = await handleDecisionReply({
        accountId: args.accountId,
        channel: 'whatsapp',
        senderKey: args.senderPhone,
        repliedToMessageId: args.repliedToMessageId,
        text: args.text,
        audio: args.audio,
        claim,
      })
      if (!r.handled) return false
      outcome = r
    }
    if (!outcome) return false
    if (outcome.text) await args.send(outcome.text).catch((err) => console.error('[lead-decisions] WhatsApp reply failed:', err instanceof Error ? err.message : err))
    if (outcome.next) {
      const { deliverToMember } = await import('./channels')
      await deliverToMember({ accountId: args.accountId, ask: outcome.next, channel: 'whatsapp', senderKey: args.senderPhone, from: args.from })
    }
    return true
  } catch (err) {
    console.error('[lead-decisions] WhatsApp staff message failed:', err instanceof Error ? err.message : err)
    return false
  }
}
