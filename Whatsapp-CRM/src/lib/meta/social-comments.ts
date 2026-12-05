/**
 * Comments on the workspace's Instagram posts and Facebook Page posts.
 *
 *  - The webhooks save each comment once (unique per workspace + Meta id).
 *  - The Comments screen answers them: public reply, one private reply by
 *    DM (Meta: once per comment, within 7 days), hide / unhide, delete.
 *
 * Safety rules kept here, not in each route:
 *  - every row is loaded with the workspace id; Meta ids used in a Graph
 *    URL come from our row and are checked to be digits / underscores;
 *  - text is checked for type, length and hidden characters;
 *  - links shown on screen are only instagram.com / facebook.com https
 *    addresses;
 *  - the private reply is claimed atomically before it is sent, so two
 *    clicks (or two people) can never send two;
 *  - Meta's own error text goes to the server log, never to the screen.
 */

import { prisma } from '@/lib/db'
import { openStoredSecret } from '@/lib/whatsapp/encryption'
import { GRAPH_API_VERSION } from './versions'
import { explainMetaError, graphHost, messagesUrl, type SocialChannel } from './social-messaging'

export const PRIVATE_REPLY_DAYS = 7
const DAY_MS = 86_400_000

/** Meta comment / post / user ids: digits, sometimes joined by "_". */
export const META_ID = /^[0-9]{1,40}(_[0-9]{1,40})?$/

export const COMMENT_TEXT_MAX: Record<SocialChannel, number> = { instagram: 2200, facebook: 8000 }
export const PRIVATE_REPLY_MAX: Record<SocialChannel, number> = { instagram: 1000, facebook: 2000 }

export async function ensureSocialCommentsTable(): Promise<void> {
  await prisma.$executeRaw`
    CREATE TABLE IF NOT EXISTS social_comments (
      id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id       UUID        NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      channel          TEXT        NOT NULL CHECK (channel IN ('instagram', 'facebook')),
      comment_id       TEXT        NOT NULL,
      parent_id        TEXT,
      post_id          TEXT,
      post_caption     TEXT,
      post_permalink   TEXT,
      from_id          TEXT,
      from_name        TEXT,
      contact_id       UUID        REFERENCES contacts(id) ON DELETE SET NULL,
      text             TEXT,
      commented_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      is_hidden        BOOLEAN     NOT NULL DEFAULT false,
      deleted_at       TIMESTAMPTZ,
      status           TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
      private_reply_at TIMESTAMPTZ,
      private_reply_by UUID        REFERENCES users(id) ON DELETE RESTRICT,
      replies          JSONB       NOT NULL DEFAULT '[]'::jsonb,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT social_comments_one_per_account UNIQUE (account_id, channel, comment_id)
    )`.catch((e: unknown) => console.warn('[social comments] table not created:', e instanceof Error ? e.message : e))
  // Migration 172: 'comment' on our post, or 'mention' of us elsewhere.
  await prisma.$executeRaw`ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'comment'`
    .catch((e: unknown) => console.warn('[social comments] kind column not added:', e instanceof Error ? e.message : e))
}

/** Plain text from the browser or a webhook: a string, trimmed, no hidden characters. */
export function cleanText(raw: unknown, max: number): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'Write a reply first.' }
  const text = raw.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
  if (!text) return { ok: false, error: 'Write a reply first.' }
  if ([...text].length > max) return { ok: false, error: `A reply can be at most ${max} characters.` }
  return { ok: true, text }
}

