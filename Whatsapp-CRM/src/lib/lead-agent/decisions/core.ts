/**
 * The decision core: what happens when somebody answers a question the Lead
 * AI agent asked (DecisionCore in contract.ts). The Telegram, WhatsApp and
 * in-app adapters only identify the person and call these functions.
 *
 * Rules that hold for every answer:
 *  - the person must be an owner/admin of THIS workspace (a supervisor only
 *    once the ask was escalated to supervisors);
 *  - the answer is claimed with a conditional update on status, so exactly
 *    one answer wins; the loser is told who won;
 *  - the customer is never messaged except by the explicit send_reply step,
 *    after a typed answer was shown back with Send / Edit, and only if the
 *    chat's own rules (opt-out, do-not-disturb, window, customer-started,
 *    channel, email) allow it. The Knowledge Base entry is made only after
 *    that message went out.
 * No next/server imports.
 */
import { prisma } from '@/lib/db'
import { audit, auditCtx } from '@/lib/audit'
import { accuracyRulesFor, checkAccuracyRules } from '@/lib/ai/accuracy-rules'
import { cleanQa, MAX_QUESTION } from '@/lib/ai/knowledge-insights/qa'
import { queueOwnerAnswerSuggestion } from '@/lib/ai/knowledge-insights/owner-suggestion'
import { loadOwnContacts } from '@/lib/ai/knowledge-insights/own-contacts'
import { personalProblem, maskPersonalData, nameWords } from '@/lib/ai/knowledge-insights/mask'
import type { AnswerResult, DecisionActor, DecisionCore, OptionKey } from './contract'
import { buildAsk, roleMayAnswer, roleOf, withSnooze } from './ask'
import { markDecided } from './delivery'
import { callFollowUp, createOwnerFollowUp, leadNote } from './followup'
import { handOverLead } from './handover'
import { reassignLead } from './reassign'
import { loadLeadContext } from './lead-context'
import { createLeadFromChat } from './make-lead'
import { recommendAssignees } from './recommend'
import { mergeContacts, MergeError } from '@/lib/contacts/merge'
import { readDecisionSettings } from './settings'
import { isAutoGroup, offerIfLearned, settleOffer, stopRule, STREAK, undoAutoDecision } from './learn'
import { textSendBlock } from './send-rules'
import { ownerReplyProblem } from './text'
import {
  appendReplyRef, answerOf, claimAnswered, findOpenByMessage, firstNames, getDecision, isOpen, questionOf, revertClaim,
  snoozeDecision, updateQuestion, type DecisionRow, type StoredAnswer, type StoredQuestion,
} from './store'

const fail = (code: Extract<AnswerResult, { ok: false }>['code'], message: string): AnswerResult => ({ ok: false, code, message })
const ok = (message: string, next?: Extract<AnswerResult, { ok: true }>['next']): AnswerResult => ({ ok: true, message, ...(next ? { next } : {}) })

/** The first word of the subject of a question ("Customer" or "Lead" field), for one-line summaries. */
function subjectOf(q: StoredQuestion): string {
  const f = q.fields.find((x) => /^(customer|lead)$/i.test(x.label))
  const v = f?.value ?? ''
  // A customer with no usable name is shown as "A customer": that is not a first name.
  if (/^a customer\b/i.test(v)) return 'the customer'
  return v.split(' ')[0] || 'the chat'
}

/** Whether the agent may decide alone, and undoing that, are for owners and admins only, whatever the level. */
const OWNER_ONLY_KINDS = ['auto_rule', 'auto_done']

async function mayUserAnswer(row: DecisionRow, userId: string): Promise<boolean> {
  return roleMayAnswer(await roleOf(row.account_id, userId), OWNER_ONLY_KINDS.includes(row.kind) ? 'owner' : row.level)
}

/** The message for somebody who pressed after the question was closed. */
async function closedResult(row: DecisionRow): Promise<AnswerResult | null> {
  if (isOpen(row)) return null
  if (row.status === 'answered') {
    if (row.decided_via === 'auto') return fail('already_decided', 'Already decided by Lead AI.')
    const names = row.decided_by ? await firstNames(row.account_id, [row.decided_by]) : new Map<string, string>()
    const who = (row.decided_by && names.get(row.decided_by)) || 'someone else'
    return fail('already_decided', `Already decided by ${who}.`)
  }
  if (row.status === 'defaulted') return fail('already_decided', 'Already handled: no answer came in time, so the safe default was applied.')
  return fail('expired', row.status === 'expired' ? 'This question has expired.' : 'This question is no longer needed.')
}

