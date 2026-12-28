/**
 * What an ask looks like on Telegram and WhatsApp. Pure apart from signing
 * the buttons (tokens.ts): no database, no network — so every limit is
 * tested on its own (render.test.ts).
 *
 *  Telegram  text from formatAlert (HTML, every value escaped) + an inline
 *            keyboard: one button per option, the recommended one starts
 *            with ⭐; a batch is one row per item.
 *  WhatsApp  3 options or fewer: reply buttons (title ≤ 20). More options,
 *            or a batch: a list (≤ 10 rows, title ≤ 24, description ≤ 72).
 *            Outside the 24-hour window: text with an "Open lead" link only.
 *
 * No phone number ever appears in the text: long digit runs become …1234.
 */

import { escapeTelegram, formatAlert, type AlertInput } from '@/lib/alerts/format'
import type { DecisionAsk, DecisionOption } from './contract'
import { optionCode, signButton } from './tokens'

/** A batch message carries at most this many decisions. */
export const MAX_BATCH = 5
const LIMITS = { waButton: 20, waRowTitle: 24, waRowDesc: 72, waBody: 1024, waRows: 10, tgButton: 40, previewTelegram: 700 }

/** A long number (a phone number, an id) is cut to its last four digits. */
export function maskNumbers(text: string): string {
  return String(text ?? '').replace(/\+?\d[\d\s-]{5,}\d/g, (run) => {
    const digits = run.replace(/\D/g, '')
    return digits.length >= 7 ? `…${digits.slice(-4)}` : run
  })
}

