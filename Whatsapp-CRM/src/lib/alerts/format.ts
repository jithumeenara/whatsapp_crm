/**
 * One look for every alert the team receives, so it can be read at a glance.
 *
 *   🟠 *Title*                      header: an emoji for how urgent, then who/what
 *
 *   *What happened, in one line*    the headline, bold
 *   Lead: Anu                       a few short labelled lines
 *   Waiting: since 4 Dec, 2:30 pm (3 h)
 *
 *   *What to do:*                   one or two concrete actions
 *   1. Open the lead and …
 *
 *   [ Open lead ]                   a button, only where it helps
 *
 * Pure: no database, no network, no clock. The same input gives a separate
 * shape for each channel:
 *
 *   telegram  HTML, every value escaped (< > &), with an inline keyboard of
 *             URL buttons.
 *   whatsapp  *bold* text, every value stripped of * _ ~ ` so a name cannot
 *             break the formatting, as an interactive "cta_url" message
 *             (header, body, one button) plus a plain-text version with the
 *             link on its own line, for when that cannot be used.
 *
 * Rules shared by both: body under 900 characters, each value under 160,
 * only absolute https:// links, and nothing but what the caller passes in
 * (so a caller that never passes a phone number can never leak one).
 *
 * Generic on purpose: the handover, new-contact, Data Store and brief
 * alerts can use it later; today the AI agents do (src/lib/ai-agents).
 */
import { cutText } from '@/lib/safe-cut'

export type AlertTone = 'error' | 'warn' | 'info' | 'success'

export interface AlertFieldLine {
  label: string
  value: string
}

export interface AlertButton {
  text: string
  url: string
}

export interface AlertInput {
  tone: AlertTone
  /** Header text after the emoji, e.g. "Lead AI — stuck". */
  title: string
  /** One line: what happened. */
  headline: string
  fields: AlertFieldLine[]
  /** Longer free text kept whole (up to 1500 characters) on Telegram, after the fields; WhatsApp shows
   *  its first 400 characters. For text from outside (e.g. a Meta notice) that must not be cut to a headline. */
  detail?: string
  /** One or two concrete things to do. */
  actions?: string[]
  /** At most two are used; WhatsApp can show only the first as a button. */
  buttons?: AlertButton[]
}

export interface TelegramAlert {
  /** parse_mode HTML. */
  html: string
  replyMarkup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> }
}

export interface WhatsAppAlert {
  /** Plain header (WhatsApp headers cannot be bold). Up to 60 characters. */
  header: string
  /** Body with *bold* and line breaks. */
  body: string
  /** The one button of an interactive cta_url message. */
  button?: AlertButton
  /** The same alert as one text message, link on its own line. */
  plain: string
}

export interface FormattedAlert {
  telegram: TelegramAlert
  whatsapp: WhatsAppAlert
}

export const TONE_EMOJI: Record<AlertTone, string> = { error: '🔴', warn: '🟠', info: '🟡', success: '🟢' }

export const MAX_BODY = 900
export const MAX_VALUE = 160
/** Room for a `detail` (1500) plus the headline and fields, still under Telegram's 4096. */
const MAX_BODY_DETAIL = 2600
const MAX_DETAIL = 1500
const MAX_DETAIL_WHATSAPP = 400
const MAX_TITLE = 60
const MAX_BUTTON_TEXT = 20
const MAX_ACTIONS = 2
const MAX_BUTTONS = 2

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

