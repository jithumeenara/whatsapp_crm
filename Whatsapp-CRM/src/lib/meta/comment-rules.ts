/**
 * Comment moderation rules (Settings → Comments → Rules): when a new
 * comment matches every condition of a rule, its actions run — hide, mark
 * done, label, assign, a public reply (one of 1–3 variants), a private
 * message, or a lead (after the private message, which can make the
 * contact a lead needs). docs/plans/comments-inbox-plan.md §5.
 * An AI reply (comment-concierge.ts) drafts the public reply and/or the
 * private message from the knowledge base and sends it only when the code
 * guard removed nothing and the knowledge matched well; otherwise the run
 * is marked failed and the comment is left for a person.
 *
 * Safety:
 *  - A rule in 'observe' mode only records what it would have done
 *    (the first week, like the AI judgement rollout).
 *  - Hiding needs at least one real condition — never "hide everything".
 *  - Each action runs once per comment (unique rule + comment + action).
 *  - Every run is logged; a hide can be undone from the Hidden tab.
 *  - Never deletes. Never acts on mentions (someone else's post).
 */

import { prisma } from '@/lib/db'
import { automatedPrivateReply, channelAuth, PRIVATE_REPLY_MAX, cleanText, COMMENT_TEXT_MAX, loadComment, replyPublicly, setHidden } from '@/lib/meta/social-comments'
import { cleanPlain, isUuid } from '@/lib/meta/comment-triage'
import { INTENTS, SENTIMENTS } from '@/lib/meta/comment-ai'
import { emitToAccount } from '@/lib/socket'
// Types only: the concierge (and the AI pipeline behind it) loads on first use.
import type { CommentDrafts } from '@/lib/meta/comment-concierge'

export interface RuleConditions {
  channel?: 'instagram' | 'facebook'
  ads?: 'only' | 'exclude'
  post_ids?: string[]
  keywords?: string[]
  match?: 'contains' | 'word'
  has_link?: boolean
  has_phone?: boolean
  intents?: string[]
  sentiments?: string[]
  min_confidence?: number
  first_comment?: boolean
}
export interface RuleActions {
  hide?: boolean
  done?: boolean
  label?: string
  assign_to?: string
  reply?: string[]
  dm?: string
  /** Make a lead for the person (one open lead per person). Needs a
   *  contact: someone who messaged us, or the rule's own private message. */
  lead?: boolean
  /** Drafted by the AI from the knowledge base (comment-concierge.ts) and
   *  sent only when nothing was blocked and confidence is ≥ 0.7. */
  ai_reply?: { public?: boolean; private?: boolean }
  /** Offer "continue on WhatsApp" with a one-time code (wa-bridge.ts). Joins
   *  the rule's own private message when it has one — Meta allows only one
   *  private reply per comment — otherwise sends its own. */
  wa_bridge?: boolean
}
export interface Rule { id: string; name: string; enabled: boolean; mode: 'observe' | 'act'; conditions: RuleConditions; actions: RuleActions; created_by: string | null }

export interface CommentFacts {
  channel: 'instagram' | 'facebook'
  kind: 'comment' | 'mention'
  text: string
  post_id: string | null
  is_ad: boolean
  intent: string | null
  sentiment: string | null
  ai_confidence: number | null
  first_from_person: boolean
}

const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|in|net|org|io|xyz|top|me|link|ly|co)\b)/i
const PHONE = /(\+?\d[\d\s-]{8,}\d)/

/** Lower-case, collapse spaces — Malayalam is left as it is. */
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

function keywordHit(text: string, keywords: string[], match: 'contains' | 'word'): boolean {
  const t = norm(text)
  return keywords.some((k) => {
    const w = norm(k)
    if (!w) return false
    if (match === 'contains') return t.includes(w)
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(t)
  })
}

