/**
 * Follow gate for comment automations — "comment a word on a reel → follow
 * → get the link" (docs/plans/automation-gap-and-future-plan.md §1).
 *
 *  1. startFollowGate (automation step `follow_gate`, comment trigger): the
 *     comment's ONE private reply is a card with a button carrying a signed
 *     token (follow-gate-token.ts). Card → quick reply → "Reply SEND", under
 *     a single claim (automatedPrivateReplyMessage).
 *  2. handleGateInbound (Instagram / Messenger webhooks, before flows): a
 *     tap or a typed "SEND". The token must verify for THIS workspace and
 *     the tap must come from the person the card went to. The 24-hour
 *     window is open (they just wrote), so Meta lets us read
 *     is_user_follow_business (Instagram) and reply.
 *  3. Follows → a one-time /dl/ link (or the text itself). Not yet →
 *     "follow, then tap ✅ I followed"; re-checks are capped atomically.
 *  4. openGateLink (the public /dl/<token> route): once per browser, until
 *     it expires; opens are counted.
 *
 * Every row is read and written with the workspace id. Raw SQL is tagged
 * templates only; numbers are cast ::int. Free of next/server — the
 * automation engine imports it.
 */

import { prisma } from '@/lib/db'
import {
  hashDevice, hashLinkToken, isGatePayload, LINK_TOKEN, newLinkToken, signGatePayload, verifyGatePayload,
} from './follow-gate-token'
import {
  CAPPED_TEXT, decideTap, deliveryText, followCheckNeeded, gateCardMessages, isSendWord, linkOutcome, MAX_CHECKS,
  normalizeGateConfig, recheckMessages, type FollowGateConfig, type OutMessage,
} from './follow-gate-logic'
import { loadSocialTarget, socialPost, type SocialChannel, type SocialTarget } from './social-messaging'
import { automatedPrivateReplyMessage, channelAuth, loadComment } from './social-comments'
import { readFollowsBusiness } from './social-profile'

export type GateEventKind =
  | 'shown' | 'tapped' | 'followed' | 'not_following' | 'follow_unknown' | 'delivered' | 'opened' | 'capped' | 'refused'

interface GateRow {
  id: string
  account_id: string
  automation_id: string | null
  channel: SocialChannel
  comment_id: string
  post_id: string | null
  from_id: string | null
  person_id: string | null
  config: unknown
  status: string
  checks: number
  capped_at: Date | null
}

async function recordEvent(accountId: string, gateId: string, automationId: string | null, kind: GateEventKind): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO gate_events (account_id, gate_id, automation_id, kind)
    VALUES (${accountId}::uuid, ${gateId}::uuid, ${automationId}::uuid, ${kind})`.catch((err) => {
    console.warn('[follow-gate] event not recorded:', kind, err instanceof Error ? err.message.slice(0, 120) : err)
  })
}

// ── 1. Show the card (automation step) ────────────────────────────────────

export async function startFollowGate(input: {
  accountId: string; automationId: string; userId: string; socialCommentId: string; config: unknown
}): Promise<{ ok: true; contactId: string | null; detail: string } | { ok: false; error: string }> {
  const cfg = normalizeGateConfig(input.config)
  if (!cfg) return { ok: false, error: 'follow gate is missing its card text or content' }
  const c = await loadComment(input.accountId, input.socialCommentId)
  if (!c) return { ok: false, error: 'comment not found' }

  let rows: { id: string }[]
  try {
    // Once per comment per automation: Meta resends and double dispatch stop here.
    rows = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO comment_gates (account_id, automation_id, social_comment_id, channel, comment_id, post_id, from_id, config)
      VALUES (${input.accountId}::uuid, ${input.automationId}::uuid, ${c.id}::uuid, ${c.channel}, ${c.comment_id},
              ${c.post_id}, ${c.from_id}, ${JSON.stringify(cfg)}::jsonb)
      ON CONFLICT ON CONSTRAINT comment_gates_once_per_comment DO NOTHING
      RETURNING id::text AS id`
  } catch (err) {
    console.error('[follow-gate] could not save the gate (is migration 202 applied?):', err instanceof Error ? err.message.slice(0, 200) : err)
    return { ok: false, error: 'follow gate is not set up on this server yet (database update 202 missing)' }
  }
  const gateId = rows[0]?.id
  if (!gateId) return { ok: false, error: 'the follow gate was already shown for this comment' }

  const sent = await automatedPrivateReplyMessage({
    accountId: input.accountId, socialCommentId: c.id, userId: input.userId,
    messages: gateCardMessages(cfg, signGatePayload(input.accountId, gateId, 'tap')),
  })
  if (!sent.ok) {
    await prisma.$executeRaw`UPDATE comment_gates SET status = 'failed', updated_at = now() WHERE id = ${gateId}::uuid AND account_id = ${input.accountId}::uuid`.catch(() => 0)
    return { ok: false, error: `private reply not sent: ${sent.error}` }
  }
  await prisma.$executeRaw`
    UPDATE comment_gates SET person_id = ${sent.recipientId ?? c.from_id}, contact_id = ${sent.contactId}::uuid,
      variant = ${sent.variant}, updated_at = now()
    WHERE id = ${gateId}::uuid AND account_id = ${input.accountId}::uuid`.catch(() => 0)
  await recordEvent(input.accountId, gateId, input.automationId, 'shown')
  return { ok: true, contactId: sent.contactId, detail: `follow gate shown as a private reply (${sent.variant === 'card' ? 'button card' : sent.variant === 'quick_reply' ? 'quick reply' : 'plain text'})` }
}

