/**
 * Learning the owner's answers (1b extra, owner 2026-12-29).
 *
 * For three kinds of question — who should take a lead (assign, stuck_lead),
 * is this chat a lead (make_lead), who calls a big lead (big_lead) — the
 * agent counts how often a person took its own suggestion. When the last 10
 * answers of one kind all did, it asks ONCE: "Shall I decide these myself?"
 * (decision kind auto_rule). Only after a Yes does it answer that kind
 * itself, always with its own suggestion, in the name of the person who said
 * Yes, and it tells the owners each time with an Undo button (kind
 * auto_done). One Undo stops it at once; from then on it asks again, and a
 * new run of 10 is needed before it offers again. Stop in Settings does the
 * same without undoing anything.
 *
 * It never decides alone unless: the rule is on, the person who allowed it is
 * still an owner or admin here, Lead AI writes (Assist or Autopilot),
 * Decisions when stuck is on, and the question has a suggestion it may take
 * (a person for the lead, Make it a lead, Ask <owner> to call). Nothing here
 * messages a customer except what the answer itself would do.
 * No next/server imports (the sweep started by server.ts calls this).
 */
import { prisma } from '@/lib/db'
import { capabilitiesOf, normalizeMode } from '../modes'
import type { DecisionKind, DecisionOption, OptionKey } from './contract'
import { peopleFor, roleMayAnswer, roleOf } from './ask'
import { readDecisionSettings } from './settings'
import { cleanLine } from './text'
import { answerOf, firstNames, getDecision, insertDecision, questionOf, type DecisionRow, type StoredQuestion } from './store'
import { CALL_FOLLOW_UP_TITLE, leadNote } from './followup'

export type AutoGroup = 'assign' | 'make_lead' | 'big_lead'
export const AUTO_GROUPS: readonly AutoGroup[] = ['assign', 'make_lead', 'big_lead']
export type RuleStatus = 'asked' | 'on' | 'declined' | 'stopped'

/** This many answers in a row that took the suggestion, then the agent offers. */
export const STREAK = 10
/** How far back to look for them (rows with no suggestion are skipped, so a little more than STREAK). */
const LOOK_BACK = 60
const PERSON_VIA = ['telegram', 'whatsapp', 'app'] as const

export const GROUP_KINDS: Record<AutoGroup, DecisionKind[]> = {
  assign: ['assign', 'stuck_lead'],
  make_lead: ['make_lead'],
  big_lead: ['big_lead'],
}

/** Plain words for each kind of question, as in "decide <label> myself". */
export const GROUP_LABEL: Record<AutoGroup, string> = {
  assign: 'who should take a lead',
  make_lead: 'whether a new chat is a lead',
  big_lead: 'who calls a big lead',
}

export function groupOf(kind: string): AutoGroup | null {
  for (const g of AUTO_GROUPS) if ((GROUP_KINDS[g] as string[]).includes(kind)) return g
  return null
}

export const isAutoGroup = (v: unknown): v is AutoGroup => typeof v === 'string' && (AUTO_GROUPS as readonly string[]).includes(v)

/** The agent's own suggestion among the options, when it is one the agent may take alone. Pure. */
export function autoPick(options: ReadonlyArray<Pick<DecisionOption, 'key' | 'recommended'>>): OptionKey | null {
  const rec = options.find((o) => o.recommended)
  if (!rec) return null
  if (rec.key.startsWith('agent:') || rec.key === 'make_lead' || rec.key === 'call_owner') return rec.key
  return null
}

/** Did the person take the agent's suggestion? null = there was none it could take. Pure. */
export function tookSuggestion(row: { question: unknown; answer: unknown }): boolean | null {
  const r = row as Pick<DecisionRow, 'question' | 'answer'>
  const pick = autoPick(questionOf(r).options)
  if (!pick) return null
  const option = answerOf(r).option
  if (typeof option !== 'string') return null
  return option === pick
}

/** Newest first. True when the newest STREAK answers that had a suggestion all took it. Pure. */
export function streakReady(rows: ReadonlyArray<{ question: unknown; answer: unknown }>): boolean {
  const counted = rows.map(tookSuggestion).filter((t): t is boolean => t !== null)
  return counted.length >= STREAK && counted.slice(0, STREAK).every(Boolean)
}

export interface AutoRuleRow {
  id: string
  account_id: string
  grp: string
  status: string
  changed_by: string | null
  changed_at: Date
  note: string | null
}