/** Does the comment meet every condition the rule sets? (No conditions = no match.) */
export function ruleMatches(cond: RuleConditions, f: CommentFacts): boolean {
  let any = false
  if (cond.channel) { any = true; if (f.channel !== cond.channel) return false }
  if (cond.ads) { any = true; if ((cond.ads === 'only') !== f.is_ad) return false }
  if (cond.post_ids?.length) { any = true; if (!f.post_id || !cond.post_ids.includes(f.post_id)) return false }
  if (cond.keywords?.length) { any = true; if (!keywordHit(f.text, cond.keywords, cond.match ?? 'contains')) return false }
  if (cond.has_link) { any = true; if (!LINK.test(f.text)) return false }
  if (cond.has_phone) { any = true; if (!PHONE.test(f.text)) return false }
  const conf = cond.min_confidence ?? 0.6
  if (cond.intents?.length) { any = true; if (!f.intent || !cond.intents.includes(f.intent) || (f.ai_confidence ?? 0) < conf) return false }
  if (cond.sentiments?.length) { any = true; if (!f.sentiment || !cond.sentiments.includes(f.sentiment) || (f.ai_confidence ?? 0) < conf) return false }
  if (cond.first_comment) { any = true; if (!f.first_from_person) return false }
  return any
}

/** Validates a rule from the settings screen. Returns the clean rule or a plain-word error. */
export function cleanRule(raw: unknown): { ok: true; name: string; mode: 'observe' | 'act'; enabled: boolean; conditions: RuleConditions; actions: RuleActions } | { ok: false; error: string } {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const name = cleanPlain(o.name, 60)
  if (!name) return { ok: false, error: 'Give the rule a name.' }
  const c = (o.conditions && typeof o.conditions === 'object' ? o.conditions : {}) as Record<string, unknown>
  const a = (o.actions && typeof o.actions === 'object' ? o.actions : {}) as Record<string, unknown>
  const list = (v: unknown, max: number, len: number) => (Array.isArray(v) ? v.map((x) => cleanPlain(x, len)).filter((x): x is string => Boolean(x)).slice(0, max) : [])
  const conditions: RuleConditions = {}
  if (c.channel === 'instagram' || c.channel === 'facebook') conditions.channel = c.channel
  if (c.ads === 'only' || c.ads === 'exclude') conditions.ads = c.ads
  const posts = list(c.post_ids, 50, 60).filter((p) => /^[0-9_]{1,60}$/.test(p))
  if (posts.length) conditions.post_ids = posts
  const kws = list(c.keywords, 50, 60)
  if (kws.length) { conditions.keywords = kws; conditions.match = c.match === 'word' ? 'word' : 'contains' }
  if (c.has_link === true) conditions.has_link = true
  if (c.has_phone === true) conditions.has_phone = true
  const intents = list(c.intents, 10, 20).filter((x) => (INTENTS as readonly string[]).includes(x))
  if (intents.length) conditions.intents = intents
  const sentiments = list(c.sentiments, 3, 20).filter((x) => (SENTIMENTS as readonly string[]).includes(x))
  if (sentiments.length) conditions.sentiments = sentiments
  if (typeof c.min_confidence === 'number' && c.min_confidence >= 0 && c.min_confidence <= 1) conditions.min_confidence = c.min_confidence
  if (c.first_comment === true) conditions.first_comment = true

  const actions: RuleActions = {}
  if (a.hide === true) actions.hide = true
  if (a.done === true) actions.done = true
  const label = cleanPlain(a.label, 30)
  if (label) actions.label = label
  if (isUuid(a.assign_to)) actions.assign_to = a.assign_to
  const replies = list(a.reply, 3, 1000)
  if (replies.length) actions.reply = replies
  const dm = cleanPlain(a.dm, 1000)
  if (dm) actions.dm = dm
  if (a.lead === true) actions.lead = true
  if (a.wa_bridge === true) actions.wa_bridge = true
  if (a.ai_reply && typeof a.ai_reply === 'object') {
    const r = a.ai_reply as Record<string, unknown>
    const ai: NonNullable<RuleActions['ai_reply']> = {}
    if (r.public === true) ai.public = true
    if (r.private === true) ai.private = true
    if (ai.public || ai.private) actions.ai_reply = ai
  }
  if (actions.ai_reply?.public && actions.reply) return { ok: false, error: 'Choose either your own public replies or an AI public reply, not both.' }
  if (actions.ai_reply?.private && actions.dm) return { ok: false, error: 'Choose either your own private message or an AI private message, not both.' }

  const hasCondition = Object.keys(conditions).filter((k) => k !== 'match').length > 0
  if (!hasCondition) return { ok: false, error: 'Add at least one condition (a keyword, a link, an AI reading, a post…).' }
  if (Object.keys(actions).length === 0) return { ok: false, error: 'Choose at least one thing for the rule to do.' }
  return { ok: true, name, mode: o.mode === 'act' ? 'act' : 'observe', enabled: o.enabled !== false, conditions, actions }
}