/** Lost the claim: say who won. */
async function lostResult(accountId: string, id: string): Promise<AnswerResult> {
  const fresh = await getDecision(accountId, id)
  return (fresh && (await closedResult(fresh))) ?? fail('already_decided', 'Already decided by someone else.')
}

/** A conditional write on the reply version lost: if the question is still open, a newer reply took its place. */
async function lostNewer(accountId: string, id: string): Promise<AnswerResult> {
  const fresh = await getDecision(accountId, id)
  return (fresh && (await closedResult(fresh))) ?? fail('conflict', 'A newer reply was saved at the same moment, so yours was not. Reply again to replace it.')
}

async function auditAnswer(row: DecisionRow, actor: DecisionActor, what: string, extra: Record<string, unknown> = {}): Promise<void> {
  // The in-app route audits with the request's address; Telegram and WhatsApp answers are audited here.
  if (actor.via === 'app') return
  try {
    const role = (await roleOf(row.account_id, actor.userId)) ?? 'admin'
    await audit(auditCtx(null, { accountId: row.account_id, userId: actor.userId, role }, 'admin_chat'), {
      action: 'record.updated',
      target: { type: 'lead_agent_decision', id: row.id },
      meta: { op: actor.via === 'auto' ? `lead_agent_decision_auto_${what}` : `lead_agent_decision_${what}`, kind: row.kind, via: actor.via, ...extra },
    })
  } catch (err) {
    console.error('[lead-decisions] audit failed:', err instanceof Error ? err.message : err)
  }
}

/** A merge is recorded like one made on the contact screen, whichever channel the answer came from. */
async function auditMerge(row: DecisionRow, actor: DecisionActor, keepId: string, mergeId: string): Promise<void> {
  try {
    const role = (await roleOf(row.account_id, actor.userId)) ?? 'admin'
    await audit(auditCtx(null, { accountId: row.account_id, userId: actor.userId, role }, actor.via === 'app' ? undefined : 'admin_chat'), {
      action: 'record.merged',
      target: { type: 'contact', id: keepId, label: null },
      meta: { merged_id: mergeId, via: actor.via, decision_id: row.id },
    })
  } catch (err) {
    console.error('[lead-decisions] merge audit failed:', err instanceof Error ? err.message : err)
  }
}

async function finish(row: DecisionRow, actor: DecisionActor, summary: string, what: string, message: string, extra?: Record<string, unknown>): Promise<AnswerResult> {
  await markDecided(row.account_id, row.id, `${summary} — decided by ${actor.firstName}`)
  await auditAnswer(row, actor, what, extra)
  // A person's answer may complete a run of answers that took the agent's suggestion (learn.ts). Never throws.
  if (actor.via !== 'auto' && what === 'answered' && !row.dedupe_key.startsWith('sample:')) await offerIfLearned(row.account_id, row.kind, new Date())
  return ok(message)
}

export async function answer(args: { accountId: string; decisionId: string; option: OptionKey; actor: DecisionActor; pendingVersion?: number }): Promise<AnswerResult> {
  try {
    return await answerInner(args)
  } catch (err) {
    console.error('[lead-decisions] answer failed:', err instanceof Error ? err.message : err)
    return fail('error', 'Something went wrong, so nothing was changed. Try again in a minute.')
  }
}