/** The rule for one kind of question; null when there is none or the table is not migrated yet (then nothing is learned). */
export async function readRule(accountId: string, grp: AutoGroup): Promise<AutoRuleRow | null | 'unavailable'> {
  try {
    return await prisma.leadAgentAutoRule.findFirst({ where: { account_id: accountId, grp } })
  } catch (err) {
    console.error('[lead-decisions] could not read the learned rules:', err instanceof Error ? err.message : err)
    return 'unavailable'
  }
}

/** Is a "Shall I decide these myself?" question for this kind still open? */
async function openOffer(accountId: string, grp: AutoGroup): Promise<boolean> {
  const n = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, kind: 'auto_rule', status: { in: ['pending', 'snoozed'] }, recommendation: { path: ['grp'], equals: grp } },
  })
  return n > 0
}

/** The answers of this workspace's owners and admins (never a supervisor's) that count for one kind, newest first, after `since`. */
async function recentAnswers(accountId: string, grp: AutoGroup, since: Date | null) {
  const owners = (await peopleFor(accountId, 'owner')).map((p) => p.userId)
  if (owners.length === 0) return []
  const rows = await prisma.leadAgentDecision.findMany({
    where: {
      account_id: accountId,
      kind: { in: GROUP_KINDS[grp] },
      status: 'answered',
      decided_via: { in: [...PERSON_VIA] },
      decided_by: { in: owners },
      ...(since ? { decided_at: { gt: since } } : {}),
    },
    orderBy: { decided_at: 'desc' },
    take: LOOK_BACK,
    select: { question: true, answer: true, dedupe_key: true },
  })
  // The sample question from Settings is a test, never an answer.
  return rows.filter((r) => !r.dedupe_key.startsWith('sample:'))
}

function offerQuestion(grp: AutoGroup): StoredQuestion {
  const what = GROUP_LABEL[grp]
  return {
    headline: `You took my suggestion the last ${STREAK} times on ${what}. Shall I decide these myself from now on?`,
    fields: [
      { label: 'What', value: what.charAt(0).toUpperCase() + what.slice(1) },
      { label: 'How', value: 'I always take my own suggestion, as you did, and tell you each time with an Undo button.' },
      { label: 'Stop', value: 'One Undo stops it, or Stop under Settings, Lead AI, Decisions.' },
    ],
    options: [
      { key: 'auto_yes', label: 'Yes, decide these' },
      { key: 'auto_no', label: 'No, keep asking' },
    ],
  }
}

/**
 * After a person answered: when their last STREAK answers of this kind all took the suggestion, ask once whether the
 * agent may decide these itself. Never throws.
 */
export async function offerIfLearned(accountId: string, kind: string, now: Date): Promise<boolean> {
  try {
    const grp = groupOf(kind)
    if (!grp) return false
    const rule = await readRule(accountId, grp)
    if (rule === 'unavailable') return false
    if (rule && rule.status === 'on') return false
    // Asked, but that question was closed without an answer (expired, switched off): it may be asked again later.
    if (rule && rule.status === 'asked' && (await openOffer(accountId, grp))) return false
    // A No or a Stop counts from then: a new run of answers is needed.
    const rows = await recentAnswers(accountId, grp, rule ? rule.changed_at : null)
    if (!streakReady(rows)) return false
    const settings = await readDecisionSettings(accountId)
    if (!settings.enabled) return false
    // It only decides where Lead AI writes (Assist, Autopilot): no offer it could not keep.
    const agent = await prisma.leadAgentSettings.findUnique({ where: { account_id: accountId }, select: { mode: true } })
    if (!capabilitiesOf(normalizeMode(agent?.mode)).writesInternally) return false

    // Only one offer at a time: the rule moves to 'asked' with a conditional write, so two answers at once offer once.
    if (!rule) {
      try {
        await prisma.leadAgentAutoRule.create({ data: { account_id: accountId, grp, status: 'asked', changed_at: now } })
      } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') return false
        throw err
      }
    } else {
      const moved = await prisma.leadAgentAutoRule.updateMany({
        where: { id: rule.id, account_id: accountId, status: rule.status, changed_at: rule.changed_at },
        data: { status: 'asked', changed_at: now },
      })
      if (moved.count === 0) return false
    }
    try {
      const row = await insertDecision({
        accountId, kind: 'auto_rule', urgent: false, leadId: null, conversationId: null, contactId: null,
        question: offerQuestion(grp), recommendation: { grp }, dedupeKey: `autorule:${grp}:${now.getTime()}`,
      })
      if (row) return true
    } catch (err) {
      console.error('[lead-decisions] could not store the learning question:', err instanceof Error ? err.message : err)
    }
    // Not asked after all: back to how it was, so the next answer can offer again.
    await prisma.leadAgentAutoRule.updateMany({
      where: { account_id: accountId, grp, status: 'asked', changed_at: now },
      data: rule ? { status: rule.status, changed_at: rule.changed_at } : { status: 'declined', changed_at: new Date(0) },
    })
    return false
  } catch (err) {
    console.error('[lead-decisions] could not check what was learned:', err instanceof Error ? err.message : err)
    return false
  }
}

