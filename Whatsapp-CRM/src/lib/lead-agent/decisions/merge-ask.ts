/**
 * 1b extra (3): one customer on two chats — usually a WhatsApp contact and
 * an Instagram / Messenger / website contact where they typed the same
 * number. The contact screen already shows "this may be the same person"
 * (contacts/same-person.ts); this asks the owner once, in the quiet batch:
 * Merge / Not the same person / Later.
 *
 * Nothing merges on its own: only a person's "Merge" calls mergeContacts,
 * which keeps everything (the folded contact is marked merged, never
 * deleted). Each pair is asked about once ever (dedupe key on the sorted
 * pair), at most MAX_MERGE_ASKS_PER_DAY a day per workspace. Owner choice
 * 2026-12-29. No next/server imports (runs in the Lead AI sweep).
 */
import { prisma } from '@/lib/db'
import { findSamePerson } from '@/lib/contacts/same-person'
import type { DecisionSettings } from './settings'
import { withSnooze } from './ask'
import { insertDecision, type StoredQuestion } from './store'
import { cleanLine } from './text'

export const MAX_MERGE_ASKS_PER_DAY = 5
/** A pair nobody answered about is asked again after a week, at most this many times in all. */
export const MAX_ASKS_PER_PAIR = 3
const REASK_AFTER_MS = 7 * 86_400_000
/** Contacts changed (or made) this recently are looked at: a busy day or a full daily cap does not lose a pair. */
const LOOK_BACK_MS = 7 * 86_400_000
/** Contacts read per run (cheap), and how many of them get the number lookup. */
const READ_LIMIT = 300
const LOOKUPS_PER_RUN = 30
const DAY_MS = 86_400_000

/** A contact version already looked at, so a quiet minute does not repeat the same lookups. Bounded; cleared on restart. */
const looked = new Set<string>()
const LOOKED_MAX = 5000
/** Tests start from a clean slate. */
export function forgetLooked(): void { looked.clear() }

export const pairKey = (a: string, b: string) => (a < b ? `merge:${a}:${b}` : `merge:${b}:${a}`)

const CHANNEL_NAME: Record<string, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', messenger: 'Messenger', facebook: 'Messenger', telegram: 'Telegram', website: 'Website', webchat: 'Website', email: 'Email', sms: 'SMS', rcs: 'RCS' }

/** Each contact's newest chat: its channel name and id (for the "Open chat" link). */
async function chatsOf(accountId: string, ids: string[]): Promise<Map<string, { channel: string; conversationId: string }>> {
  const out = new Map<string, { channel: string; conversationId: string }>()
  try {
    const rows = await prisma.conversation.findMany({
      where: { account_id: accountId, contact_id: { in: ids } },
      orderBy: { updated_at: 'desc' },
      select: { id: true, contact_id: true, channel: true },
      take: 20,
    })
    for (const r of rows) {
      const id = r.contact_id as string
      if (!out.has(id)) out.set(id, { channel: CHANNEL_NAME[String(r.channel ?? '').toLowerCase()] ?? 'Chat', conversationId: r.id as string })
    }
  } catch (err) {
    console.warn('[lead-decisions] chat channels not loaded:', err instanceof Error ? err.message : err)
  }
  return out
}

/** Looks for contacts that seem to be one person and asks about new pairs. Returns how many questions were raised. Never throws. */
export async function scanSamePeople(args: { accountId: string; settings: Pick<DecisionSettings, 'enabled'>; now: Date }): Promise<number> {
  const { accountId, now } = args
  if (!args.settings.enabled) return 0
  let room: number
  let recent: Array<{ id: string; name: string | null; updated_at: Date }>
  /** Read again because their question went unanswered: looked at even when unchanged. */
  const reread = new Set<string>()
  try {
    room = MAX_MERGE_ASKS_PER_DAY - (await prisma.leadAgentDecision.count({
      where: { account_id: accountId, kind: 'merge_contact', created_at: { gte: new Date(now.getTime() - DAY_MS) } },
    }))
    if (room <= 0) return 0
    // Any contact changed or made lately (a number typed, a new chat, a phone set); placeholders are skipped by findSamePerson.
    recent = await prisma.contact.findMany({
      where: { account_id: accountId, merged_into_contact_id: null, archived_at: null, updated_at: { gte: new Date(now.getTime() - LOOK_BACK_MS) } },
      orderBy: { updated_at: 'desc' },
      take: READ_LIMIT,
      select: { id: true, name: true, updated_at: true },
    })
    // Pairs nobody answered a week or more ago: their contacts may be quiet now, so they are read by the question, first.
    const unanswered = await prisma.leadAgentDecision.findMany({
      where: {
        account_id: accountId, kind: 'merge_contact', status: { in: ['defaulted', 'expired', 'cancelled'] },
        created_at: { lte: new Date(now.getTime() - REASK_AFTER_MS), gte: new Date(now.getTime() - (MAX_ASKS_PER_PAIR + 1) * REASK_AFTER_MS) },
      },
      orderBy: { created_at: 'asc' },
      select: { contact_id: true },
      take: 20,
    })
    const again = [...new Set(unanswered.map((r) => r.contact_id).filter((x): x is string => !!x))].filter((id) => !recent.some((c) => c.id === id))
    if (again.length > 0) {
      const old = await prisma.contact.findMany({
        where: { account_id: accountId, id: { in: again }, merged_into_contact_id: null, archived_at: null },
        select: { id: true, name: true, updated_at: true },
      })
      for (const o of old) reread.add(o.id)
      recent = [...old, ...recent]
    }
  } catch (err) {
    console.error('[lead-decisions] same-person scan failed:', err instanceof Error ? err.message : err)
    return 0
  }
  let raised = 0
  let lookups = 0
  for (const c of recent) {
    if (room <= 0 || lookups >= LOOKUPS_PER_RUN) break
    const seenKey = `${accountId}:${c.id}:${c.updated_at.getTime()}`
    if (looked.has(seenKey) && !reread.has(c.id)) continue
    lookups++
    try {
      const r = await askAboutContact(accountId, c, now)
      // Looked at for good once it is settled; one waiting out its week is looked at again later.
      if (r !== 'later') { if (looked.size >= LOOKED_MAX) looked.clear(); looked.add(seenKey) }
      if (r === 'asked') { raised++; room-- }
    } catch (err) {
      // One contact that fails does not stop the others; it is tried again next run.
      console.error('[lead-decisions] same-person check failed for one contact:', err instanceof Error ? err.message : err)
    }
  }
  return raised
}