async function answerInner({ accountId, decisionId, option, actor, pendingVersion }: { accountId: string; decisionId: string; option: OptionKey; actor: DecisionActor; pendingVersion?: number }): Promise<AnswerResult> {
  const row = await getDecision(accountId, decisionId)
  if (!row) return fail('not_found', 'That question was not found.')
  if (!(await mayUserAnswer(row, actor.userId))) return fail('not_allowed', 'This question is not for you.')
  const closed = await closedResult(row)
  if (closed) return closed
  const q = questionOf(row)
  if (!q.options.some((o) => o.key === option)) return fail('bad_option', 'That choice is not on offer for this question any more.')
  const now = new Date()
  const by = { userId: actor.userId, via: actor.via }
  const subject = subjectOf(q)

  // The sample question from Settings: every button only answers that nothing changed.
  if (row.dedupe_key.startsWith('sample:')) {
    if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
    return finish(row, actor, 'Test — nothing changed', 'answered', 'Test — nothing changed', { option, sample: true })
  }
  // A Send / Edit button made for an older typed reply must not act on the newer one.
  // When a typed reply is waiting (it has a version), the button must name that version: a missing or old one is refused.
  if (option === 'send_reply' || option === 'send_reply_save' || option === 'edit_reply') {
    const stored = answerOf(row).pending_v
    const waiting = typeof stored === 'number' && stored > 0
    if (typeof pendingVersion === 'number' ? pendingVersion !== (stored ?? 0) : waiting) {
      return fail('bad_option', "There's a newer reply — use that one.")
    }
  }

  switch (option) {
    case 'snooze_30':
    case 'snooze_60': {
      const minutes = option === 'snooze_30' ? 30 : 60
      if (!(await snoozeDecision(accountId, row, minutes, now))) return lostResult(accountId, row.id)
      await markDecided(accountId, row.id, `Snoozed ${minutes === 30 ? '30 min' : '1 hour'} — by ${actor.firstName}`)
      await auditAnswer(row, actor, 'snoozed', { minutes })
      return ok(`Okay, I will ask again in ${minutes === 30 ? '30 minutes' : 'an hour'}.`)
    }

    case 'make_lead': {
      if (!row.contact_id) return fail('error', 'This chat has no contact, so it cannot become a lead.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      try {
        const made = await createLeadFromChat(actor.via === 'auto'
          ? { accountId, contactId: row.contact_id, conversationId: row.conversation_id, userId: actor.userId, why: `The Lead AI agent decided itself: a person took its suggestion the last ${STREAK} times and allowed it to decide these.`, activityTitle: 'Created by Lead AI (it decides these itself, as it was allowed to)' }
          : { accountId, contactId: row.contact_id, conversationId: row.conversation_id, userId: actor.userId, why: `${actor.firstName} said yes when the Lead AI agent asked.`, approvedBy: actor.firstName })
        // Remember which lead this answer made (or found), so the question and the lead point at each other.
        await prisma.leadAgentDecision.updateMany({ where: { id: row.id, account_id: accountId }, data: { lead_id: made.id, answer: { option, lead_id: made.id, lead_created: made.created } } })
      } catch (err) {
        console.error('[lead-decisions] could not make the lead:', err instanceof Error ? err.message : err)
        await revertClaim(accountId, row.id, null)
        return fail('error', 'The lead could not be made. Nothing was changed; try again.')
      }
      return finish(row, actor, `${subject} is now a lead`, 'answered', `Done: ${subject} is now a lead.`, { option })
    }
    case 'not_lead': {
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      return finish(row, actor, 'Not a lead', 'answered', 'Okay, not a lead.', { option })
    }
    case 'write_reply': {
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      return finish(row, actor, 'You will reply yourself', 'answered', 'Okay. Open the chat and reply to the customer yourself.', { option })
    }

    case 'pool': {
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      await leadNote(accountId, row, 'Left in the pool', `${actor.firstName} chose to leave this lead in the pool when the Lead AI agent asked.`)
      return finish(row, actor, `${subject} stays in the pool`, 'answered', 'Okay, left in the pool.', { option })
    }

    case 'reply_now': {
      // Nothing is claimed: the answer is the next thing they type or say.
      return ok('Reply to the question message with your answer. You can type it or send a voice note. I will show it back to you before anything goes to the customer.')
    }

    case 'assign_someone': {
      const lead = row.lead_id ? await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { source: true } }) : null
      const rec = await recommendAssignees(accountId, lead?.source ?? null, now, 6)
      if (rec.ranked.length === 0) return fail('blocked', 'Nobody on the team can take this right now.')
      const base = q.base_options ?? q.options
      const options = withSnooze([
        ...rec.options.filter((o) => o.key !== 'pool'),
        { key: 'reply_now', label: 'Reply now' },
        { key: 'not_now', label: 'Not now' },
      ])
      const next: StoredQuestion = { ...q, options, base_options: base }
      if (!(await updateQuestion(accountId, row.id, next))) return lostResult(accountId, row.id)
      await auditAnswer(row, actor, 'assign_list')
      const fresh = await getDecision(accountId, row.id)
      return ok('Who should take this lead?', fresh ? buildAsk(fresh) : undefined)
    }

    case 'not_now': {
      // "Leave with <owner>" only while it is still that person's lead: never a follow-up for someone who took it meanwhile.
      if (row.kind === 'stuck_lead' && row.lead_id) {
        const was = (row.recommendation as { owner_id?: unknown } | null)?.owner_id
        const now_ = await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { assigned_to: true } })
        if (typeof was !== 'string' || now_?.assigned_to !== was) return fail('conflict', 'The lead changed hands since this was asked, so nothing was changed.')
      }
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      const made = await createOwnerFollowUp(accountId, row, now).catch(() => false)
      return finish(row, actor, made ? 'Follow-up set for the lead owner' : 'Left for later', 'answered', made ? 'Okay. A follow-up was set for the lead owner. Nothing was sent to the customer.' : 'Okay. Nothing was sent to the customer.', { option })
    }

    case 'merge_contacts': {
      const rec = (row.recommendation ?? {}) as { keep_id?: unknown; merge_id?: unknown }
      if (row.kind !== 'merge_contact' || typeof rec.keep_id !== 'string' || typeof rec.merge_id !== 'string') return fail('bad_option', 'That choice is not on offer for this question.')
      // Both must still be live: one archived or merged since the question was asked is not merged now.
      const live = await prisma.contact.count({ where: { account_id: accountId, id: { in: [rec.keep_id, rec.merge_id] }, merged_into_contact_id: null, archived_at: null } })
      if (live < 2) return fail('conflict', 'One of the two contacts was merged or removed since this was asked, so nothing was changed.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      try {
        // Same rules as Merge contacts on the contact screen: the other contact is marked merged, never deleted.
        await mergeContacts({ accountId, userId: actor.userId, consentBy: actor.userId, survivorId: rec.keep_id, mergedId: rec.merge_id })
      } catch (err) {
        await revertClaim(accountId, row.id, null)
        if (err instanceof MergeError) return fail('conflict', err.status === 404 ? 'Not merged: one of the two contacts no longer exists.' : `Not merged: ${err.message}`)
        console.error('[lead-decisions] merge failed:', err instanceof Error ? err.message : err)
        return fail('error', 'The contacts could not be merged. Nothing was changed; try again.')
      }
      await auditMerge(row, actor, rec.keep_id, rec.merge_id)
      return finish(row, actor, `${subject}: merged into one contact`, 'answered', 'Done: the two contacts are now one. Nothing was deleted.', { option, keep_id: rec.keep_id, merge_id: rec.merge_id })
    }
    case 'not_same': {
      if (row.kind !== 'merge_contact') return fail('bad_option', 'That choice is not on offer for this question.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      return finish(row, actor, 'Not the same person', 'answered', 'Okay, they stay two contacts. I will not ask about these two again.', { option })
    }

    case 'call_owner': {
      if (row.kind !== 'big_lead' || !row.lead_id) return fail('bad_option', 'That choice is not on offer for this question.')
      const was = (row.recommendation as { owner_id?: unknown } | null)?.owner_id
      const lead = await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { assigned_to: true } })
      // Only while it is still that person's lead.
      if (typeof was !== 'string' || lead?.assigned_to !== was) return fail('conflict', 'The lead changed hands since this was asked, so nothing was changed.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      try {
        await callFollowUp(accountId, row, was, now, `${actor.firstName} asked you to call this customer now: one of your biggest leads, writing now.`)
      } catch (err) {
        console.error('[lead-decisions] call follow-up failed:', err instanceof Error ? err.message : err)
        await revertClaim(accountId, row.id, null)
        return fail('error', 'The follow-up could not be made. Nothing was changed; try again.')
      }
      const { notifyMember } = await import('@/lib/notifications/notify-member')
      await notifyMember({
        accountId, userId: was, kind: 'reminder', urgent: true,
        title: `Call ${subject} now`, body: `${actor.firstName} asked you to call ${subject} now. They are one of your biggest leads and are writing now.`,
        link: `/leads/${row.lead_id}`, leadId: row.lead_id, dedupeKey: `bigcall:${row.id}`,
      })
      return finish(row, actor, `Asked the owner to call ${subject}`, 'answered', 'Okay. The lead owner was told to call now, with a follow-up on their list. Nothing was sent to the customer.', { option })
    }
    case 'call_me': {
      if (row.kind !== 'big_lead' || !row.lead_id) return fail('bad_option', 'That choice is not on offer for this question.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      try {
        if (!(await callFollowUp(accountId, row, actor.userId, now, 'You said you would call this customer when the Lead AI agent asked.'))) {
          // The lead is gone: nothing to call about (the sweep closes the question).
          await revertClaim(accountId, row.id, null)
          return fail('conflict', 'That lead no longer exists, so nothing was changed.')
        }
      } catch (err) {
        console.error('[lead-decisions] call follow-up failed:', err instanceof Error ? err.message : err)
        await revertClaim(accountId, row.id, null)
        return fail('error', 'The follow-up could not be made. Nothing was changed; try again.')
      }
      return finish(row, actor, `${actor.firstName} will call ${subject}`, 'answered', 'Okay. A "call now" follow-up is on your list. Nothing was sent to the customer.', { option })
    }

    case 'auto_yes':
    case 'auto_no': {
      const grp = (row.recommendation as { grp?: unknown } | null)?.grp
      if (row.kind !== 'auto_rule' || !isAutoGroup(grp)) return fail('bad_option', 'That choice is not on offer for this question.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      const yes = option === 'auto_yes'
      const changed = await settleOffer(accountId, grp, yes, actor.userId, now)
      if (!changed) return finish(row, actor, 'Nothing changed', 'settled', 'This was already settled in Settings, so nothing changed.', { option })
      return yes
        ? finish(row, actor, 'Lead AI decides these itself', 'settled', 'Okay. From now on I take my own suggestion for these and tell you each time, with Undo. One Undo, or Stop in Settings, turns it off.', { option, grp })
        : finish(row, actor, 'Keeps asking', 'settled', 'Okay, I will keep asking you.', { option, grp })
    }
    case 'auto_ok': {
      if (row.kind !== 'auto_done') return fail('bad_option', 'That choice is not on offer for this question.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      return finish(row, actor, 'OK', 'settled', 'Okay, it stays as it is.', { option })
    }
    case 'auto_undo': {
      const grp = (row.recommendation as { grp?: unknown } | null)?.grp
      if (row.kind !== 'auto_done' || !isAutoGroup(grp)) return fail('bad_option', 'That choice is not on offer for this question.')
      if (!(await claimAnswered(accountId, row.id, by, { option }, now))) return lostResult(accountId, row.id)
      // It stops first: whatever the undo finds, the agent asks again from now on.
      await stopRule(accountId, grp, actor.userId, `Undone by ${actor.firstName}`, now)
      let what: string
      try {
        what = await undoAutoDecision(accountId, row, { userId: actor.userId, firstName: actor.firstName }, now)
      } catch (err) {
        console.error('[lead-decisions] undo failed:', err instanceof Error ? err.message : err)
        what = 'The change could not be undone, so please check the lead yourself.'
      }
      return finish(row, actor, 'Undone — asking again from now on', 'settled', `${what} I will ask you again about these from now on.`, { option, grp })
    }

    case 'edit_reply': {
      // Back to the questions it had before the typed answer; the draft is dropped.
      const back: StoredQuestion = { ...q, options: q.base_options ?? q.options }
      delete back.base_options
      // The draft goes, the version counter stays: the next reply must not reuse a number an old button carries.
      // Only while the draft is still the one this button was made for.
      const kept = answerOf(row).pending_v
      if (!(await updateQuestion(accountId, row.id, back, typeof kept === 'number' ? { pending_v: kept } : null, { ifVersion: typeof kept === 'number' ? kept : null, ifAnswer: row.answer as StoredAnswer | null }))) return lostNewer(accountId, row.id)
      await auditAnswer(row, actor, 'edit_reply')
      return ok('Okay. Reply to the question message with the corrected answer.')
    }

    case 'send_reply':
      return sendReply(row, q, actor, now, false)

    case 'send_reply_save':
      return sendReply(row, q, actor, now, true)

    default: {
      if (option.startsWith('agent:')) return pickAgent(row, q, option.slice('agent:'.length), actor, now)
      return fail('bad_option', 'That choice is not on offer for this question.')
    }
  }
}