/** The answer to "Shall I decide these myself?": on (yes) or declined (no, or no answer). Only while it is still asked. */
export async function settleOffer(accountId: string, grp: AutoGroup, yes: boolean, userId: string | null, now: Date): Promise<boolean> {
  const r = await prisma.leadAgentAutoRule.updateMany({
    where: { account_id: accountId, grp, status: 'asked' },
    data: { status: yes ? 'on' : 'declined', changed_by: userId, changed_at: now, note: yes ? null : (userId ? 'Said no' : 'No answer') },
  })
  return r.count > 0
}

/** Stops deciding alone (Undo, Stop, the person who allowed it is no longer an owner/admin). Only while it is on. */
export async function stopRule(accountId: string, grp: AutoGroup, userId: string | null, note: string, now: Date): Promise<boolean> {
  const r = await prisma.leadAgentAutoRule.updateMany({
    where: { account_id: accountId, grp, status: 'on' },
    data: { status: 'stopped', changed_by: userId, changed_at: now, note: cleanLine(note, 200) },
  })
  return r.count > 0
}

/** For Settings: which kinds the agent decides itself now, and who allowed it. */
export async function listRules(accountId: string): Promise<Array<{ group: AutoGroup; label: string; status: RuleStatus; since: string; by: string | null }>> {
  const rows: AutoRuleRow[] = await prisma.leadAgentAutoRule.findMany({ where: { account_id: accountId }, orderBy: { grp: 'asc' } })
  for (const r of rows) {
    if (r.status === 'asked' && isAutoGroup(r.grp) && !(await openOffer(accountId, r.grp))) r.status = 'declined'
  }
  const ids = [...new Set(rows.map((r) => r.changed_by).filter((v): v is string => !!v))]
  const names = ids.length > 0 ? await firstNames(accountId, ids) : new Map<string, string>()
  return rows
    .filter((r) => isAutoGroup(r.grp) && (r.status === 'asked' || r.status === 'on' || r.status === 'declined' || r.status === 'stopped'))
    .map((r) => ({
      group: r.grp as AutoGroup,
      label: GROUP_LABEL[r.grp as AutoGroup],
      status: r.status as RuleStatus,
      since: r.changed_at.toISOString(),
      by: r.changed_by ? (names.get(r.changed_by) ?? null) : null,
    }))
}

/** The first word of the subject of a question, for one-line notices. */
function subjectOf(q: StoredQuestion): string {
  const v = q.fields.find((x) => /^(customer|lead)$/i.test(x.label))?.value ?? ''
  if (/^a customer\b/i.test(v)) return 'the customer'
  return v.split(' ')[0] || 'the chat'
}

/** The name of the person the agent picked (agent:<id>), or null. */
async function pickedName(accountId: string, pick: OptionKey): Promise<{ id: string; name: string } | null> {
  if (!pick.startsWith('agent:')) return null
  const id = pick.slice('agent:'.length)
  const names = await firstNames(accountId, [id])
  return { id, name: names.get(id) ?? 'a colleague' }
}

/**
 * A question was just stored: when the agent may decide this kind itself, it answers with its own suggestion and tells
 * the owners (Undo). true = decided; false = ask as usual. Never throws.
 */