function squash(v: string, max: number): string {
  const t = cutText(String(v ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim(), Number.MAX_SAFE_INTEGER)
  if (Array.from(t).length <= max) return t
  return `${cutText(t, Math.max(1, max - 1)).trimEnd()}…`
}

/** Telegram HTML: everything a customer typed is text, never markup. */
export function escapeTelegram(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** WhatsApp: remove the characters that start bold, italic, strike or code. */
export function cleanWhatsApp(v: string): string {
  return v.replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim()
}

/** Only an absolute https link with a host, no spaces or angle brackets. */
export function safeHttpsUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null
  const t = u.trim()
  if (!/^https:\/\/[^\s<>"']+$/i.test(t)) return null
  try {
    const url = new URL(t)
    return url.protocol === 'https:' && url.hostname ? url.toString() : null
  } catch {
    return null
  }
}

interface Clean {
  tone: AlertTone
  title: string
  headline: string
  fields: AlertFieldLine[]
  detail: string
  actions: string[]
  buttons: AlertButton[]
}

function prepare(input: AlertInput): Clean {
  const buttons: AlertButton[] = []
  for (const b of input.buttons ?? []) {
    const url = safeHttpsUrl(b?.url)
    const text = squash(b?.text ?? '', MAX_BUTTON_TEXT)
    if (url && text && !buttons.some((x) => x.url === url)) buttons.push({ text, url })
    if (buttons.length >= MAX_BUTTONS) break
  }
  return {
    tone: input.tone in TONE_EMOJI ? input.tone : 'info',
    title: squash(input.title, MAX_TITLE) || 'Alert',
    headline: squash(input.headline, MAX_VALUE),
    fields: (input.fields ?? [])
      .map((f) => ({ label: squash(f?.label ?? '', 30), value: squash(f?.value ?? '', MAX_VALUE) }))
      .filter((f) => f.label && f.value),
    detail: squash(input.detail ?? '', MAX_DETAIL),
    actions: (input.actions ?? []).map((a) => squash(a, MAX_VALUE)).filter(Boolean).slice(0, MAX_ACTIONS),
    buttons,
  }
}

/**
 * Builds the body line by line and stops adding lines once 900 characters
 * would be passed, dropping from the bottom (actions last) so the headline
 * and the first fields always survive.
 */
function assemble(sections: string[][], max = MAX_BODY): string {
  const blocks: string[] = []
  let used = 0
  for (const block of sections) {
    if (block.length === 0) continue
    const lines: string[] = []
    for (const line of block) {
      const add = line.length + 1
      if (used + add > max && (lines.length > 0 || blocks.length > 0)) break
      lines.push(line)
      used += add
    }
    if (lines.length === 0) break
    blocks.push(lines.join('\n'))
    used += 1 // the blank line between blocks
  }
  const out = blocks.join('\n\n')
  return out.length > max ? `${cutText(out, max - 1).trimEnd()}…` : out
}

export function formatAlert(input: AlertInput): FormattedAlert {
  const a = prepare(input)
  const emoji = TONE_EMOJI[a.tone]

  // ── Telegram (HTML) ──
  const tgSections: string[][] = [
    [
      ...(a.headline ? [`<b>${escapeTelegram(a.headline)}</b>`] : []),
      ...a.fields.map((f) => `${escapeTelegram(f.label)}: ${escapeTelegram(f.value)}`),
    ],
    a.detail ? [escapeTelegram(a.detail)] : [],
    a.actions.length ? ['<b>What to do:</b>', ...a.actions.map((x, i) => `${i + 1}. ${escapeTelegram(x)}`)] : [],
  ]
  const tgBody = assemble(tgSections, a.detail ? MAX_BODY_DETAIL : MAX_BODY)
  const html = `${emoji} <b>${escapeTelegram(a.title)}</b>${tgBody ? `\n\n${tgBody}` : ''}`
  const telegram: TelegramAlert = { html }
  if (a.buttons.length > 0) telegram.replyMarkup = { inline_keyboard: [a.buttons.map((b) => ({ text: b.text, url: b.url }))] }

  // ── WhatsApp (*bold*) ──
  const [first, ...rest] = a.buttons
  const waSections: string[][] = [
    [
      ...(a.headline ? [`*${cleanWhatsApp(a.headline)}*`] : []),
      ...a.fields.map((f) => `${cleanWhatsApp(f.label)}: ${cleanWhatsApp(f.value)}`),
    ],
    a.detail ? [cleanWhatsApp(squash(a.detail, MAX_DETAIL_WHATSAPP))] : [],
    a.actions.length ? ['*What to do:*', ...a.actions.map((x, i) => `${i + 1}. ${cleanWhatsApp(x)}`)] : [],
    // WhatsApp shows one button; other links go in the text.
    rest.map((b) => `${cleanWhatsApp(b.text)}: ${b.url}`),
  ]
  const waBody = assemble(waSections)
  const header = squash(`${emoji} ${cleanWhatsApp(a.title)}`, MAX_TITLE)
  const plainHead = `${emoji} *${cleanWhatsApp(a.title)}*`
  const plain = [plainHead, waBody, first ? first.url : ''].filter(Boolean).join('\n\n')
  const whatsapp: WhatsAppAlert = { header, body: waBody || cleanWhatsApp(a.title), plain }
  if (first) whatsapp.button = first

  return { telegram, whatsapp }
}