async function pickAgent(row: DecisionRow, q: StoredQuestion, userId: string, actor: DecisionActor, now: Date): Promise<AnswerResult> {
  const accountId = row.account_id
  if (!row.lead_id) return fail('error', 'This question has no lead to assign.')
  const settings = await readDecisionSettings(accountId)
  if (!(await claimAnswered(accountId, row.id, { userId: actor.userId, via: actor.via }, { option: `agent:${userId}`, user_id: userId }, now))) return lostResult(accountId, row.id)
  let result
  try {
    // A question about an answer, or about a lead stuck with its owner, is about a lead somebody already owns: that one is moved.
    // A lead stuck with its owner moves only from the owner it was asked about (never handed over, never from someone
    // who took it meanwhile): a conditional move on that person, so anything else changes nothing.
    const askedOwner = row.kind === 'stuck_lead' ? (row.recommendation as { owner_id?: unknown } | null)?.owner_id : undefined
    const current = row.kind === 'unknown_answer'
      ? await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { assigned_to: true } })
      : null
    result = row.kind === 'stuck_lead'
      ? (typeof askedOwner === 'string'
        ? await reassignLead({ accountId, leadId: row.lead_id, fromUserId: askedOwner, toUserId: userId, decidedBy: actor.userId, why: 'Moved after the customer was left waiting, when the owner was asked' })
        : { assigned: false, name: '', customerMessaged: false, note: 'This question no longer knows whose lead it was, so nothing was changed.' })
      : current?.assigned_to
      ? await reassignLead({ accountId, leadId: row.lead_id, fromUserId: current.assigned_to, toUserId: userId, decidedBy: actor.userId })
      : await handOverLead({ accountId, leadId: row.lead_id, toUserId: userId, decidedBy: actor.userId, tellCustomer: row.kind === 'big_lead' || actor.via === 'auto' ? false : settings.handoverCustomerMessage, conversationId: row.conversation_id, now })
  } catch (err) {
    console.error('[lead-decisions] hand-over failed:', err instanceof Error ? err.message : err)
    await revertClaim(accountId, row.id, null)
    return fail('error', 'The lead could not be assigned. Nothing was changed; try again.')
  }
  // That person cannot take it (a lead somebody else already took is different: there is nothing left to decide).
  if (!result.assigned && !/^The lead already has an owner/.test(result.note)) {
    await revertClaim(accountId, row.id, null)
    return fail('blocked', `${result.note} The question is still open: choose someone else.`)
  }
  // A big lead nobody owned: whoever takes it is the one to call now.
  if (row.kind === 'big_lead' && result.assigned) {
    await callFollowUp(accountId, row, userId, now, 'You were given this big lead while they were writing: call them now.').catch((err) => {
      console.error('[lead-decisions] call follow-up failed:', err instanceof Error ? err.message : err)
    })
  }
  // Remember whether this answer moved the lead (it may already have had an owner), so nobody is told it did when it did not.
  if (!result.assigned) {
    await prisma.leadAgentDecision.updateMany({ where: { id: row.id, account_id: accountId }, data: { answer: { option: `agent:${userId}`, user_id: userId, assigned: false } } }).catch(() => {})
  }
  const summary = result.assigned ? `${subjectOf(q)} goes to ${result.name}` : `${subjectOf(q)} was not changed`
  return finish(row, actor, summary, 'answered', result.note, { option: 'agent', assigned: result.assigned })
}