/** Only a real Instagram / Facebook https link is ever shown as a link. */
export function safePermalink(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null
  try {
    const u = new URL(raw)
    const host = u.hostname.toLowerCase()
    const ok = u.protocol === 'https:' && !u.username && !u.password &&
      (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com')
    return ok ? u.toString() : null
  } catch {
    return null
  }
}

function clip(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() ? [...v.trim()].slice(0, max).join('') : null
}

// ── Saving what the webhooks bring ─────────────────────────────────────────

export interface IncomingComment {
  accountId: string
  channel: SocialChannel
  commentId: string
  parentId?: string | null
  postId?: string | null
  fromId?: string | null
  fromName?: string | null
  text?: string | null
  at?: Date | null
  /** 'mention': someone mentioned the account on their own post. */
  kind?: 'comment' | 'mention'
  /** Instagram @username (Instagram gives no display name for a commenter). */
  username?: string | null
  /** A comment on an ad (Meta sends media.ad_id). */
  adId?: string | null
}

/**
 * Save (or, for an edit, update) one comment. Returns the row id and whether
 * it is new (a resent webhook only refreshes the text, and must not run the
 * comment automations again), or null when the ids are not Meta ids.
 */
export async function saveIncomingComment(c: IncomingComment): Promise<{ id: string; created: boolean } | null> {
  if (!META_ID.test(c.commentId)) return null
  const parentId = c.parentId && META_ID.test(c.parentId) ? c.parentId : null
  const postId = c.postId && META_ID.test(c.postId) ? c.postId : null
  const fromId = c.fromId && META_ID.test(c.fromId) ? c.fromId : null
  const text = clip(c.text, COMMENT_TEXT_MAX[c.channel])
  const name = clip(c.fromName, 100)
  const at = c.at && Number.isFinite(c.at.getTime()) ? c.at : new Date()

  // A known customer: link the comment to their contact (never created here
  // — a comment alone does not make someone a contact).
  let contactId: string | null = null
  if (fromId) {
    const contact = await prisma.contact.findFirst({
      where: { account_id: c.accountId, ...(c.channel === 'instagram' ? { instagram_id: fromId } : { facebook_id: fromId }) },
      select: { id: true },
    }).catch(() => null)
    contactId = contact?.id ?? null
  }

  await ensureSocialCommentsTable()
  const rows = await prisma.$queryRaw<{ id: string; created: boolean }[]>`
    INSERT INTO social_comments (account_id, channel, comment_id, parent_id, post_id, from_id, from_name, contact_id, text, commented_at, kind)
    VALUES (${c.accountId}::uuid, ${c.channel}, ${c.commentId}, ${parentId}, ${postId}, ${fromId}, ${name}, ${contactId}::uuid, ${text}, ${at}, ${c.kind === 'mention' ? 'mention' : 'comment'})
    ON CONFLICT (account_id, channel, comment_id) DO UPDATE
      SET text = COALESCE(EXCLUDED.text, social_comments.text), updated_at = now()
    RETURNING id::text AS id, (xmax = 0) AS created`.catch((e: unknown) => {
    console.error('[social comments] save failed:', e instanceof Error ? e.message : e)
    return [] as { id: string; created: boolean }[]
  })
  const row = rows[0]
  if (row?.id) await saveCommentExtras(row.id, c)
  // A brand-new comment: the opt-in AI read, then the moderation rules
  // (comment-pipeline.ts). In the background — the webhook answers Meta now.
  if (row?.id && row.created === true) {
    void import('./comment-pipeline').then((m) => m.afterNewComment(c.accountId, row.id)).catch((e: unknown) => {
      console.warn('[social comments] pipeline not started:', e instanceof Error ? e.message : e)
    })
  }
  return row?.id ? { id: row.id, created: row.created === true } : null
}

/** Username and ad flag (migration 184). Best effort: never loses the comment. */
async function saveCommentExtras(id: string, c: IncomingComment): Promise<void> {
  const username = c.username && /^[A-Za-z0-9._]{1,40}$/.test(c.username) ? c.username : null
  const adId = c.adId && META_ID.test(c.adId) ? c.adId : null
  if (!username && !adId) return
  await prisma.$executeRaw`
    UPDATE social_comments SET
      from_username = COALESCE(${username}, from_username),
      is_ad = is_ad OR ${adId !== null},
      ad_id = COALESCE(${adId}, ad_id)
    WHERE id = ${id}::uuid AND account_id = ${c.accountId}::uuid`.catch((e: unknown) => {
    console.warn('[social comments] extras not saved (migration 184?):', e instanceof Error ? e.message : e)
  })
}

/** Removed or hidden at Meta (by anyone): reflect it, keep the row. */
export async function markCommentAtMeta(accountId: string, channel: SocialChannel, commentId: string, change: 'removed' | 'hidden' | 'unhidden'): Promise<void> {
  if (!META_ID.test(commentId)) return
  if (change === 'removed') {
    await prisma.$executeRaw`UPDATE social_comments SET deleted_at = COALESCE(deleted_at, now()), updated_at = now() WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND comment_id = ${commentId}`.catch(() => 0)
  } else {
    const hidden = change === 'hidden'
    await prisma.$executeRaw`UPDATE social_comments SET is_hidden = ${hidden}, updated_at = now() WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND comment_id = ${commentId}`.catch(() => 0)
  }
}

/**
 * The post's caption and link, fetched once per post (best effort). Only an
 * instagram.com / facebook.com https link is stored.
 */
const POST_REFRESH_MS = 30 * 60_000

export async function fillPostDetails(accountId: string, channel: SocialChannel, postId: string | null | undefined, token: string | null | undefined, opts: { force?: boolean } = {}): Promise<void> {
  if (!postId || !META_ID.test(postId) || !token) return
  // Fresh enough already: copy to this post's other rows and stop.
  const fresh = opts.force ? [] : await prisma.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM social_comments
    WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId}
      AND post_fetched_at > ${new Date(Date.now() - POST_REFRESH_MS)} LIMIT 1`.catch(async () =>
    // No post_fetched_at yet (migration 184): the old rule — fetched once.
    prisma.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM social_comments WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId} AND post_permalink IS NOT NULL LIMIT 1`.catch(() => []))
  if (fresh.length > 0) {
    await prisma.$executeRaw`
      UPDATE social_comments c SET post_caption = k.post_caption, post_permalink = k.post_permalink
      FROM (SELECT post_caption, post_permalink FROM social_comments WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId} AND post_permalink IS NOT NULL LIMIT 1) k
      WHERE c.account_id = ${accountId}::uuid AND c.channel = ${channel} AND c.post_id = ${postId} AND c.post_permalink IS NULL`.catch(() => 0)
    return
  }
  const rich = channel === 'instagram'
    ? 'caption,permalink,media_type,media_url,thumbnail_url,like_count,comments_count'
    : 'message,permalink_url,full_picture,reactions.summary(true).limit(0),comments.summary(true).limit(0)'
  const basic = channel === 'instagram' ? 'caption,permalink' : 'message,permalink_url'
  const get = async (fields: string) => {
    const res = await fetch(`${graphHost(channel, token)}/${postId}?fields=${encodeURIComponent(fields)}`, {
      cache: 'no-store', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(7000),
    }).catch(() => null)
    return res?.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null
  }
  const data = (await get(rich)) ?? (await get(basic))
  if (!data) {
    // Refused (deleted post, someone else's post, missing permission): note
    // the try, so it is not asked again until the next refresh window.
    await prisma.$executeRaw`
      UPDATE social_comments SET post_fetched_at = now()
      WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId}`.catch(() => 0)
    return
  }
  const caption = clip(data.caption ?? data.message, 300)
  const link = safePermalink(data.permalink ?? data.permalink_url)
  await prisma.$executeRaw`
    UPDATE social_comments SET post_caption = ${caption}, post_permalink = ${link}
    WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId}`.catch(() => 0)
  // Picture and counts (migration 184). A video shows its thumbnail.
  const picture = safeImageUrl(data.media_type === 'VIDEO' ? (data.thumbnail_url ?? data.media_url) : (data.media_url ?? data.thumbnail_url ?? data.full_picture))
  const summary = (v: unknown) => { const t = (v as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count; return typeof t === 'number' ? t : null }
  const likes = typeof data.like_count === 'number' ? data.like_count : summary(data.reactions)
  const comments = typeof data.comments_count === 'number' ? data.comments_count : summary(data.comments)
  await prisma.$executeRaw`
    UPDATE social_comments SET post_media_url = ${picture}, post_like_count = ${likes}, post_comments_count = ${comments}, post_fetched_at = now()
    WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND post_id = ${postId}`.catch(() => 0)
}

