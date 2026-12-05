/**
 * The follow gate's rules — pure, no database, no Meta, safe for the
 * browser (the builder's preview uses the defaults and card text).
 *
 * Meta facts this follows (Nov 2026):
 *  - a comment alone never says whether someone follows; Instagram returns
 *    is_user_follow_business only after the person interacts in DM (a tap
 *    counts), so the check happens on the tap, never on the comment;
 *  - Facebook Pages have no follow field for a PSID, so on Messenger the
 *    check is skipped and the content is delivered on the tap;
 *  - Instagram documents only text for private replies, Facebook allows any
 *    Send API message: the card degrades button → quick reply → plain text;
 *  - Messenger button titles are 20 characters, button text 640.
 */

export const MAX_CHECKS = 10
export const CARD_TEXT_MAX = 640
export const LABEL_MAX = 20
export const CONTENT_TEXT_MAX = 1000
export const URL_MAX = 2000

export const GATE_DEFAULTS = {
  button_label: 'Send me the link',
  recheck_label: '✅ I followed',
  not_following_text: 'Almost there! Please follow our account first, then tap the button below.',
  delivered_text: 'Here it is — thank you for following! This link is just for you.',
  expire_hours: 72,
} as const

export const FEW_SECONDS_NOTE = 'Instagram can take a few seconds to update after you follow. Then tap “✅ I followed”.'

export interface FollowGateConfig {
  card_text: string
  button_label: string
  not_following_text: string
  recheck_label: string
  delivered_text: string
  content: { kind: 'link'; url: string } | { kind: 'file'; file_id: string } | { kind: 'text'; text: string }
  require_follow: boolean
  expire_hours: number
}

export type TapDecision = 'deliver' | 'ask_follow' | 'capped' | 'closed'

export interface OutMessage {
  variant: 'card' | 'quick_reply' | 'text'
  message: Record<string, unknown>
  /** What the Inbox shows for this message. */
  inboxText: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/g

function text(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const t = v.replace(CONTROL, '').trim()
  return t ? t.slice(0, max) : null
}

/** An https address only (no javascript:, no plain http, no credentials). */
export function safeContentUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > URL_MAX) return null
  try {
    const u = new URL(v.trim())
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.')) return null
    return u.toString()
  } catch {
    return null
  }
}

export function isFileId(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v)
}

/** The step's settings with defaults, or null when nothing could be delivered. */
export function normalizeGateConfig(raw: unknown): FollowGateConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const card = text(r.card_text, CARD_TEXT_MAX)
  if (!card) return null
  const c = (r.content && typeof r.content === 'object' ? r.content : {}) as Record<string, unknown>
  let content: FollowGateConfig['content'] | null = null
  if (c.kind === 'link') {
    const url = safeContentUrl(c.url)
    if (url) content = { kind: 'link', url }
  } else if (c.kind === 'file') {
    if (isFileId(c.file_id)) content = { kind: 'file', file_id: c.file_id.toLowerCase() }
  } else if (c.kind === 'text') {
    const t = text(c.text, CONTENT_TEXT_MAX)
    if (t) content = { kind: 'text', text: t }
  }
  if (!content) return null
  const hours = typeof r.expire_hours === 'number' && Number.isFinite(r.expire_hours) ? Math.round(r.expire_hours) : GATE_DEFAULTS.expire_hours
  return {
    card_text: card,
    button_label: text(r.button_label, LABEL_MAX) ?? GATE_DEFAULTS.button_label,
    recheck_label: text(r.recheck_label, LABEL_MAX) ?? GATE_DEFAULTS.recheck_label,
    not_following_text: text(r.not_following_text, CARD_TEXT_MAX) ?? GATE_DEFAULTS.not_following_text,
    delivered_text: text(r.delivered_text, CARD_TEXT_MAX) ?? GATE_DEFAULTS.delivered_text,
    content,
    require_follow: r.require_follow !== false,
    expire_hours: Math.min(720, Math.max(1, hours)),
  }
}

/** Only Instagram has a follow field (Meta's User Profile API). */
export function followCheckNeeded(cfg: Pick<FollowGateConfig, 'require_follow'>, channel: string): boolean {
  return cfg.require_follow && channel === 'instagram'
}

/**
 * What a tap does. `claimed`: the atomic check counter accepted this tap
 * (under the cap, gate open, inside the week). `checks`: the count after it
 * (or the stored count when refused). `follows`: Meta's answer, null when
 * it could not tell — never treated as yes.
 */
export function decideTap(i: {
  status: string; claimed: boolean; checks: number; requireFollow: boolean; channel: string; follows: boolean | null
}): TapDecision {
  if (i.status === 'expired' || i.status === 'failed') return 'closed'
  if (!i.claimed) return i.checks >= MAX_CHECKS ? 'capped' : 'closed'
  if (!followCheckNeeded({ require_follow: i.requireFollow }, i.channel)) return 'deliver'
  return i.follows === true ? 'deliver' : 'ask_follow'
}