async function sendReply(row: DecisionRow, q: StoredQuestion, actor: DecisionActor, now: Date, saveToKnowledge: boolean): Promise<AnswerResult> {
  const accountId = row.account_id
  const pending = answerOf(row).pending_reply
  if (row.kind !== 'unknown_answer' || typeof pending !== 'string' || !pending.trim()) return fail('bad_option', 'There is no answer waiting to be sent. Reply to the question message first.')
  if (!row.lead_id) return fail('error', 'This question has no lead to reply on.')
  const text = pending.trim()
  const problem = ownerReplyProblem(text)
  if (problem) return fail('bad_option', problem)
  // Only the person who wrote the reply may send it: Send must not send words its presser never saw.
  const writer = answerOf(row).pending_by
  if (writer !== actor.userId) {
    const who = typeof writer === 'string' ? (await firstNames(accountId, [writer])).get(writer) : undefined
    return fail('not_allowed', `This reply was written by ${who ?? 'someone else'} — they need to send it.`)
  }

  const ctx = await loadLeadContext(accountId, row.lead_id, { actorUserId: actor.userId, conversationId: row.conversation_id, now })
  if (!ctx || !ctx.chat.conversationId) return fail('blocked', 'The chat this was about is no longer there, so the answer cannot be sent.')
  // The chat the question came from, never "whatever is newest now".
  if (row.conversation_id && ctx.chat.conversationId !== row.conversation_id) return fail('blocked', 'The chat this was about is no longer there, so the answer cannot be sent.')
  const facts = await ctx.deps.sendFacts('text')
  const block = textSendBlock(facts)
  // Blocked: the question stays open, so the owner can still choose something else (assign, not now).
  if (block) return fail('blocked', `${block.reason} The question is still open: choose another way to handle it.`)

  const prior = answerOf(row)
  const wasPending: StoredAnswer = { pending_reply: text, pending_by: actor.userId, ...(typeof prior.pending_v === 'number' ? { pending_v: prior.pending_v } : {}) }
  // The claim also requires the stored reply to still be exactly this text.
  if (!(await claimAnswered(accountId, row.id, { userId: actor.userId, via: actor.via }, { option: saveToKnowledge ? 'send_reply_save' : 'send_reply', reply: text }, now, pending))) return lostResult(accountId, row.id)
  try {
    await ctx.deps.send('text', text)
  } catch (err) {
    console.error('[lead-decisions] could not send the owner answer:', err instanceof Error ? err.message : err)
    await revertClaim(accountId, row.id, wasPending)
    return fail('error', 'The message could not be sent, so nothing went out. It is still waiting: try Send again in a minute.')
  }
  // It went out. From here nothing may make it pending again, or the customer could get it twice.
  await ctx.deps.timeline('Owner answered the customer', `${actor.firstName} replied to a question the AI could not answer.`).catch(() => {})
  if (!saveToKnowledge) return finish(row, actor, 'Answer sent to the customer', 'answered', 'Sent to the customer. Nothing was saved to the Knowledge Base.', { option: 'send_reply', saved: false })
  // The owner asked for it: the answer waits in the knowledge review list (AI quality), where staff approve it. It is never usable knowledge until then.
  let saved: 'queued' | 'already_there' | 'failed' | 'personal' = 'failed'
  try {
    // Personal details never go to the review list: the customer's name and numbers are masked in the question, and an answer that carries any is not queued.
    const names = nameWords(q.fields.find((x) => /^(customer|lead)$/i.test(x.label))?.value)
    const asked = maskPersonalData(q.customer_question ?? '', names).slice(0, MAX_QUESTION)
    if (personalProblem(text, names, await loadOwnContacts(accountId))) {
      saved = 'personal'
    } else if (asked) {
      const qa = cleanQa(asked, text)
      saved = await queueOwnerAnswerSuggestion({ accountId, conversationId: row.conversation_id, question: qa.question, answer: qa.answer, userId: actor.userId })
    }
  } catch (err) {
    console.error('[lead-decisions] sent, but the answer could not be added to the knowledge review list:', err instanceof Error ? err.message : err)
  }
  const note = saved === 'queued' ? 'Sent to the customer. It was added to the knowledge review list: it is used only after someone approves it.'
    : saved === 'personal' ? 'Sent to the customer. The answer holds personal details (a name, phone number or e-mail), so it was not added to the knowledge review list.'
    : saved === 'already_there' ? 'Sent to the customer. This chat already has a suggestion in the knowledge review list, so yours was not added.'
    : 'Sent to the customer. It could not be added to the knowledge review list.'
  return finish(row, actor, 'Answer sent to the customer', 'answered', note, { option: 'send_reply_save', saved })
}