/** Only an https image from Meta's own CDNs is ever put in an <img>. */
export function safeImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:') return null
    return /(^|\.)(fbcdn\.net|cdninstagram\.com|facebook\.com|fbsbx\.com)$/.test(u.hostname) ? u.toString() : null
  } catch {
    return null
  }
}

// ── Answering from the Comments screen ─────────────────────────────────────

export interface CommentRow {
  id: string
  channel: SocialChannel
  kind: 'comment' | 'mention'
  post_id: string | null
  comment_id: string
  from_id: string | null
  from_name: string | null
  /** Optional: rows built elsewhere (tests, older callers) may not carry it. */
  from_username?: string | null
  commented_at: Date
  private_reply_at: Date | null
  deleted_at: Date | null
  is_hidden: boolean
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One comment of this workspace, or null (wrong id, other workspace, removed). */
export async function loadComment(accountId: string, id: string): Promise<CommentRow | null> {
  if (!UUID.test(id)) return null
  const rows = await prisma.$queryRaw<CommentRow[]>`
    SELECT id::text AS id, channel, COALESCE(kind, 'comment') AS kind, post_id, comment_id, from_id, from_name, from_username, commented_at, private_reply_at, deleted_at, is_hidden
    FROM social_comments WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid LIMIT 1`.catch(() => [] as CommentRow[])
  const row = rows[0]
  if (!row || !META_ID.test(row.comment_id)) return null
  if (row.post_id && !META_ID.test(row.post_id)) row.post_id = null
  return row
}

export interface ChannelAuth { token: string; igAccountId: string | null; pageId: string | null }

/** The workspace's own token for a channel (never sent to the browser). */
export async function channelAuth(accountId: string, channel: SocialChannel): Promise<ChannelAuth | null> {
  const rows = channel === 'instagram'
    ? await prisma.$queryRaw<{ access_token: string | null; instagram_account_id: string | null; page_id: string | null }[]>`
        SELECT access_token, instagram_account_id, page_id FROM instagram_config WHERE account_id = ${accountId}::uuid LIMIT 1`.catch(() => [])
    : await prisma.$queryRaw<{ access_token: string | null; instagram_account_id: string | null; page_id: string | null }[]>`
        SELECT access_token, NULL::text AS instagram_account_id, page_id FROM facebook_config WHERE account_id = ${accountId}::uuid LIMIT 1`.catch(() => [])
  const row = rows[0]
  const token = openStoredSecret(row?.access_token ?? null)
  if (!token) return null
  const igAccountId = row?.instagram_account_id && META_ID.test(row.instagram_account_id) ? row.instagram_account_id : null
  const pageId = row?.page_id && META_ID.test(row.page_id) ? row.page_id : null
  return { token, igAccountId, pageId }
}

type MetaErr = { message?: string; code?: number; error_subcode?: number }

async function graphCall(method: 'POST' | 'DELETE', url: string, token: string, body?: Record<string, string>): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const sep = url.includes('?') ? '&' : '?'
  const res = await fetch(`${url}${sep}access_token=${encodeURIComponent(token)}`, {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() } : {}),
  }).catch(() => null)
  if (!res) return { ok: false, error: 'Could not reach Meta. Try again in a minute.' }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: MetaErr }
  if (!res.ok || data.error) {
    console.error('[social comments] Meta error:', res.status, data.error?.code, data.error?.error_subcode, data.error?.message)
    return { ok: false, error: explainMetaError(data.error, res.status) }
  }
  return { ok: true, data }
}