export async function decideIfLearned(row: DecisionRow, now: Date): Promise<boolean> {
  try {
    const grp = groupOf(row.kind)
    if (!grp || row.dedupe_key.startsWith('sample:')) return false
    const q = questionOf(row)
    const pick = autoPick(q.options)
    if (!pick) return false
    const rule = await readRule(row.account_id, grp)
    if (rule === 'unavailable' || !rule || rule.status !== 'on' || !rule.changed_by) return false
    if (!roleMayAnswer(await roleOf(row.account_id, rule.changed_by), 'owner')) {
      await stopRule(row.account_id, grp, null, 'The person who allowed it is no longer an owner or admin here.', now)
      return false
    }
    const agent = await prisma.leadAgentSettings.findUnique({ where: { account_id: row.account_id }, select: { mode: true } })
    if (!capabilitiesOf(normalizeMode(agent?.mode)).writesInternally) return false
    if (!(await readDecisionSettings(row.account_id)).enabled) return false

    // The chats of this customer nobody has yet: taking the lead gives them to that person too, and Undo gives back only these.
    const freeChats = pick.startsWith('agent:') && row.contact_id
      ? (await prisma.conversation.findMany({ where: { account_id: row.account_id, contact_id: row.contact_id, assigned_agent_id: null }, select: { id: true }, take: 20 })).map((c) => c.id)
      : []
    const { answer } = await import('./core')
    const res = await answer({ accountId: row.account_id, decisionId: row.id, option: pick, actor: { userId: rule.changed_by, firstName: 'Lead AI', via: 'auto' } })
    if (!res.ok) return false
    // Decided: from here it is answered, whatever happens to the notice.
    try {
      await tellOwners(row, grp, pick, q, now, freeChats)
    } catch (err) {
      console.error('[lead-decisions] decided, but could not tell the owners:', err instanceof Error ? err.message : err)
    }
    return true
  } catch (err) {
    console.error('[lead-decisions] could not decide alone:', err instanceof Error ? err.message : err)
    return false
  }
}

/** The "I decided this — OK / Undo" notice. Batched like any quiet question; no answer means OK. */
async function tellOwners(row: DecisionRow, grp: AutoGroup, pick: OptionKey, q: StoredQuestion, now: Date, freeChats: string[]): Promise<void> {
  const fresh = (await getDecision(row.account_id, row.id)) ?? row
  const done = answerOf(fresh)
  // Nothing changed (the lead already had an owner, the chat already had a lead): nothing to tell, nothing to undo.
  if (done.assigned === false) return
  if (pick === 'make_lead' && done.lead_created !== true) return
  const subject = subjectOf(q)
  const person = await pickedName(row.account_id, pick)
  const rec = (row.recommendation ?? {}) as { owner_id?: unknown }
  const owner = typeof rec.owner_id === 'string' ? (await firstNames(row.account_id, [rec.owner_id])).get(rec.owner_id) ?? 'the owner' : 'the owner'
  const did = pick === 'make_lead' ? `Made ${subject} a lead`
    : pick === 'call_owner' ? `Asked ${owner} to call ${subject}`
    : `Gave ${subject} to ${person?.name ?? 'a colleague'}`
  const leadId = fresh.lead_id ?? (typeof answerOf(fresh).lead_id === 'string' ? (answerOf(fresh).lead_id as string) : null)
  try {
    await insertDecision({
      accountId: row.account_id, kind: 'auto_done', urgent: false, leadId, conversationId: row.conversation_id, contactId: row.contact_id,
      question: {
        headline: `I decided: ${cleanLine(did, 120)}`,
        fields: [
          { label: 'Lead', value: cleanLine(q.fields.find((x) => /^(customer|lead)$/i.test(x.label))?.value ?? subject, 60) },
          { label: 'Done', value: cleanLine(did, 120) },
          { label: 'Why', value: `You took my suggestion the last ${STREAK} times on ${GROUP_LABEL[grp]}.` },
        ],
        options: [
          { key: 'auto_ok', label: 'OK' },
          { key: 'auto_undo', label: 'Undo' },
        ],
      },
      recommendation: {
        grp, decision_id: row.id, option: pick,
        ...(person ? { to_user: person.id } : {}),
        ...(typeof rec.owner_id === 'string' ? { owner_id: rec.owner_id } : {}),
        ...(freeChats.length > 0 ? { free_chats: freeChats } : {}),
        decided_at: now.toISOString(),
      },
      dedupeKey: `autodone:${row.id}`,
    })
  } catch (err) {
    console.error('[lead-decisions] decided, but could not store the notice:', err instanceof Error ? err.message : err)
  }
}

/**
 * Undo of one decision the agent made alone. Each part changes something only while it is still as the agent left
 * it; anything a person changed since stays. Returns one sentence for the person. Never deletes anything.
 */