// ── 2–3. A tap (or "SEND") in the DM ─────────────────────────────────────

export interface GateInbound {
  accountId: string
  channel: SocialChannel
  /** The IGSID / PSID Meta says sent this message — the only identity used. */
  senderId: string
  contactId: string
  conversationId: string
  /** postback / quick-reply payload, if any. */
  payload: string | null
  /** typed text, when there was no payload. */
  text: string | null
}

/**
 * `handled`: this message belonged to the follow gate (also when it was
 * refused), so flows, automations and the AI must not answer it too.
 */
export async function handleGateInbound(i: GateInbound): Promise<{ handled: boolean; outcome: string }> {
  let gateId: string | null = null
  if (i.payload) {
    if (!isGatePayload(i.payload)) return { handled: false, outcome: 'not_gate' }
    const v = verifyGatePayload(i.payload, i.accountId)
    if (!v) {
      console.warn('[follow-gate] refused a gate payload that did not verify')
      return { handled: true, outcome: 'forged' }
    }
    gateId = v.gateId
  } else if (isSendWord(i.text)) {
    // Looked up by who wrote, never by anything they typed.
    const open = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM comment_gates
      WHERE account_id = ${i.accountId}::uuid AND channel = ${i.channel} AND person_id = ${i.senderId}
        AND status IN ('pending', 'followed') AND created_at > now() - interval '7 days'
      ORDER BY created_at DESC LIMIT 1`.catch(() => [] as { id: string }[])
    if (!open[0]) return { handled: false, outcome: 'no_open_gate' }
    gateId = open[0].id
  } else {
    return { handled: false, outcome: 'not_gate' }
  }

  const gates = await prisma.$queryRaw<GateRow[]>`
    SELECT id::text AS id, account_id::text AS account_id, automation_id::text AS automation_id, channel, comment_id, post_id,
           from_id, person_id, config, status, checks, capped_at
    FROM comment_gates WHERE id = ${gateId}::uuid AND account_id = ${i.accountId}::uuid AND channel = ${i.channel} LIMIT 1`.catch(() => [] as GateRow[])
  const gate = gates[0]
  if (!gate) return { handled: true, outcome: 'unknown_gate' }
  if ((gate.person_id ?? gate.from_id) !== i.senderId) {
    console.warn('[follow-gate] a gate button was tapped by someone it was not sent to')
    return { handled: true, outcome: 'wrong_person' }
  }

  // Atomic: two quick taps cannot both pass the cap.
  const claimed = await prisma.$queryRaw<{ checks: number }[]>`
    UPDATE comment_gates SET checks = checks + 1, contact_id = COALESCE(contact_id, ${i.contactId}::uuid), updated_at = now()
    WHERE id = ${gate.id}::uuid AND account_id = ${i.accountId}::uuid AND checks < ${MAX_CHECKS}::int
      AND status IN ('pending', 'followed') AND created_at > now() - interval '7 days'
    RETURNING checks`.catch(() => [] as { checks: number }[])

  const cfg = normalizeGateConfig(gate.config)
  const firstDecision = decideTap({
    status: gate.status, claimed: claimed.length === 1, checks: claimed[0]?.checks ?? Number(gate.checks),
    requireFollow: cfg?.require_follow ?? true, channel: i.channel, follows: true,
  })
  if (firstDecision === 'closed') return { handled: true, outcome: 'closed' }
  if (firstDecision === 'capped') {
    // One short notice, the first time only.
    const first = await prisma.$queryRaw<{ id: string }[]>`
      UPDATE comment_gates SET capped_at = now(), updated_at = now()
      WHERE id = ${gate.id}::uuid AND account_id = ${i.accountId}::uuid AND capped_at IS NULL
      RETURNING id::text AS id`.catch(() => [] as { id: string }[])
    if (first[0]) {
      await recordEvent(i.accountId, gate.id, gate.automation_id, 'capped')
      await sendToPerson(i, [{ variant: 'text', message: { text: CAPPED_TEXT }, inboxText: CAPPED_TEXT }])
    }
    return { handled: true, outcome: 'capped' }
  }
  if (!cfg) {
    console.error('[follow-gate] gate has no usable settings:', gate.id)
    return { handled: true, outcome: 'bad_config' }
  }
  await recordEvent(i.accountId, gate.id, gate.automation_id, 'tapped')

  let follows: boolean | null = null
  if (followCheckNeeded(cfg, i.channel)) {
    const auth = await channelAuth(i.accountId, i.channel)
    follows = auth ? await readFollowsBusiness(i.channel, i.senderId, auth.token) : null
    await recordEvent(i.accountId, gate.id, gate.automation_id, follows === true ? 'followed' : follows === false ? 'not_following' : 'follow_unknown')
    if (follows === true) {
      await prisma.$executeRaw`
        INSERT INTO follow_gate_verifications (account_id, channel, from_id, verified_at, gate_id, contact_id)
        VALUES (${i.accountId}::uuid, ${i.channel}, ${gate.from_id ?? i.senderId}, now(), ${gate.id}::uuid, ${i.contactId}::uuid)
        ON CONFLICT (account_id, channel, from_id)
        DO UPDATE SET verified_at = now(), gate_id = EXCLUDED.gate_id, contact_id = EXCLUDED.contact_id`.catch((err) => {
        console.warn('[follow-gate] follower not recorded:', err instanceof Error ? err.message.slice(0, 120) : err)
      })
    }
  }

  const decision = decideTap({
    status: gate.status, claimed: true, checks: claimed[0].checks, requireFollow: cfg.require_follow, channel: i.channel, follows,
  })

  if (decision === 'ask_follow') {
    await prisma.$executeRaw`UPDATE comment_gates SET status = 'pending', updated_at = now() WHERE id = ${gate.id}::uuid AND account_id = ${i.accountId}::uuid AND status <> 'delivered'`.catch(() => 0)
    await sendToPerson(i, recheckMessages(cfg, signGatePayload(i.accountId, gate.id, 'recheck'), follows === null))
    return { handled: true, outcome: 'ask_follow' }
  }

  let url: string | null = null
  if (cfg.content.kind !== 'text') {
    url = await createGateLink(i.accountId, gate.id, i.contactId, cfg)
    if (!url) {
      const sorry = 'Sorry, the download is not available right now. Our team will send it to you here.'
      await sendToPerson(i, [{ variant: 'text', message: { text: sorry }, inboxText: sorry }])
      return { handled: true, outcome: 'link_failed' }
    }
  }
  const body = deliveryText(cfg, url)
  const ok = await sendToPerson(i, [{ variant: 'text', message: { text: body }, inboxText: body }])
  if (ok) {
    await prisma.$executeRaw`UPDATE comment_gates SET status = 'delivered', updated_at = now() WHERE id = ${gate.id}::uuid AND account_id = ${i.accountId}::uuid`.catch(() => 0)
    await recordEvent(i.accountId, gate.id, gate.automation_id, 'delivered')
  }
  return { handled: true, outcome: ok ? 'delivered' : 'send_failed' }
}

/**
 * Sends to the person who tapped (inside the 24-hour window their tap
 * opened), trying each shape until Meta accepts one, and shows it in the
 * Inbox. Stops — without another try — if Meta could not be reached.
 */
async function sendToPerson(i: GateInbound, messages: OutMessage[]): Promise<boolean> {
  let target: SocialTarget
  try {
    target = { ...(await loadSocialTarget(i.accountId, i.contactId, i.channel)), recipientId: i.senderId }
  } catch (err) {
    console.error('[follow-gate] cannot send:', err instanceof Error ? err.message : err)
    return false
  }
  for (const m of messages) {
    try {
      const { messageId } = await socialPost(target, { recipient: { id: target.recipientId }, message: m.message, messaging_type: 'RESPONSE' })
      await recordInInbox(i.accountId, i.conversationId, m.inboxText, messageId)
      return true
    } catch (err) {
      // A network failure may still have delivered it: never send a second shape.
      if (err instanceof TypeError) return false
      console.warn('[follow-gate] Meta refused a message shape, trying the next:', m.variant)
    }
  }
  return false
}

async function recordInInbox(accountId: string, conversationId: string, text: string, messageId: string | null): Promise<void> {
  try {
    const saved = await prisma.message.create({
      data: { conversation_id: conversationId, sender_type: 'bot', content_type: 'text', content_text: text, message_id: messageId, status: 'sent' },
    })
    const at = new Date()
    await prisma.conversation.update({ where: { id: conversationId }, data: { last_message_text: text, last_message_at: at } })
    const { emitToAccount } = await import('@/lib/socket')
    emitToAccount(accountId, 'message', { eventType: 'INSERT', new: saved, old: {} })
    emitToAccount(accountId, 'conversation', { eventType: 'UPDATE', new: { id: conversationId, last_message_text: text, last_message_at: at.toISOString() }, old: {} })
  } catch (err) {
    console.warn('[follow-gate] reply sent but not shown in the Inbox:', err instanceof Error ? err.message : err)
  }
}

// ── 4. The one-time link ─────────────────────────────────────────────────

/** This server's address for the link people open (the app URL setting). */
export function appOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || ''
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null
  } catch {
    return null
  }
}

export const LINK_ROUTE = '/dl/'

async function createGateLink(accountId: string, gateId: string, contactId: string, cfg: FollowGateConfig): Promise<string | null> {
  const origin = appOrigin()
  if (!origin) {
    console.error('[follow-gate] the app address (NEXT_PUBLIC_APP_URL) is not set, so no link can be made')
    return null
  }
  let url: string | null = null
  let fileId: string | null = null
  if (cfg.content.kind === 'link') url = cfg.content.url
  else if (cfg.content.kind === 'file') {
    const own = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM file_uploads WHERE id = ${cfg.content.file_id}::uuid AND account_id = ${accountId}::uuid LIMIT 1`.catch(() => [] as { id: string }[])
    if (!own[0]) {
      console.error('[follow-gate] the gate file is not in this workspace (deleted?)')
      return null
    }
    fileId = own[0].id
  } else return null
  const { token, hash } = newLinkToken()
  try {
    await prisma.$executeRaw`
      INSERT INTO gate_links (token_hash, account_id, gate_id, contact_id, target_kind, url, file_id, expires_at)
      VALUES (${hash}, ${accountId}::uuid, ${gateId}::uuid, ${contactId}::uuid, ${cfg.content.kind}, ${url}, ${fileId}::uuid,
              now() + make_interval(hours => ${cfg.expire_hours}::int))`
  } catch (err) {
    console.error('[follow-gate] link not saved:', err instanceof Error ? err.message.slice(0, 200) : err)
    return null
  }
  return `${origin}${LINK_ROUTE}${token}`
}