/** A public reply under the comment. Returns Meta's id for the reply. */
export async function replyPublicly(c: CommentRow, auth: ChannelAuth, text: string): Promise<{ ok: true; replyId: string | null } | { ok: false; error: string }> {
  if (c.kind === 'mention') {
    // Someone else's post: answered through our account's /mentions edge
    // (Facebook-login connections only; graph.instagram.com has no such edge).
    if (!auth.igAccountId || !auth.token.startsWith('EAA') || !c.post_id) {
      return { ok: false, error: 'Replying to a mention needs the "Connect Instagram" connection.' }
    }
    const body: Record<string, string> = { media_id: c.post_id, message: text }
    if (c.comment_id !== c.post_id) body.comment_id = c.comment_id
    const r = await graphCall('POST', `https://graph.facebook.com/${GRAPH_API_VERSION}/${auth.igAccountId}/mentions`, auth.token, body)
    if (!r.ok) return r
    return { ok: true, replyId: typeof r.data.id === 'string' && META_ID.test(r.data.id) ? r.data.id : null }
  }
  const url = c.channel === 'instagram'
    ? `${graphHost('instagram', auth.token)}/${c.comment_id}/replies`
    : `https://graph.facebook.com/${GRAPH_API_VERSION}/${c.comment_id}/comments`
  const r = await graphCall('POST', url, auth.token, { message: text })
  if (!r.ok) return r
  const id = typeof r.data.id === 'string' && META_ID.test(r.data.id) ? r.data.id : null
  return { ok: true, replyId: id }
}

export async function setHidden(c: CommentRow, auth: ChannelAuth, hidden: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  const url = c.channel === 'instagram'
    ? `${graphHost('instagram', auth.token)}/${c.comment_id}`
    : `https://graph.facebook.com/${GRAPH_API_VERSION}/${c.comment_id}`
  const r = await graphCall('POST', url, auth.token, c.channel === 'instagram' ? { hide: String(hidden) } : { is_hidden: String(hidden) })
  return r.ok ? { ok: true } : r
}

export async function deleteAtMeta(c: CommentRow, auth: ChannelAuth): Promise<{ ok: true } | { ok: false; error: string }> {
  const url = c.channel === 'instagram'
    ? `${graphHost('instagram', auth.token)}/${c.comment_id}`
    : `https://graph.facebook.com/${GRAPH_API_VERSION}/${c.comment_id}`
  const r = await graphCall('DELETE', url, auth.token)
  return r.ok ? { ok: true } : r
}

/** Is the private reply still allowed for this comment (pure)? */
export function privateReplyOpen(c: Pick<CommentRow, 'commented_at' | 'private_reply_at' | 'deleted_at'>, now: Date): boolean {
  return !c.private_reply_at && !c.deleted_at && now.getTime() - new Date(c.commented_at).getTime() <= PRIVATE_REPLY_DAYS * DAY_MS
}