export async function undoAutoDecision(accountId: string, notice: DecisionRow, undoneBy: { userId: string; firstName: string }, now: Date): Promise<string> {
  const rec = (notice.recommendation ?? {}) as { decision_id?: unknown; option?: unknown; to_user?: unknown; owner_id?: unknown; decided_at?: unknown; free_chats?: unknown }
  const orig = typeof rec.decision_id === 'string' ? await getDecision(accountId, rec.decision_id) : null
  if (!orig || typeof rec.option !== 'string') return 'The decision could not be found, so nothing was changed there.'
  const option = rec.option
  const by = undoneBy.firstName

  if (option === 'make_lead') {
    const a = answerOf(orig)
    if (typeof a.lead_id !== 'string' || a.lead_created !== true) return 'The lead was already there before, so it was left as it is.'
    // Closed as not a lead, only while nobody has worked it. Never deleted.
    const closed = await prisma.lead.updateMany({
      where: { id: a.lead_id, account_id: accountId, status: 'new', assigned_to: null, converted_at: null },
      data: { status: 'closed', lost_reason: 'Not a lead (the Lead AI decision was undone)', lost_at: now, ai_verdict: 'not_enquiry' },
    })
    if (closed.count === 0) return 'Someone has already worked on that lead, so it was left open.'
    await leadNote(accountId, { lead_id: a.lead_id, contact_id: orig.contact_id }, 'Closed: not a lead', `${by} undid the Lead AI decision to make this chat a lead.`)
    return 'The lead was closed as not a lead.'
  }

  if (option === 'call_owner') {
    if (!orig.lead_id || typeof rec.owner_id !== 'string') return 'Nothing to undo.'
    const skipped = await skipCallFollowUps(accountId, orig.lead_id, rec.owner_id, orig.decided_at ?? now)
    await leadNote(accountId, orig, 'Call request undone', `${by} undid the Lead AI request to call this customer now.`)
    return skipped > 0 ? 'The "call now" follow-up was taken off their list (they were already told to call).' : 'The "call now" follow-up was already done or gone, so nothing was taken off.'
  }

  if (option.startsWith('agent:') && orig.lead_id) {
    const to = typeof rec.to_user === 'string' ? rec.to_user : option.slice('agent:'.length)
    if (orig.kind === 'stuck_lead' && typeof rec.owner_id === 'string') {
      const { reassignLead } = await import('./reassign')
      const back = await reassignLead({ accountId, leadId: orig.lead_id, fromUserId: to, toUserId: rec.owner_id, decidedBy: undoneBy.userId, why: 'The Lead AI move was undone' })
      return back.assigned ? `The lead went back to ${back.name}.` : `The lead was not moved back: ${back.note}`
    }
    // A new lead the agent gave someone: back to the pool, only while that person still has it.
    const freed = await prisma.lead.updateMany({
      where: { id: orig.lead_id, account_id: accountId, assigned_to: to },
      data: { assigned_to: null, claimed_at: null },
    })
    if (orig.kind === 'big_lead') await skipCallFollowUps(accountId, orig.lead_id, to, orig.decided_at ?? now)
    if (freed.count === 0) return 'The lead has changed hands since, so it was left as it is.'
    // Taking the lead also gave that person the customer's chats nobody had (claimIfUnassigned): only those go back, and only while still theirs.
    const chats = Array.isArray(rec.free_chats) ? rec.free_chats.filter((x): x is string => typeof x === 'string').slice(0, 20) : []
    if (chats.length > 0) {
      await prisma.conversation.updateMany({ where: { account_id: accountId, id: { in: chats }, assigned_agent_id: to }, data: { assigned_agent_id: null } })
    }
    const { recordAssignment } = await import('@/lib/agents/assign')
    await recordAssignment({
      accountId, recordType: 'lead', recordId: orig.lead_id, previousUserId: to, newUserId: null,
      actorUserId: undoneBy.userId, source: 'lead_agent', method: 'decision', reason: `${by} undid the Lead AI choice`,
    }).catch(() => null)
    await leadNote(accountId, orig, 'Back in the pool', `${by} undid the Lead AI choice of who takes this lead.`)
    return 'The lead and its chat are back in the pool.'
  }
  return 'Nothing to undo.'
}

/** The pending "call now" follow-ups the agent's decision made: marked skipped (never deleted). */
async function skipCallFollowUps(accountId: string, leadId: string, userId: string, since: Date): Promise<number> {
  const r = await prisma.followUp.updateMany({
    where: { account_id: accountId, lead_id: leadId, assigned_to: userId, status: 'pending', title: CALL_FOLLOW_UP_TITLE, created_at: { gte: new Date(since.getTime() - 60_000) } },
    data: { status: 'skipped' },
  })
  return r.count
}