function cut(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`
}

const tidy = (text: string) => maskNumbers(text).replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim()

const isSnooze = (o: DecisionOption) => o.key === 'snooze_30' || o.key === 'snooze_60'

const isTyped = (ask: DecisionAsk) => ask.options.some((o) => o.key === 'edit_reply')
/** The choices a batch shows for one ask: a typed reply keeps Send, Send + save and Edit; the rest show two. */
function batchChoices(ask: DecisionAsk): DecisionOption[] {
  const all = ask.options.filter((x) => !isSnooze(x))
  return all.slice(0, isTyped(ask) ? 3 : 2)
}

function label(o: DecisionOption, max: number): string {
  // WhatsApp's button title holds 20 characters: the long name would be cut mid-word.
  const text = o.key === 'send_reply_save' && max < 24 ? 'Send + save' : tidy(o.label)
  return cut(`${o.recommended ? '⭐ ' : ''}${text}`, max)
}

export interface Links {
  leadUrl: string | null
  chatUrl: string | null
}

function linkOf(links: Links): { text: string; url: string } | null {
  if (links.leadUrl) return { text: 'Open lead', url: links.leadUrl }
  if (links.chatUrl) return { text: 'Open chat', url: links.chatUrl }
  return null
}

function itemName(ask: DecisionAsk): string {
  const f = ask.fields.find((x) => /^(lead|chat|customer|contact|name)$/i.test(x.label.trim()))
  const full = tidy(f?.value ?? ask.headline)
  return full.split(' ')[0] || 'Chat'
}

/** "Anu: On a call · until 6:00 PM" for each person offered that has a line. */
export function peopleLines(options: DecisionOption[]): Array<{ label: string; value: string }> {
  const lines = options
    .filter((o) => o.key.startsWith('agent:') && typeof o.person === 'string' && typeof o.detail === 'string')
    .map((o) => ({ label: cut(tidy(o.person as string), 16), value: cut(tidy(o.detail as string), LIMITS.waRowDesc) }))
    .filter((f) => f.label && f.value)
  // Two people with one first name are told apart (and a screen keying on label + value never sees a twin).
  const seen = new Map<string, number>()
  return lines.map((l) => {
    const n = (seen.get(l.label) ?? 0) + 1
    seen.set(l.label, n)
    return n === 1 ? l : { ...l, label: `${l.label} (${n})` }
  })
}

function alertInput(asks: DecisionAsk[], links: Links, extra?: { actions?: string[] }): AlertInput {
  const first = asks[0]
  const link = asks.length === 1 ? linkOf(links) : null
  if (asks.length > 1) {
    return {
      tone: asks.some((a) => a.urgent) ? 'warn' : 'info',
      title: `Lead AI — ${asks.length} quick questions`,
      headline: `${asks.length} chats need a quick decision`,
      fields: asks.map((a, i) => ({ label: String(i + 1), value: tidy(a.headline) })),
    }
  }
  const fields = first.fields.map((f) => ({ label: tidy(f.label), value: tidy(f.value) }))
  if (first.customerQuestion) fields.push({ label: 'Customer asked', value: tidy(first.customerQuestion) })
  const suggested = first.options.find((o) => o.recommended)
  if (suggested) fields.push({ label: 'Suggested', value: tidy(`${suggested.label}${suggested.why ? ` — ${suggested.why}` : ''}`) })
  // One line about each person offered (after the suggestion, so a long list never pushes it out of the message).
  // Not in the out-of-window text: it offers no choices, and the step to take must fit.
  if (!extra?.actions) fields.push(...peopleLines(first.options))
  return {
    tone: first.urgent ? 'warn' : 'info',
    title: first.level === 'supervisor' ? 'Lead AI — decision needed (escalated)' : 'Lead AI — decision needed',
    headline: tidy(first.headline),
    fields,
    ...(extra?.actions ? { actions: extra.actions } : {}),
    ...(link ? { buttons: [link] } : {}),
  }
}

/** The reply the owner wrote, shown whole (up to a limit) under the ask — formatAlert shortens its values. */
function previewOf(asks: DecisionAsk[], showTypedReply = false): string | null {
  const text = asks.length === 1 ? asks[0].pendingReply : undefined
  if (!text) return null
  // The person who typed it sees exactly what will be sent; the same text shown to anybody else stays masked.
  return (showTypedReply ? text : maskNumbers(text)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim() || null
}

// ── Telegram ───────────────────────────────────────────────────────────

export interface TelegramButton {
  text: string
  callback_data?: string
  url?: string
}

export interface TelegramRender {
  html: string
  keyboard: TelegramButton[][]
}

/** Fixed options mean the same wherever they sit; a pick of a person is signed with that person, so a changed list cannot re-point it. */
function callback(ask: DecisionAsk, o: DecisionOption, recipientKey: string): string | null {
  let code = optionCode(o.key, ask.options)
  // Send and Edit belong to one typed reply: the version in the code lets an older message's buttons refuse.
  if (code !== null && ask.pendingVersion && (o.key === 'send_reply' || o.key === 'send_reply_save' || o.key === 'edit_reply')) code += 1000 * ask.pendingVersion
  return code === null ? null : signButton({ decisionId: ask.decisionId, code, recipientKey, ...(o.key.startsWith('agent:') ? { optionKey: o.key } : {}) })
}

export interface RenderOptions {
  /** The message goes only to the person who typed the reply: show it unmasked. */
  showTypedReply?: boolean
}

export function renderTelegram(asks: DecisionAsk[], recipientKey: string, links: Links, opts: RenderOptions = {}): TelegramRender {
  const batch = asks.slice(0, MAX_BATCH)
  const formatted = formatAlert(alertInput(batch, links))
  const keyboard: TelegramButton[][] = []

  if (batch.length === 1) {
    const ask = batch[0]
    const buttons: TelegramButton[] = []
    const snoozes: TelegramButton[] = []
    for (const o of ask.options) {
      const data = callback(ask, o, recipientKey)
      if (!data) continue
      ;(isSnooze(o) ? snoozes : buttons).push({ text: label(o, LIMITS.tgButton), callback_data: data })
    }
    for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2))
    if (snoozes.length) keyboard.push(snoozes)
  } else {
    batch.forEach((ask, i) => {
      const row: TelegramButton[] = []
      // Two choices and a snooze: the row stays within three buttons.
      const choices = batchChoices(ask)
      const snooze = ask.options.find((x) => x.key === 'snooze_30')
      for (const o of snooze ? [...choices, snooze] : ask.options.filter((x) => !isSnooze(x)).slice(0, 3)) {
        const data = callback(ask, o, recipientKey)
        if (data) row.push({ text: label(isSnooze(o) ? o : { ...o, label: `${i + 1}. ${o.key === 'send_reply_save' ? 'Send + save' : o.label}` }, LIMITS.tgButton), callback_data: data })
      }
      if (row.length) keyboard.push(row)
    })
  }
  for (const row of formatted.telegram.replyMarkup?.inline_keyboard ?? []) keyboard.push(row.map((b) => ({ text: b.text, url: b.url })))

  const preview = previewOf(batch, opts.showTypedReply)
  const html = preview
    ? `${formatted.telegram.html}\n\n<b>Your reply:</b>\n${escapeTelegram(cut(preview, LIMITS.previewTelegram))}`
    : formatted.telegram.html
  return { html, keyboard }
}

// ── WhatsApp ───────────────────────────────────────────────────────────

export type WhatsAppRender =
  | { kind: 'buttons'; header: string; body: string; buttons: Array<{ id: string; title: string }> }
  | { kind: 'list'; header: string; body: string; buttonLabel: string; rows: Array<{ id: string; title: string; description?: string }> }

function waBody(formattedBody: string, link: { text: string; url: string } | null, preview: string | null): string {
  const tail = [link ? `${link.text}: ${link.url}` : '', preview ? `*Your reply:*\n${preview.replace(/[*_~`]/g, '')}` : ''].filter(Boolean).join('\n\n')
  if (!tail) return cut(formattedBody, LIMITS.waBody)
  const room = LIMITS.waBody - Array.from(tail).length - 2
  // The ask itself is kept whole where it can be; the longer reply preview gives way first.
  if (room >= Array.from(formattedBody).length) return `${formattedBody}\n\n${tail}`
  const shortTail = link ? `${link.text}: ${link.url}` : ''
  const body = cut(formattedBody, LIMITS.waBody - (shortTail ? Array.from(shortTail).length + 2 : 0))
  return shortTail ? `${body}\n\n${shortTail}` : body
}

/** WhatsApp has little room: of the people offered, the online ones (three at most; the best three when nobody is online). */
function waOptions(options: DecisionOption[]): DecisionOption[] {
  const people = options.filter((o) => o.key.startsWith('agent:'))
  if (people.length <= 3) return options
  const online = people.filter((o) => o.online)
  const keep = new Set((online.length > 0 ? online : people).slice(0, 3))
  return options.filter((o) => !o.key.startsWith('agent:') || keep.has(o))
}

export function renderWhatsApp(asks: DecisionAsk[], recipientKey: string, links: Links, opts: RenderOptions = {}): WhatsAppRender | null {
  const batch = asks.slice(0, MAX_BATCH)
  if (batch.length === 0) return null
  const formatted = formatAlert(alertInput(batch, links))
  const header = formatted.whatsapp.header

  if (batch.length > 1) {
    const rows: Array<{ id: string; title: string; description?: string }> = []
    for (const ask of batch) {
      const name = itemName(ask)
      for (const o of batchChoices(ask)) {
        const id = callback(ask, o, recipientKey)
        if (!id || rows.length >= LIMITS.waRows) continue
        const short = cut(o.key === 'send_reply_save' ? 'Send + save' : tidy(o.label), 14)
        const nameRoom = Math.max(3, LIMITS.waRowTitle - 2 - Array.from(short).length)
        rows.push({
          id,
          title: cut(`${cut(name, nameRoom)}: ${short}`, LIMITS.waRowTitle),
          description: cut(tidy(ask.headline), LIMITS.waRowDesc),
        })
      }
    }
    if (rows.length === 0) return null
    return { kind: 'list', header, body: waBody(formatted.whatsapp.body, null, null), buttonLabel: 'Choose', rows }
  }

  const ask = batch[0]
  const shown = waOptions(ask.options)
  // The message lists only the people WhatsApp offers.
  const formattedOne = shown.length === ask.options.length ? formatted : formatAlert(alertInput([{ ...ask, options: shown }], links))
  const usable = shown.map((o) => ({ o, id: callback(ask, o, recipientKey) })).filter((x): x is { o: DecisionOption; id: string } => Boolean(x.id))
  if (usable.length === 0) return null
  const body = waBody(formattedOne.whatsapp.body, linkOf(links), previewOf(batch, opts.showTypedReply))
  if (usable.length <= 3) {
    return { kind: 'buttons', header, body, buttons: usable.map((x) => ({ id: x.id, title: label(x.o, LIMITS.waButton) })) }
  }
  return {
    kind: 'list',
    header,
    body,
    buttonLabel: 'Choose',
    rows: usable.slice(0, LIMITS.waRows).map((x) => ({
      id: x.id,
      title: label(x.o, LIMITS.waRowTitle),
      ...(x.o.key.startsWith('agent:') && x.o.detail
        ? { description: cut(tidy(x.o.detail), LIMITS.waRowDesc) }
        : x.o.recommended && x.o.why ? { description: cut(tidy(x.o.why), LIMITS.waRowDesc) } : {}),
    })),
  }
}

/** Outside the 24-hour window: no buttons, only a way to open the lead. */
export function renderWhatsAppFallback(asks: DecisionAsk[], links: Links): { plain: string; who: string; headline: string; reason: string } {
  const batch = asks.slice(0, MAX_BATCH)
  const f = formatAlert(alertInput(batch, links, { actions: ['Open it in the CRM and decide there.'] }))
  const first = batch[0]
  const who = first ? itemName(first) : 'a lead'
  return { plain: f.whatsapp.plain, who, headline: tidy(first?.headline ?? ''), reason: 'Lead AI needs a decision' }
}