/**
 * Claim the one private reply for this comment. Atomic: only the first of
 * two clicks (or two people) gets true. Released again if Meta refuses.
 */
export async function claimPrivateReply(accountId: string, id: string, userId: string): Promise<boolean> {
  const n = await prisma.$executeRaw`
    UPDATE social_comments SET private_reply_at = now(), private_reply_by = ${userId}::uuid, updated_at = now()
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND private_reply_at IS NULL AND deleted_at IS NULL
      AND commented_at > now() - make_interval(days => ${PRIVATE_REPLY_DAYS}::int)`
  return n === 1
}

export async function releasePrivateReply(accountId: string, id: string, userId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE social_comments SET private_reply_at = NULL, private_reply_by = NULL, updated_at = now()
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND private_reply_by = ${userId}::uuid`.catch(() => 0)
}

/** Send the private reply (Meta: recipient = the comment). */
export async function sendPrivateReply(c: CommentRow, auth: ChannelAuth, text: string): Promise<{ ok: true; recipientId: string | null; messageId: string | null } | { ok: false; error: string }> {
  const url = messagesUrl({ channel: c.channel, token: auth.token, igAccountId: auth.igAccountId, pageId: auth.pageId })
  const res = await fetch(`${url}?access_token=${encodeURIComponent(auth.token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: { comment_id: c.comment_id }, message: { text } }),
  }).catch(() => null)
  if (!res) return { ok: false, error: 'Could not reach Meta. Try again in a minute.' }
  const data = (await res.json().catch(() => ({}))) as { recipient_id?: string; message_id?: string; error?: MetaErr }
  if (!res.ok || data.error) {
    console.error('[social comments] private reply refused:', res.status, data.error?.code, data.error?.error_subcode, data.error?.message)
    return { ok: false, error: explainMetaError(data.error, res.status) }
  }
  const recipientId = typeof data.recipient_id === 'string' && META_ID.test(data.recipient_id) ? data.recipient_id : null
  return { ok: true, recipientId, messageId: typeof data.message_id === 'string' ? data.message_id.slice(0, 300) : null }
}

/**
 * After a private reply: the customer's chat in the Inbox (found or made),
 * with the reply in it, so their answer continues there.
 */
export async function recordPrivateReplyInInbox(input: {
  accountId: string; channel: SocialChannel; recipientId: string; name: string | null; userId: string; text: string; messageId: string | null
}): Promise<{ conversationId: string; contactId: string } | null> {
  const owner = await prisma.profile.findFirst({ where: { account_id: input.accountId }, orderBy: { created_at: 'asc' }, select: { user_id: true } })
  if (!owner) return null
  const idField = input.channel === 'instagram' ? 'instagram_id' : 'facebook_id'
  let contact = await prisma.contact.findFirst({ where: { account_id: input.accountId, [idField]: input.recipientId }, select: { id: true } })
  if (!contact) {
    contact = await prisma.contact.create({
      data: {
        account_id: input.accountId,
        user_id: owner.user_id,
        phone: input.recipientId,
        phone_normalized: input.recipientId.replace(/\D/g, ''),
        [idField]: input.recipientId,
        name: input.name ?? input.recipientId,
        opt_in_status: 'opted_in',
        opt_in_source: `${input.channel}_comment`,
        opt_in_at: new Date(),
      },
      select: { id: true },
    }).catch(async () => prisma.contact.findFirst({ where: { account_id: input.accountId, [idField]: input.recipientId }, select: { id: true } }))
    if (!contact) return null
  }
  let conv = await prisma.conversation.findFirst({ where: { account_id: input.accountId, contact_id: contact.id, channel: input.channel }, select: { id: true } })
  if (!conv) {
    conv = await prisma.conversation.create({
      data: { account_id: input.accountId, user_id: owner.user_id, contact_id: contact.id, channel: input.channel },
      select: { id: true },
    }).catch(async () => prisma.conversation.findFirst({ where: { account_id: input.accountId, contact_id: contact!.id, channel: input.channel }, select: { id: true } }))
    if (!conv) return null
  }
  await prisma.message.create({
    data: { conversation_id: conv.id, sender_type: 'agent', sender_id: input.userId, content_type: 'text', content_text: input.text, message_id: input.messageId, status: 'sent' },
  })
  await prisma.conversation.update({ where: { id: conv.id }, data: { last_message_text: input.text, last_message_at: new Date() } }).catch(() => null)
  return { conversationId: conv.id, contactId: contact.id }
}

// ── Comment-to-DM automation ───────────────────────────────────────────────

