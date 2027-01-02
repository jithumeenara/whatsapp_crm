/**
 * Lead AI "ask the owner when stuck" — the shared contract between the
 * decision core (src/lib/lead-agent/decisions/core.ts) and the channel
 * adapters (Telegram / WhatsApp / in-app). Types only, plus the button
 * payload format. Spec: docs/plans/lead-ai-advanced-plan.md §1b.
 */

export type DecisionKind = 'make_lead' | 'assign' | 'unknown_answer' | 'stuck_lead' | 'merge_contact' | 'big_lead' | 'auto_rule' | 'auto_done'
export type DecisionStatus = 'pending' | 'snoozed' | 'answered' | 'defaulted' | 'expired' | 'cancelled'
export type DecisionLevel = 'owner' | 'supervisor'
export type AnswerChannel = 'telegram' | 'whatsapp' | 'app'

/** Fixed option keys. Agent picks use `agent:<userId>`. */
export type OptionKey =
  | 'make_lead' | 'not_lead' | 'write_reply'
  | 'pool' | `agent:${string}`
  | 'reply_now' | 'assign_someone' | 'not_now'
  | 'snooze_30' | 'snooze_60'
  | 'send_reply' | 'send_reply_save' | 'edit_reply'
  | 'merge_contacts' | 'not_same'
  | 'call_owner' | 'call_me'
  | 'auto_yes' | 'auto_no' | 'auto_ok' | 'auto_undo'

export interface DecisionOption {
  key: OptionKey
  /** Short label that fits a WhatsApp button (≤20 chars) — adapters may trim. */
  label: string
  recommended?: boolean
  /** An agent pick: this person is online and on shift now (WhatsApp offers only these, at most three). */
  online?: boolean
  /** One short reason shown with the recommended option. */
  why?: string
  /** An agent pick: their first name, for the line about them. */
  person?: string
  /** An agent pick: one short line about them when asked (on a call, usual reply time, shift end); at most 72 characters. */
  detail?: string
}

/** What an adapter needs to render one ask. No phone numbers, first names only. */
export interface DecisionAsk {
  decisionId: string
  accountId: string
  kind: DecisionKind
  urgent: boolean
  level: DecisionLevel
  headline: string
  fields: Array<{ label: string; value: string }>
  options: DecisionOption[]
  leadId: string | null
  conversationId: string | null
  /** For unknown_answer: the customer's question, numbers masked. */
  customerQuestion?: string
  /** For the Send/Edit confirmation step: the reply the owner wrote. */
  pendingReply?: string
  /** Which typed reply the Send / Edit buttons belong to: a newer reply makes the older buttons refuse. */
  pendingVersion?: number
}

/** Who is answering, already verified by the adapter as a linked active member. */
export interface DecisionActor {
  userId: string
  firstName: string
  /** 'auto': the agent itself, answering with its own suggestion in the name of the person who allowed it (learn.ts). */
  via: AnswerChannel | 'auto'
}

export type AnswerResult =
  | { ok: true; message: string; /** Present when the adapter must show a follow-up ask (e.g. Send/Edit). */ next?: DecisionAsk }
  | { ok: false; code: 'not_found' | 'already_decided' | 'expired' | 'not_allowed' | 'bad_option' | 'blocked' | 'conflict' | 'error'; message: string }

/** Core entry points the adapters call (implemented in core.ts). */
export interface DecisionCore {
  /** A button press / in-app click. Atomic: exactly one answer wins. */
  answer(args: { accountId: string; decisionId: string; option: OptionKey; actor: DecisionActor; /** Send / Edit only: the reply version the pressed button was made for. */ pendingVersion?: number }): Promise<AnswerResult>
  /** A typed or transcribed reply to an unknown_answer ask (always followed by a Send/Edit confirmation). */
  answerWithText(args: { accountId: string; decisionId: string; text: string; actor: DecisionActor }): Promise<AnswerResult>
  /** Was this user one of the people asked (owner/admin, or supervisor once escalated)? */
  mayAnswer(args: { accountId: string; decisionId: string; userId: string }): Promise<boolean>
  /** Adapters record the message id they sent, so replies and edits can be matched. */
  rememberMessage(args: { accountId: string; decisionId: string; channel: 'telegram' | 'whatsapp'; recipientKey: string; messageId: string }): Promise<void>
  /** Find the open decision an incoming reply refers to (Telegram reply_to_message id / WhatsApp context id). */
  findByMessage(args: { accountId: string; channel: 'telegram' | 'whatsapp'; recipientKey: string; messageId: string }): Promise<string | null>
}

/** Adapters the core calls to deliver asks (implemented in channels.ts). */
export interface DecisionDelivery {
  /** Send one ask (or a batch) to every recipient on Telegram / WhatsApp. Never throws. */
  deliver(args: { accountId: string; asks: DecisionAsk[]; recipients: Array<{ userId: string; level: DecisionLevel }> }): Promise<{ delivered: number }>
  /** After a decision: replace the buttons with "✅ <choice> — decided by <name>". Never throws. */
  markDecided(args: { accountId: string; decisionId: string; summary: string }): Promise<void>
}

/**
 * Button payload: `lad:<ref>:<opt>:<sig>` — ≤64 bytes for Telegram callback_data.
 *  ref = first 12 hex chars of the decision uuid (dashes removed)
 *  opt = index into DecisionAsk.options
 *  sig = 10 chars base64url HMAC-SHA256 over `${decisionId}:${opt}:${recipientKey}`
 * Sign/verify live in tokens.ts (key derived from NEXTAUTH_SECRET).
 */
export const BUTTON_PREFIX = 'lad:'