const firstWord = (name: string | null) => cleanLine(name ?? '', 40).split(' ')[0] || 'Unnamed'

/** The key to ask this pair with now; 'never' (answered, open, or asked enough) or 'wait' (asked less than a week ago, no answer). */
async function nextPairKey(accountId: string, a: string, b: string, now: Date): Promise<string | 'never' | 'wait'> {
  const base = pairKey(a, b)
  const prior = await prisma.leadAgentDecision.findMany({
    where: { account_id: accountId, dedupe_key: { startsWith: `${base}:` } },
    orderBy: { created_at: 'desc' },
    select: { status: true, created_at: true },
    take: MAX_ASKS_PER_PAIR + 1,
  })
  // "Not the same person" or a merge is for good; an open question is not asked twice; no answer is asked again after a week.
  if (prior.some((p) => p.status === 'answered' || p.status === 'pending' || p.status === 'snoozed')) return 'never'
  if (prior.length >= MAX_ASKS_PER_PAIR) return 'never'
  if (prior[0] && now.getTime() - prior[0].created_at.getTime() < REASK_AFTER_MS) return 'wait'
  return `${base}:${prior.length + 1}`
}

async function askAboutContact(accountId: string, c: { id: string; name: string | null }, now: Date): Promise<'asked' | 'nothing' | 'later'> {
  const matches = await findSamePerson(prisma, accountId, c.id)
  let later = false
  for (const m of matches) {
    const key = await nextPairKey(accountId, c.id, m.id, now)
    if (key === 'never') continue
    if (key === 'wait') { later = true; continue }
    const keepId = m.keep === c.id ? c.id : m.id
    const mergeId = keepId === c.id ? m.id : c.id
    const chats = await chatsOf(accountId, [c.id, m.id])
    // First names only: the question goes to Telegram and WhatsApp.
    const mine = firstWord(c.name)
    const theirs = firstWord(m.name)
    const mineOn = chats.get(c.id)?.channel ?? 'no chat yet'
    const theirsOn = chats.get(m.id)?.channel ?? 'no chat yet'
    const question: StoredQuestion = {
      headline: `Same person? ${mine} (${mineOn}) and ${theirs} (${theirsOn})`,
      fields: [
        { label: 'Customer', value: mine },
        { label: 'Chat 1', value: `${mine} · ${mineOn}` },
        { label: 'Chat 2', value: `${theirs} · ${theirsOn}` },
        { label: 'Why asking', value: cleanLine(m.reasons.join(', ') || 'Same phone number', 120) },
        // The number may have been typed by the customer or come with a forwarded link: nobody checked it.
        { label: 'Check first', value: 'The number was not verified. Message or call them before merging.' },
        { label: 'If merged', value: `${keepId === c.id ? mine : theirs} is kept; nothing is deleted` },
      ],
      options: withSnooze([
        { key: 'merge_contacts', label: 'Merge them' },
        { key: 'not_same', label: 'Not the same person' },
      ]),
    }
    const row = await insertDecision({
      accountId, kind: 'merge_contact', urgent: false, leadId: null,
      // Their newest chat, so the message carries an "Open chat" link.
      conversationId: chats.get(c.id)?.conversationId ?? chats.get(m.id)?.conversationId ?? null,
      contactId: c.id, question, recommendation: { keep_id: keepId, merge_id: mergeId }, dedupeKey: key,
    })
    if (row) return 'asked'
  }
  // A pair waiting out its week keeps the contact in view, so it is asked again then.
  return later ? 'later' : 'nothing'
}