/**
 * An automation's private reply to a comment (the "send message" step of a
 * comment trigger). Same one-per-comment claim as the Comments screen, plus
 * a guard against being used to flood someone: at most one automatic
 * private reply per person per day in this workspace.
 */
export async function automatedPrivateReply(input: {
  accountId: string; socialCommentId: string; text: string; userId: string
  /** The private-reply queue's drain already took this hour's budget unit. */
  skipBudget?: boolean
}): Promise<{ ok: true; contactId: string | null } | { ok: false; error: string }> {
  const c = await loadComment(input.accountId, input.socialCommentId)
  if (!c) return { ok: false, error: 'comment not found' }
  if (c.kind === 'mention') return { ok: false, error: 'mentions cannot be answered privately' }
  if (!privateReplyOpen(c, new Date())) return { ok: false, error: 'private reply already sent or older than 7 days' }
  const t = cleanText(input.text, PRIVATE_REPLY_MAX[c.channel])
  if (!t.ok) return { ok: false, error: 'empty or too long message' }
  if (c.from_id) {
    const recent = await prisma.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM social_comments
      WHERE account_id = ${input.accountId}::uuid AND channel = ${c.channel} AND from_id = ${c.from_id}
        AND private_reply_at > now() - interval '1 day' LIMIT 1`.catch(() => [])
    if (recent.length > 0) return { ok: false, error: 'this person already got an automatic reply today' }
  }
  const auth = await channelAuth(input.accountId, c.channel)
  if (!auth) return { ok: false, error: 'channel not connected' }
  // Viral-reel guard: Meta allows 750 private replies an hour. One unit of
  // this hour's budget per send; with none left the reply waits in the queue
  // (most useful first) and goes out when budget frees up.
  // (Only a real workspace id has a budget row; every live account id is a uuid.)
  const queue = input.skipBudget || !UUID.test(input.accountId) ? null : await import('@/lib/meta/private-reply-queue')
  if (queue && !(await queue.takePrivateReplyBudget(input.accountId, c.channel))) {
    const q = await queue.enqueuePrivateReply({ accountId: input.accountId, channel: c.channel, commentId: c.id, text: t.text, userId: input.userId })
    return { ok: false, error: q.ok ? 'queued' : q.error }
  }
  if (!(await claimPrivateReply(input.accountId, c.id, input.userId))) {
    await queue?.refundPrivateReplyBudget(input.accountId, c.channel)
    return { ok: false, error: 'private reply already sent' }
  }
  const sent = await sendPrivateReply(c, auth, t.text)
  if (!sent.ok) {
    await releasePrivateReply(input.accountId, c.id, input.userId)
    return { ok: false, error: sent.error }
  }
  let contactId: string | null = null
  if (sent.recipientId) {
    const thread = await recordPrivateReplyInInbox({
      accountId: input.accountId, channel: c.channel, recipientId: sent.recipientId, name: c.from_name ?? (c.from_username ? `@${c.from_username}` : null),
      userId: input.userId, text: t.text, messageId: sent.messageId,
    }).catch(() => null)
    contactId = thread?.contactId ?? null
    if (contactId) {
      await prisma.$executeRaw`UPDATE social_comments SET contact_id = ${contactId}::uuid WHERE id = ${c.id}::uuid AND account_id = ${input.accountId}::uuid AND contact_id IS NULL`.catch(() => 0)
    }
  }
  await prisma.$executeRaw`UPDATE social_comments SET status = 'done', updated_at = now() WHERE id = ${c.id}::uuid AND account_id = ${input.accountId}::uuid`.catch(() => 0)
  return { ok: true, contactId }
}

/**
 * Send one private-reply body (any Send API message: text, quick replies,
 * a button card). `retry`: Meta refused this shape, so another may be tried
 * under the same claim. `unreachable`: Meta could not be reached — it may
 * have arrived, so nothing else is sent and the claim is kept.
 */
async function sendPrivateReplyBody(c: CommentRow, auth: ChannelAuth, message: Record<string, unknown>): Promise<
  { ok: true; recipientId: string | null; messageId: string | null } | { ok: false; error: string; retry: boolean; unreachable: boolean }
> {
  const url = messagesUrl({ channel: c.channel, token: auth.token, igAccountId: auth.igAccountId, pageId: auth.pageId })
  const res = await fetch(`${url}?access_token=${encodeURIComponent(auth.token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipient: { comment_id: c.comment_id }, message }),
  }).catch(() => null)
  if (!res) return { ok: false, error: 'Could not reach Meta. Try again in a minute.', retry: false, unreachable: true }
  const data = (await res.json().catch(() => ({}))) as { recipient_id?: string; message_id?: string; error?: MetaErr }
  if (!res.ok || data.error) {
    console.error('[social comments] private reply refused:', res.status, data.error?.code, data.error?.error_subcode, data.error?.message)
    // Token gone, rate limited, outside the window or not allowed: another shape cannot help.
    const code = data.error?.code
    const retry = code !== 190 && code !== 4 && code !== 613 && code !== 10 && code !== 551
    return { ok: false, error: explainMetaError(data.error, res.status), retry, unreachable: false }
  }
  const recipientId = typeof data.recipient_id === 'string' && META_ID.test(data.recipient_id) ? data.recipient_id : null
  return { ok: true, recipientId, messageId: typeof data.message_id === 'string' ? data.message_id.slice(0, 300) : null }
}