function buttonCard(body: string, label: string, payload: string): Record<string, unknown> {
  return {
    attachment: {
      type: 'template',
      payload: { template_type: 'button', text: body.slice(0, CARD_TEXT_MAX), buttons: [{ type: 'postback', title: label, payload }] },
    },
  }
}

function quickReply(body: string, label: string, payload: string): Record<string, unknown> {
  return { text: body.slice(0, 1000), quick_replies: [{ content_type: 'text', title: label, payload }] }
}

/** The private reply: button card, then quick reply, then plain "Reply SEND". */
export function gateCardMessages(cfg: FollowGateConfig, payload: string): OutMessage[] {
  const typed = `${cfg.card_text}\n\nReply SEND to get it.`
  return [
    { variant: 'card', message: buttonCard(cfg.card_text, cfg.button_label, payload), inboxText: `${cfg.card_text}\n[${cfg.button_label}]` },
    { variant: 'quick_reply', message: quickReply(cfg.card_text, cfg.button_label, payload), inboxText: `${cfg.card_text}\n[${cfg.button_label}]` },
    { variant: 'text', message: { text: typed.slice(0, 1000) }, inboxText: typed },
  ]
}

/** "Follow first" with the re-check button. `unknown`: Meta could not tell. */
export function recheckMessages(cfg: FollowGateConfig, payload: string, unknown: boolean): OutMessage[] {
  const lead = unknown ? 'We could not check just now.' : cfg.not_following_text
  const body = unknown ? `${lead} ${FEW_SECONDS_NOTE}` : `${lead}\n\n${FEW_SECONDS_NOTE}`
  const typed = `${lead}\n\nAfter you follow, reply SEND.`
  return [
    { variant: 'card', message: buttonCard(body, cfg.recheck_label, payload), inboxText: `${body}\n[${cfg.recheck_label}]` },
    { variant: 'quick_reply', message: quickReply(body, cfg.recheck_label, payload), inboxText: `${body}\n[${cfg.recheck_label}]` },
    { variant: 'text', message: { text: typed.slice(0, 1000) }, inboxText: typed },
  ]
}

export const CAPPED_TEXT = 'You have tried a few times. Please wait a little and message us here — our team will help you.'

/** The delivery message: the one-time link, or the text itself. */
export function deliveryText(cfg: FollowGateConfig, url: string | null): string {
  if (cfg.content.kind === 'text') return `${cfg.delivered_text}\n\n${cfg.content.text}`.slice(0, 1000)
  return `${cfg.delivered_text}\n${url ?? ''}`.trim().slice(0, 1000)
}

/** A /dl/ link: open once per browser, never after expiry. */
export function linkOutcome(
  row: { expires_at: Date | string; device_hash: string | null } | null,
  deviceHash: string | null,
  now: Date,
): 'open' | 'expired' | 'forwarded' | 'not_found' {
  if (!row) return 'not_found'
  if (new Date(row.expires_at).getTime() <= now.getTime()) return 'expired'
  if (row.device_hash && row.device_hash !== deviceHash) return 'forwarded'
  return 'open'
}

/** "SEND" typed back after the plain-text card. */
export function isSendWord(t: unknown): boolean {
  return typeof t === 'string' && /^\s*send\s*[.!]*\s*$/i.test(t)
}

/**
 * Comment trigger scope: `media_id` (one post) and/or `media_ids` (a list).
 * None chosen = every post. An ad's comment carries the ad's media id and
 * the original post's id; either matches.
 */
export function mediaScopeMatches(cfg: unknown, vars: unknown): boolean {
  const c = (cfg ?? {}) as { media_id?: unknown; media_ids?: unknown }
  const ids = new Set<string>()
  if (typeof c.media_id === 'string' && c.media_id.trim()) ids.add(c.media_id.trim())
  if (Array.isArray(c.media_ids)) for (const v of c.media_ids) if (typeof v === 'string' && v.trim()) ids.add(v.trim())
  if (ids.size === 0) return true
  const v = (vars ?? {}) as { media_id?: unknown; post_id?: unknown }
  return [v.media_id, v.post_id].some((x) => typeof x === 'string' && ids.has(x))
}

/** Link-preview robots (Instagram/Messenger fetch a link to show a preview). */
export function isPreviewBot(ua: string | null): boolean {
  if (!ua) return true
  return /facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|whatsapp|telegrambot|twitterbot|slackbot|discordbot|linkedinbot|skypeuripreview|embedly|googlebot|bingbot|applebot|\bbot\b|crawler|spider|preview/i.test(ua)
}