async function loadRules(accountId: string): Promise<Rule[]> {
  try {
    return await prisma.$queryRaw<Rule[]>`
      SELECT id::text AS id, name, enabled, mode, conditions, actions, created_by::text AS created_by
      FROM comment_rules WHERE account_id = ${accountId}::uuid AND enabled = true ORDER BY position, created_at LIMIT 50`
  } catch {
    return []
  }
}

/** Claims one action of one rule on one comment (unique key) — false when it already ran. */
async function claimRun(accountId: string, ruleId: string, commentId: string, action: string, observed: boolean): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO comment_rule_runs (account_id, rule_id, comment_id, action, observed)
    VALUES (${accountId}::uuid, ${ruleId}::uuid, ${commentId}::uuid, ${action}, ${observed})
    ON CONFLICT (rule_id, comment_id, action) DO NOTHING RETURNING id::text AS id`.catch(() => [] as { id: string }[])
  return rows[0]?.id ?? null
}

const CHANNEL_NAME = { instagram: 'Instagram', facebook: 'Facebook' } as const

/** Why this comment became a lead, in one line for the lead's timeline. */
export function leadReason(f: Pick<CommentFacts, 'channel' | 'intent' | 'text'>, ruleName: string): string {
  const what = f.intent && f.intent !== 'other' ? f.intent : `rule “${ruleName}”`
  const flat = f.text.replace(/\s+/g, ' ').trim()
  const quote = flat.slice(0, 140)
  return `${CHANNEL_NAME[f.channel]} comment: ${what}${quote ? ` — “${quote}${flat.length > 140 ? '…' : ''}”` : ''}`
}

/**
 * The rule's "make lead" action. The comment's contact is read again here
 * (the rule's private message, run just before, may have made it). No
 * contact — a stranger who never messaged — means no lead: a comment alone
 * is not a contact. An open lead for the same person is never doubled.
 */
export async function leadFromComment(accountId: string, commentId: string, rule: Pick<Rule, 'name' | 'created_by'>, facts: CommentFacts): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ contact_id: string | null; from_id: string | null }[]>`
    SELECT contact_id::text AS contact_id, from_id FROM social_comments WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid AND deleted_at IS NULL`
  let contactId = rows[0]?.contact_id ?? null
  const fromId = rows[0]?.from_id ?? null
  // Not linked on this comment, but we may know them already (they messaged,
  // or an earlier comment's private message made the contact): look them up
  // by their Instagram / Facebook id, as saving a comment does.
  if (!contactId && fromId) {
    const where = facts.channel === 'instagram' ? { account_id: accountId, instagram_id: fromId } : { account_id: accountId, facebook_id: fromId }
    contactId = (await prisma.contact.findFirst({ where, select: { id: true } }))?.id ?? null
    if (contactId) {
      await prisma.$executeRaw`UPDATE social_comments SET contact_id = ${contactId}::uuid WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid AND contact_id IS NULL`.catch(() => 0)
    }
  }
  if (!contactId) return false
  let userId = rule.created_by
  if (!userId || !(await prisma.profile.findFirst({ where: { user_id: userId, account_id: accountId }, select: { user_id: true } }))) {
    userId = (await prisma.profile.findFirst({ where: { account_id: accountId }, orderBy: { created_at: 'asc' }, select: { user_id: true } }))?.user_id ?? null
  }
  if (!userId) return false
  const { createLeadFromAutomation } = await import('@/lib/leads/create-from-automation')
  const outcome = await createLeadFromAutomation({
    accountId, userId, contactId, message: '',
    // Written as the lead form's own labels, so the source shows right there.
    config: { source: CHANNEL_NAME[facts.channel], assign_method: 'pool', skip_if_open_lead: true },
    queueScope: 'comment-rule',
  })
  if (outcome.created && outcome.leadId) {
    await prisma.leadActivity.create({
      data: { account_id: accountId, lead_id: outcome.leadId, contact_id: contactId, type: 'note', title: 'From a comment', description: leadReason(facts, rule.name) },
    }).catch(() => {})
  }
  // Already has an open lead: nothing more to do, and that is fine. Any
  // other "not created" (the contact vanished meanwhile) is a failure.
  return outcome.created || /open lead/.test(outcome.detail)
}

/** Posts a rule's public reply under the comment and records it on the card. */
/** Posts a rule's public reply; returns the text actually posted, or null. */
async function postRuleReply(accountId: string, commentId: string, ruleId: string, text: string, opts: { privateToo?: boolean } = {}): Promise<string | null> {
  const c = await loadComment(accountId, commentId)
  const auth = c ? await channelAuth(accountId, c.channel) : null
  if (!c || !auth) return null
  // A viral spike (private replies queued near Meta's hourly cap): when this
  // rule also sends a private message, the public reply becomes the
  // business's short "check your DM" text, if set — never a false promise.
  const spike = opts.privateToo
    ? await import('@/lib/meta/private-reply-queue').then((m) => m.spikePublicReply(accountId, c.channel)).catch(() => null)
    : null
  const t = cleanText(typeof spike === 'string' && spike.trim() ? spike : text, COMMENT_TEXT_MAX[c.channel])
  if (!t.ok) return null
  const r = await replyPublicly(c, auth, t.text)
  if (!r.ok) return null
  const entry = JSON.stringify([{ id: r.replyId, text: t.text, by: null, rule: ruleId, at: new Date().toISOString() }])
  await prisma.$executeRaw`UPDATE social_comments SET replies = replies || ${entry}::jsonb, first_response_at = COALESCE(first_response_at, now()) WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`
  return t.text
}

/** A rule's private message. The hourly budget / queue (viral-reel guard)
 *  is applied inside automatedPrivateReply, for every automatic sender. */
async function rulePrivateReply(accountId: string, commentId: string, text: string, userId: string): Promise<boolean> {
  const r = await automatedPrivateReply({ accountId, socialCommentId: commentId, text, userId })
  // Queued past Meta's hourly cap: it will go out, so this run is not a failure.
  return r.ok || r.error === 'queued'
}

/** At most this many AI comment drafts per workspace per hour (a viral post
 *  must not spend the month's AI budget in an hour). */
export const AI_DRAFTS_PER_HOUR = 300
async function aiDraftsLeftThisHour(accountId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM comment_ai_drafts WHERE account_id = ${accountId}::uuid AND created_at > now() - interval '1 hour'`.catch(() => [] as { n: number }[])
  return (rows[0]?.n ?? 0) < AI_DRAFTS_PER_HOUR
}