/**
 * The follow gate's private reply (src/lib/meta/follow-gate.ts). Same guards
 * as automatedPrivateReply — one claim per comment, 7 days, at most one
 * automatic private reply per person per day — but the body is a card.
 * `messages` are tried in order under that ONE claim (button card, then
 * quick reply, then plain text), only while Meta refuses the shape, so at
 * most one is ever delivered.
 */
export async function automatedPrivateReplyMessage(input: {
  accountId: string; socialCommentId: string; userId: string
  messages: Array<{ variant: 'card' | 'quick_reply' | 'text'; message: Record<string, unknown>; inboxText: string }>
}): Promise<{ ok: true; contactId: string | null; recipientId: string | null; variant: 'card' | 'quick_reply' | 'text' } | { ok: false; error: string }> {
  if (input.messages.length === 0) return { ok: false, error: 'nothing to send' }
  const c = await loadComment(input.accountId, input.socialCommentId)
  if (!c) return { ok: false, error: 'comment not found' }
  if (c.kind === 'mention') return { ok: false, error: 'mentions cannot be answered privately' }
  if (!privateReplyOpen(c, new Date())) return { ok: false, error: 'private reply already sent or older than 7 days' }
  if (c.from_id) {
    const recent = await prisma.$queryRaw<{ n: number }[]>`
      SELECT 1 AS n FROM social_comments
      WHERE account_id = ${input.accountId}::uuid AND channel = ${c.channel} AND from_id = ${c.from_id}
        AND private_reply_at > now() - interval '1 day' LIMIT 1`.catch(() => [])
    if (recent.length > 0) return { ok: false, error: 'this person already got an automatic reply today' }
  }
  const auth = await channelAuth(input.accountId, c.channel)
  if (!auth) return { ok: false, error: 'channel not connected' }
  // Same hourly allowance as every private reply. A card cannot wait in the
  // text-only queue, so with no budget left the gate says so instead.
  const queue = UUID.test(input.accountId) ? await import('@/lib/meta/private-reply-queue') : null
  if (queue && !(await queue.takePrivateReplyBudget(input.accountId, c.channel))) {
    return { ok: false, error: 'Meta hourly limit for private replies is used up; try again later' }
  }
  if (!(await claimPrivateReply(input.accountId, c.id, input.userId))) {
    await queue?.refundPrivateReplyBudget(input.accountId, c.channel)
    return { ok: false, error: 'private reply already sent' }
  }
  let sent: { ok: true; recipientId: string | null; messageId: string | null } | null = null
  let used = input.messages[0]
  let lastError = 'Meta refused the private reply.'
  for (const m of input.messages.slice(0, 3)) {
    const r = await sendPrivateReplyBody(c, auth, m.message)
    if (r.ok) { sent = r; used = m; break }
    if (r.unreachable) return { ok: false, error: r.error }
    lastError = r.error
    if (!r.retry) break
  }
  if (!sent) {
    await releasePrivateReply(input.accountId, c.id, input.userId)
    await queue?.refundPrivateReplyBudget(input.accountId, c.channel)
    return { ok: false, error: lastError }
  }
  let contactId: string | null = null
  if (sent.recipientId) {
    const thread = await recordPrivateReplyInInbox({
      accountId: input.accountId, channel: c.channel, recipientId: sent.recipientId, name: c.from_name ?? (c.from_username ? `@${c.from_username}` : null),
      userId: input.userId, text: used.inboxText, messageId: sent.messageId,
    }).catch(() => null)
    contactId = thread?.contactId ?? null
    if (contactId) {
      await prisma.$executeRaw`UPDATE social_comments SET contact_id = ${contactId}::uuid WHERE id = ${c.id}::uuid AND account_id = ${input.accountId}::uuid AND contact_id IS NULL`.catch(() => 0)
    }
  }
  await prisma.$executeRaw`UPDATE social_comments SET status = 'done', updated_at = now() WHERE id = ${c.id}::uuid AND account_id = ${input.accountId}::uuid`.catch(() => 0)
  return { ok: true, contactId, recipientId: sent.recipientId, variant: used.variant }
}

