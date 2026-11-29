/**
 * Comment moderation rules (Settings → Comments → Rules): when a new
 * comment matches every condition of a rule, its actions run — hide, mark
 * done, label, assign, a public reply (one of 1–3 variants), a private
 * message, or a lead (after the private message, which can make the
 * contact a lead needs). docs/plans/comments-inbox-plan.md §5.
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
import { automatedPrivateReply, channelAuth, cleanText, COMMENT_TEXT_MAX, loadComment, replyPublicly, setHidden } from '@/lib/meta/social-comments'
import { cleanPlain, isUuid } from '@/lib/meta/comment-triage'
import { INTENTS, SENTIMENTS } from '@/lib/meta/comment-ai'
import { emitToAccount } from '@/lib/socket'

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
        const c = await loadComment(accountId, commentId)
        const auth = c ? await channelAuth(accountId, c.channel) : null
        if (!c || !auth) return false
        // Rotate the variants so the same words are not posted under every comment.
        const text = a.reply![Math.floor(Math.random() * a.reply!.length)]
        const t = cleanText(text, COMMENT_TEXT_MAX[c.channel])
        if (!t.ok) return false
        const r = await replyPublicly(c, auth, t.text)
        if (!r.ok) return false
        const entry = JSON.stringify([{ id: r.replyId, text: t.text, by: null, rule: rule.id, at: new Date().toISOString() }])
        await prisma.$executeRaw`UPDATE social_comments SET replies = replies || ${entry}::jsonb, first_response_at = COALESCE(first_response_at, now()) WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid`
        return true
      }])
      if (a.dm && rule.created_by) todo.push(['dm', async () => {
        const r = await automatedPrivateReply({ accountId, socialCommentId: commentId, text: a.dm!, userId: rule.created_by! })
        return r.ok
      }])
      // After the private message, which may have made the contact.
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