export async function answerWithText(args: { accountId: string; decisionId: string; text: string; actor: DecisionActor }): Promise<AnswerResult> {
  try {
    const { accountId, decisionId, actor } = args
    const row = await getDecision(accountId, decisionId)
    if (!row) return fail('not_found', 'That question was not found.')
    if (!(await mayUserAnswer(row, actor.userId))) return fail('not_allowed', 'This question is not for you.')
    const closed = await closedResult(row)
    if (closed) return closed
    if (row.kind !== 'unknown_answer') return fail('bad_option', 'This question is answered with the buttons.')
    const text = typeof args.text === 'string' ? args.text.replace(/\s+/g, ' ').trim() : ''
    const problem = ownerReplyProblem(text)
    if (problem) return fail('bad_option', problem)
    // The business's blocked phrases still apply. Prices do not: the owner may state them.
    const rules = await accuracyRulesFor(accountId)
    const breaches = checkAccuracyRules(text, { ...rules, price_policy: 'knowledge' })
    if (breaches.length > 0) return fail('bad_option', `That wording is blocked in your accuracy rules: "${breaches[0].value}". Change it and send again.`)

    const q = questionOf(row)
    const next: StoredQuestion = {
      ...q,
      options: [{ key: 'send_reply', label: 'Send' }, { key: 'send_reply_save', label: 'Send + save to knowledge' }, { key: 'edit_reply', label: 'Edit' }],
      base_options: q.base_options ?? q.options,
    }
    // Each typed reply counts up and never starts over (a button carries version x 1000 in its code, so a few
    // hundred thousand is still a small number): the Send / Edit buttons of an older one then refuse to act.
    // The write only lands if no other reply was stored since this one was read.
    const stored = answerOf(row).pending_v
    // Capped at 999 because the dashboard accepts versions up to 999 (api.pending-version.test.ts); 999 replies to one question is not realistic.
    const version = typeof stored === 'number' && stored < 999 ? stored + 1 : 1
    if (!(await updateQuestion(accountId, row.id, next, { pending_reply: text, pending_by: actor.userId, pending_v: version }, { ifVersion: typeof stored === 'number' ? stored : null, ifAnswer: row.answer as StoredAnswer | null }))) return lostNewer(accountId, row.id)
    await auditAnswer(row, actor, 'typed_answer')
    const fresh = await getDecision(accountId, row.id)
    return ok('Send this to the customer? Choose Send, or Send + save to knowledge to also add it to the knowledge review list.', fresh ? buildAsk(fresh) : undefined)
  } catch (err) {
    console.error('[lead-decisions] typed answer failed:', err instanceof Error ? err.message : err)
    return fail('error', 'Something went wrong, so nothing was changed. Try again in a minute.')
  }
}

export async function mayAnswer(args: { accountId: string; decisionId: string; userId: string }): Promise<boolean> {
  const row = await getDecision(args.accountId, args.decisionId)
  return row ? mayUserAnswer(row, args.userId) : false
}

export async function rememberMessage(args: { accountId: string; decisionId: string; channel: 'telegram' | 'whatsapp'; recipientKey: string; messageId: string }): Promise<void> {
  try {
    await appendReplyRef(args.accountId, args.decisionId, args.channel, args.recipientKey, args.messageId)
  } catch (err) {
    console.error('[lead-decisions] could not remember the message:', err instanceof Error ? err.message : err)
  }
}

export async function findByMessage(args: { accountId: string; channel: 'telegram' | 'whatsapp'; recipientKey: string; messageId: string }): Promise<string | null> {
  try {
    return await findOpenByMessage(args.accountId, args.channel, args.recipientKey, args.messageId)
  } catch (err) {
    console.error('[lead-decisions] could not match the reply:', err instanceof Error ? err.message : err)
    return null
  }
}

/** What the channel adapters import. */
export const core: DecisionCore = { answer, answerWithText, mayAnswer, rememberMessage, findByMessage }
