/**
 * What staff do with the agent's proposals: approve / edit / reject a
 * message draft, or apply a suggestion. Every decision is claimed with a
 * conditional update first, so a double click (or two people) acts once.
 */
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { canViewAllLeads, type AccountRole } from '@/lib/auth/roles'
import { buildDeps, gatherFacts, LEAD_SELECT } from './deps'
import { getAgentSettings } from './store'
import { normalizeMode } from './modes'

export const MAX_APPROVED_TEXT = 1000

export class DecideError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

interface Who { userId: string; role: AccountRole }

async function loadForAction(accountId: string, actionId: string, who: Who) {
  const action = await prisma.leadAgentAction.findFirst({ where: { id: actionId, account_id: accountId } })
  if (!action || !action.lead_id) throw new DecideError('That item was not found.', 404)
  const lead = await prisma.lead.findFirst({ where: { id: action.lead_id, account_id: accountId }, select: LEAD_SELECT })
  if (!lead) throw new DecideError('That lead was not found.', 404)
  // An agent works only a lead that is theirs or still in the pool.
  if (!canViewAllLeads(who.role) && lead.assigned_to && lead.assigned_to !== who.userId) {
    throw new DecideError('This lead belongs to somebody else.', 403)
  }
  return { action, lead }
}

async function context(accountId: string, lead: Awaited<ReturnType<typeof loadForAction>>['lead']) {
  const now = new Date()
  const tz = await businessTimezone(accountId)
  const settings = await getAgentSettings(accountId)
  const { chat } = await gatherFacts(lead, accountId, now, tz)
  const deps = await buildDeps({ lead, settings, mode: normalizeMode(settings.mode), now, tz, chat })
  return { deps, settings, chat, now }
}

export async function approveDraft(accountId: string, actionId: string, who: Who, editedText?: string | null): Promise<{ sent: true }> {
  const { action, lead } = await loadForAction(accountId, actionId, who)
  if (action.action !== 'draft_message') throw new DecideError('That is not a message draft.', 400)
  const payload = (action.payload ?? {}) as { text?: unknown; kind?: unknown }
  let text = typeof editedText === 'string' ? editedText.trim() : typeof payload.text === 'string' ? payload.text.trim() : ''
  if (!text) throw new DecideError('The message is empty.', 400)
  if (text.length > MAX_APPROVED_TEXT) throw new DecideError(`The message is too long (limit ${MAX_APPROVED_TEXT} characters).`, 400)

  // Claim before sending: the second click finds nothing to claim.
  const claim = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: 'draft' },
    data: { status: 'approved', decided_by: who.userId, decided_at: new Date() },
  })
  if (claim.count === 0) throw new DecideError('Somebody already decided on this draft.', 409)

  const revert = (why: string) =>
    prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'draft', decided_by: null, decided_at: null, reason: why.slice(0, 600) } })

  let deps: Awaited<ReturnType<typeof context>>['deps']
  let kind: 'text' | 'template'
  try {
    const c = await context(accountId, lead)
    deps = c.deps
    const facts = await deps.sendFacts('text')
    kind = facts.windowOpen ? 'text' : 'template'
    // STOP means stop — inside the 24-hour window too.
    if (facts.optInStatus === 'opted_out') throw new DecideError('This person asked to stop messages, so nothing can be sent.', 409)
    if (kind === 'template' && !c.settings.template) throw new DecideError('The customer last wrote over 24 hours ago, so only an approved template can be sent. Choose a follow-up template in Settings → Leads.', 409)
    await deps.send(kind, text)
  } catch (err) {
    // Nothing went out: it is a draft again and can be approved later.
    await revert(err instanceof Error ? err.message : 'send failed').catch(() => {})
    if (err instanceof DecideError) throw err
    console.error('[lead-agent] approve failed:', err instanceof Error ? err.message : err)
    throw new DecideError('The message could not be sent. It is still a draft; try again in a minute.', 502)
  }

  // It went out. From here a hiccup must never make it a draft again, or a
  // second Approve would send the customer the same message twice.
  try {
    await prisma.leadAgentAction.updateMany({
      where: { id: action.id, account_id: accountId },
      data: { status: 'sent', payload: { ...(payload as object), text, kind, by_human: true, edited: text !== payload.text } },
    })
    await deps.timeline('Follow-up approved and sent', `Approved by a team member. Why: ${action.reason}`)
  } catch (err) {
    console.error('[lead-agent] sent, but the record could not be updated:', err instanceof Error ? err.message : err)
  }
  return { sent: true }
}

export async function rejectAction(accountId: string, actionId: string, who: Who): Promise<void> {
  const { action } = await loadForAction(accountId, actionId, who)
  const r = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: { in: ['draft', 'suggested'] } },
    data: { status: 'rejected', decided_by: who.userId, decided_at: new Date() },
  })
  if (r.count === 0) throw new DecideError('Somebody already decided on this.', 409)
}

/** Apply a suggestion (Suggest mode): rating, or the next-best-action step. */
export async function applySuggestion(accountId: string, actionId: string, who: Who): Promise<{ done: string }> {
  const { action, lead } = await loadForAction(accountId, actionId, who)
  if (action.status !== 'suggested') throw new DecideError('That suggestion was already handled.', 409)
  const payload = (action.payload ?? {}) as { score?: unknown; step?: unknown; topic?: unknown }

  const claim = await prisma.leadAgentAction.updateMany({
    where: { id: action.id, account_id: accountId, status: 'suggested' },
    data: { status: 'approved', decided_by: who.userId, decided_at: new Date() },
  })
  if (claim.count === 0) throw new DecideError('Somebody already handled this.', 409)

  try {
    const { deps } = await context(accountId, lead)
    let done: string
    if (action.action === 'qualify') {
      const score = payload.score
      if (score !== 'hot' && score !== 'warm' && score !== 'cold') throw new DecideError('That rating is not valid.', 400)
      await deps.setScore(score)
      await deps.timeline(`Rated ${score} (agent suggestion applied)`, `Why: ${action.reason}`)
      done = `Rated ${score}.`
    } else if (action.action === 'next_action' && payload.step === 'assign') {
      const who2 = await deps.assign()
      if (!who2) throw new DecideError('Nobody is available to take it right now.', 409)
      await deps.timeline('Assigned (agent suggestion applied)', `Why: ${who2.reason}`)
      done = `Assigned to ${who2.name}.`
    } else if (action.action === 'next_action' && payload.step === 'follow_up') {
      const made = await deps.createFollowUp({ title: 'Follow up (suggested by the agent)', note: `Why: ${action.reason}` })
      if (!made) throw new DecideError('Could not set a follow-up.', 409)
      await deps.timeline('Follow-up set (agent suggestion applied)', `Due ${made.dueText}. Why: ${action.reason}`)
      done = `Follow-up set for ${made.dueText}.`
    } else if (action.action === 'next_action' && payload.step === 'nudge') {
      await deps.nudge({ topic: typeof payload.topic === 'string' ? payload.topic : 'cold', text: action.reason })
      done = 'The owner was nudged.'
    } else {
      throw new DecideError('This one has to be done by hand.', 400)
    }
    await prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId }, data: { status: 'done' } })
    return { done }
  } catch (err) {
    await prisma.leadAgentAction.updateMany({ where: { id: action.id, account_id: accountId, status: 'approved' }, data: { status: 'suggested', decided_by: null, decided_at: null } }).catch(() => {})
    throw err
  }
}