/**
 * Can comment automations be switched on? Yes once Meta has delivered a
 * comment to this workspace, or the connection's permissions include
 * comment access. Before that the trigger could never fire.
 */
export async function commentsReady(accountId: string): Promise<boolean> {
  const seen = await prisma.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM social_comments WHERE account_id = ${accountId}::uuid LIMIT 1`.catch(() => [])
  if (seen.length > 0) return true
  const perms = await prisma.$queryRaw<{ p: unknown }[]>`
    SELECT granted_permissions AS p FROM instagram_config WHERE account_id = ${accountId}::uuid
    UNION ALL
    SELECT granted_permissions AS p FROM facebook_config WHERE account_id = ${accountId}::uuid`.catch(() => [])
  const COMMENT_SCOPES = ['instagram_manage_comments', 'instagram_business_manage_comments', 'pages_manage_engagement']
  return perms.some((r) => Array.isArray(r.p) && r.p.some((s) => typeof s === 'string' && COMMENT_SCOPES.includes(s)))
}

// ── Mentions, comments off, leads ──────────────────────────────────────────

/**
 * An @mention of the account (webhook carries only ids): the words and the
 * post are fetched with our own token, from our own account's node, so
 * nothing is read that Meta did not show this account.
 */
export async function fetchMention(auth: ChannelAuth, ids: { mediaId: string; commentId?: string | null }): Promise<{
  text: string | null; username: string | null; caption: string | null; permalink: string | null; at: Date | null
} | null> {
  if (!auth.igAccountId || !auth.token.startsWith('EAA') || !META_ID.test(ids.mediaId)) return null
  const commentId = ids.commentId && META_ID.test(ids.commentId) ? ids.commentId : null
  const field = commentId
    ? `mentioned_comment.comment_id(${commentId}){text,timestamp,username,media{caption,permalink}}`
    : `mentioned_media.media_id(${ids.mediaId}){caption,permalink,timestamp,username}`
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${auth.igAccountId}?fields=${encodeURIComponent(field)}&access_token=${encodeURIComponent(auth.token)}`
  const res = await fetch(url, { cache: 'no-store' }).catch(() => null)
  if (!res?.ok) return null
  type M = { text?: string; caption?: string; timestamp?: string; username?: string; permalink?: string; media?: { caption?: string; permalink?: string } }
  const data = (await res.json().catch(() => ({}))) as { mentioned_comment?: M; mentioned_media?: M }
  const m = data.mentioned_comment ?? data.mentioned_media
  if (!m) return null
  const at = m.timestamp ? new Date(m.timestamp) : null
  return {
    text: clip(m.text ?? m.caption, 2200),
    username: clip(m.username, 100),
    caption: clip(m.media?.caption ?? m.caption, 300),
    permalink: safePermalink(m.media?.permalink ?? m.permalink),
    at: at && Number.isFinite(at.getTime()) ? at : null,
  }
}

/** Save a mention row (once), with the fetched words and post link. */
export async function saveMention(accountId: string, auth: ChannelAuth | null, ids: { mediaId: string; commentId?: string | null }): Promise<{ id: string; created: boolean } | null> {
  if (!META_ID.test(ids.mediaId)) return null
  const commentId = ids.commentId && META_ID.test(ids.commentId) ? ids.commentId : ids.mediaId
  const details = auth ? await fetchMention(auth, ids) : null
  const saved = await saveIncomingComment({
    accountId, channel: 'instagram', kind: 'mention', commentId, postId: ids.mediaId,
    fromName: details?.username ?? null, text: details?.text ?? '[mentioned you]', at: details?.at ?? null,
  })
  if (saved && details) {
    await prisma.$executeRaw`
      UPDATE social_comments SET post_caption = ${details.caption}, post_permalink = ${details.permalink}
      WHERE id = ${saved.id}::uuid AND account_id = ${accountId}::uuid`.catch(() => 0)
  }
  return saved
}

/** Turn comments on or off for an Instagram post of this account. */
export async function setPostComments(c: CommentRow, auth: ChannelAuth, enabled: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (c.channel !== 'instagram' || c.kind !== 'comment' || !c.post_id) {
    return { ok: false, error: 'Comments can be turned off only on your own Instagram posts.' }
  }
  const r = await graphCall('POST', `${graphHost('instagram', auth.token)}/${c.post_id}`, auth.token, { comment_enabled: String(enabled) })
  return r.ok ? { ok: true } : r
}