/** Another rule already answered this comment with an AI reply of this kind
 *  (the run key is per rule, so this keeps it to once per comment). */
async function aiAlreadyRan(accountId: string, commentId: string, ruleId: string, action: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT 1::int AS n FROM comment_rule_runs WHERE account_id = ${accountId}::uuid AND comment_id = ${commentId}::uuid
      AND action = ${action} AND rule_id <> ${ruleId}::uuid AND observed = false AND ok = true LIMIT 1`.catch(() => [] as { n: number }[])
  return rows.length > 0
}

const markFailed = (runId: string) => prisma.$executeRaw`UPDATE comment_rule_runs SET ok = false WHERE id = ${runId}::uuid`.catch(() => 0)

/** Runs every enabled rule against one new comment. Never throws. */
export async function runCommentRules(accountId: string, commentId: string): Promise<number> {
  let acted = 0
  try {
    const rules = await loadRules(accountId)
    if (rules.length === 0) return 0
    const rows = await prisma.$queryRaw<Array<CommentFacts & { from_id: string | null }>>`
      SELECT channel, COALESCE(kind, 'comment') AS kind, COALESCE(text, '') AS text, post_id, is_ad, intent, sentiment, ai_confidence, from_id,
        NOT EXISTS (SELECT 1 FROM social_comments o WHERE o.account_id = c.account_id AND o.channel = c.channel AND o.from_id = c.from_id
                    AND o.post_id IS NOT DISTINCT FROM c.post_id AND o.id <> c.id AND o.commented_at < c.commented_at) AS first_from_person
      FROM social_comments c WHERE c.id = ${commentId}::uuid AND c.account_id = ${accountId}::uuid AND c.deleted_at IS NULL`
    const facts = rows[0]
    if (!facts || facts.kind === 'mention') return 0
    for (const rule of rules) {
      if (!ruleMatches(rule.conditions ?? {}, facts)) continue
      const observed = rule.mode !== 'act'
      const a = rule.actions ?? {}
      const todo: Array<[string, () => Promise<boolean>]> = []
      if (a.hide) todo.push(['hide', async () => {
        const c = await loadComment(accountId, commentId)
        const auth = c ? await channelAuth(accountId, c.channel) : null
        if (!c || !auth) return false
        const r = await setHidden(c, auth, true)
        if (!r.ok) return false
        await prisma.$executeRaw`UPDATE social_comments SET is_hidden = true, hidden_by_rule_id = ${rule.id}::uuid, updated_at = now() WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`
        return true
      }])
      if (a.done) todo.push(['done', async () => (await prisma.$executeRaw`UPDATE social_comments SET status = 'done', updated_at = now() WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`) > 0])
      if (a.label) todo.push(['label', async () => (await prisma.$executeRaw`
        UPDATE social_comments SET labels = CASE WHEN ${a.label} = ANY(labels) OR cardinality(labels) >= 10 THEN labels ELSE array_append(labels, ${a.label}) END
        WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`) > 0])
      if (a.assign_to) todo.push(['assign', async () => {
        const member = await prisma.profile.findFirst({ where: { user_id: a.assign_to, account_id: accountId }, select: { user_id: true } })
        if (!member) return false
        return (await prisma.$executeRaw`UPDATE social_comments SET assigned_to = ${member.user_id}::uuid WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid AND assigned_to IS NULL`) > 0
      }])
      if (a.reply?.length) todo.push(['reply', async () => {
        // Rotate the variants so the same words are not posted under every comment.
        const text = a.reply![Math.floor(Math.random() * a.reply!.length)]
        return (await postRuleReply(accountId, commentId, rule.id, text, { privateToo: Boolean(a.dm || a.ai_reply?.private) })) !== null
      }])
      // WhatsApp bridge: one private reply per comment, so the line joins the
      // rule's own private message (fixed or AI) when there is one.
      let bridgeAttached = false
      let privateSent = false
      const joinsOwn = Boolean(rule.created_by && (a.dm || a.ai_reply?.private))
      const withBridge = async (text: string): Promise<string> => {
        if (!a.wa_bridge) return text
        const b = await import('@/lib/meta/wa-bridge')
        const made = await b.createBridgeCode(accountId, commentId)
        if (!made) return text
        bridgeAttached = true
        const line = b.bridgeMessage(made.link, made.code)
        // Meta's private-reply length limit: the bridge line always fits,
        // the message before it is shortened if it must be.
        const room = PRIVATE_REPLY_MAX[facts.channel] - [...line].length - 2
        const chars = [...text]
        const base = chars.length > room ? `${chars.slice(0, Math.max(0, room - 1)).join('').trimEnd()}…` : text
        return `${base}

${line}`
      }
      const sendPrivate = async (text: string): Promise<boolean> => {
        const ok = await rulePrivateReply(accountId, commentId, await withBridge(text), rule.created_by!)
        if (ok) privateSent = true
        return ok
      }
      if (a.dm && rule.created_by) todo.push(['dm', () => sendPrivate(a.dm!)])
      // AI replies: after the fixed private message, before the lead (an AI
      // private message can make the contact a lead needs). Drafted once for
      // both, only when acting; each sent only when clean and confident.
      const ai = a.ai_reply
      if (ai?.public || (ai?.private && rule.created_by)) {
        let drafted: Promise<CommentDrafts> | null = null
        const concierge = () => import('@/lib/meta/comment-concierge')
        const drafts = () => (drafted ??= concierge().then((m) => m.draftCommentReplies(accountId, commentId, {
          modes: { public: Boolean(ai.public), private: Boolean(ai.private && rule.created_by) },
          userId: rule.created_by,
        })))
        const aiRun = (mode: 'public' | 'private', send: (text: string) => Promise<string | null>) => async () => {
          const action = mode === 'public' ? 'ai_public' : 'ai_private'
          if (await aiAlreadyRan(accountId, commentId, rule.id, action)) return false
          if (!drafted && !(await aiDraftsLeftThisHour(accountId))) return false
          const m = await concierge()
          const d = (await drafts())[mode]
          const log = (sent: boolean, reason: string) => m.logCommentDraft({ accountId, commentId, ruleId: rule.id, mode, draft: d, sent, reason })
          if (!d || !d.text.trim()) { await log(false, 'no_draft'); return false }
          if (d.blocked.length) { await log(false, 'blocked'); return false }
          if (!m.isSendable(d)) { await log(false, 'low_confidence'); return false }
          const posted = await send(d.text)
          // Log what really went out (during a spike the public text differs).
          await m.logCommentDraft({ accountId, commentId, ruleId: rule.id, mode, draft: posted && posted !== d.text ? { ...d, text: posted } : d, sent: Boolean(posted), reason: posted ? 'sent' : 'send_failed' })
          return Boolean(posted)
        }
        if (ai.public) todo.push(['ai_public', aiRun('public', (text) => postRuleReply(accountId, commentId, rule.id, text, { privateToo: Boolean(a.dm || ai.private) }))])
        if (ai.private && rule.created_by) todo.push(['ai_private', aiRun('private', async (text) => ((await sendPrivate(text)) ? text : null))])
      }
      if (a.wa_bridge && rule.created_by) todo.push(['wa_bridge', async () => {
        // Joined the rule's own private message when that went out; when it
        // did not (AI draft blocked, say), the bridge goes out on its own.
        if (joinsOwn && privateSent) return bridgeAttached
        const b = await import('@/lib/meta/wa-bridge')
        const made = await b.createBridgeCode(accountId, commentId)
        if (!made) { console.warn('[comment-rules] wa_bridge: no WhatsApp number connected for this workspace'); return false }
        return rulePrivateReply(accountId, commentId, b.bridgeMessage(made.link, made.code), rule.created_by!)
      }])
      // After the private messages, which may have made the contact.
      if (a.lead) todo.push(['lead', () => leadFromComment(accountId, commentId, rule, facts)])
      for (const [action, run] of todo) {
        const runId = await claimRun(accountId, rule.id, commentId, action, observed)
        if (!runId || observed) continue
        const ok = await run().catch((e) => { console.warn(`[comment-rules] ${action} failed:`, e instanceof Error ? e.message : e); return false })
        if (!ok) await markFailed(runId)
        else acted++
      }
    }
    if (acted > 0) emitToAccount(accountId, 'social_comment', { id: commentId })
  } catch (err) {
    console.warn('[comment-rules] skipped:', err instanceof Error ? err.message : err)
  }
  return acted
}

/** Undo a rule's hide: show the comment again at Meta and mark the run undone. */
export async function undoRuleHide(accountId: string, commentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = await loadComment(accountId, commentId)
  if (!c) return { ok: false, error: 'Comment not found.' }
  const auth = await channelAuth(accountId, c.channel)
  if (!auth) return { ok: false, error: `${c.channel === 'instagram' ? 'Instagram' : 'Facebook'} is not connected.` }
  const r = await setHidden(c, auth, false)
  if (!r.ok) return { ok: false, error: r.error }
  await prisma.$executeRaw`UPDATE social_comments SET is_hidden = false, hidden_by_rule_id = NULL, updated_at = now() WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`
  await prisma.$executeRaw`UPDATE comment_rule_runs SET undone_at = now() WHERE account_id = ${accountId}::uuid AND comment_id = ${commentId}::uuid AND action = 'hide' AND undone_at IS NULL`.catch(() => 0)
  return { ok: true }
}