export type OpenResult =
  | { outcome: 'open'; target: { kind: 'link'; url: string } | { kind: 'file'; accountId: string; fileId: string } }
  | { outcome: 'expired' | 'forwarded' | 'not_found' }

/**
 * Opening /dl/<token> from a browser identified by `deviceId` (a random
 * cookie). The first browser is remembered; another one is refused.
 */
export async function openGateLink(token: string, deviceId: string, now = new Date()): Promise<OpenResult> {
  if (!LINK_TOKEN.test(token)) return { outcome: 'not_found' }
  const hash = hashLinkToken(token)
  const device = hashDevice(deviceId)
  const rows = await prisma.$queryRaw<Array<{
    id: string; account_id: string; gate_id: string; target_kind: string; url: string | null; file_id: string | null
    expires_at: Date; device_hash: string | null
  }>>`
    SELECT l.id::text AS id, l.account_id::text AS account_id, l.gate_id::text AS gate_id, l.target_kind, l.url,
           l.file_id::text AS file_id, l.expires_at, l.device_hash
    FROM gate_links l WHERE l.token_hash = ${hash} LIMIT 1`.catch(() => [])
  const row = rows[0] ?? null
  const outcome = linkOutcome(row, device, now)
  if (!row || outcome === 'not_found') return { outcome: 'not_found' }
  if (outcome === 'expired') return { outcome }
  const automation = async () => (await prisma.$queryRaw<{ a: string | null }[]>`
    SELECT automation_id::text AS a FROM comment_gates WHERE id = ${row.gate_id}::uuid AND account_id = ${row.account_id}::uuid`.catch(() => []))[0]?.a ?? null
  if (outcome === 'forwarded') {
    await prisma.$executeRaw`UPDATE gate_links SET refused_count = refused_count + 1 WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid`.catch(() => 0)
    await recordEvent(row.account_id, row.gate_id, await automation(), 'refused')
    return { outcome }
  }
  // Atomic: of two browsers racing on a fresh link, only one is bound.
  const opened = await prisma.$queryRaw<{ open_count: number }[]>`
    UPDATE gate_links SET device_hash = COALESCE(device_hash, ${device}), first_opened_at = COALESCE(first_opened_at, now()),
      open_count = open_count + 1
    WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid AND expires_at > now()
      AND (device_hash IS NULL OR device_hash = ${device})
    RETURNING open_count`.catch(() => [] as { open_count: number }[])
  if (!opened[0]) return { outcome: 'forwarded' }
  if (Number(opened[0].open_count) === 1) await recordEvent(row.account_id, row.gate_id, await automation(), 'opened')
  if (row.target_kind === 'link' && row.url) return { outcome: 'open', target: { kind: 'link', url: row.url } }
  if (row.target_kind === 'file' && row.file_id) return { outcome: 'open', target: { kind: 'file', accountId: row.account_id, fileId: row.file_id } }
  return { outcome: 'not_found' }
}

// ── Stats ────────────────────────────────────────────────────────────────

export interface GateStats { shown: number; tapped: number; followed: number; delivered: number; opened: number }

/** People (gates) per stage for one automation of this workspace. */
export async function gateStats(accountId: string, automationId: string): Promise<GateStats | null> {
  try {
    const rows = await prisma.$queryRaw<{ kind: string; n: number }[]>`
      SELECT kind, count(DISTINCT gate_id)::int AS n FROM gate_events
      WHERE account_id = ${accountId}::uuid AND automation_id = ${automationId}::uuid
        AND kind IN ('shown', 'tapped', 'followed', 'delivered', 'opened')
      GROUP BY kind`
    const out: GateStats = { shown: 0, tapped: 0, followed: 0, delivered: 0, opened: 0 }
    for (const r of rows) if (r.kind in out) out[r.kind as keyof GateStats] = Number(r.n) || 0
    return out
  } catch (err) {
    console.warn('[follow-gate] stats unavailable (migration 202?):', err instanceof Error ? err.message.slice(0, 120) : err)
    return null
  }
}
