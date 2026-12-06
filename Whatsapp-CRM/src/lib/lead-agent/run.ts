/**
 * Working one lead, the same way in every mode — and the only place that
 * decides which mode may do what.
 *
 * All side effects arrive through `deps`, so the tests can prove, with
 * spies, that Suggest writes nothing but its own log, that Assist never
 * messages a customer, and that Autopilot sends only past checkAutoSend.
 *
 * Every action first claims its row in the log (unique per lead, action and
 * business day). A restart, a second server or a double sweep therefore
 * finds the claim taken and does nothing.
 */
import { capabilitiesOf, type AgentMode } from './modes'
import { checkAutoSend, type SendFacts } from './limits'
import { nextBestAction, planSteps, type LeadFacts, type PlanStep } from './plan'
import type { Assessment, Score } from './assess'

export type LogStatus = 'suggested' | 'done' | 'draft' | 'approved' | 'rejected' | 'sent' | 'skipped'

export interface RunDeps {
  /** Claims a log row; null when this lead+action+day already has one. */
  claim(a: { action: string; status: LogStatus; reason: string; payload?: Record<string, unknown> }): Promise<string | null>
  finish(id: string, status: LogStatus, reason?: string, payload?: Record<string, unknown>): Promise<void>
  /** One AI call (cached by the caller for the run). 'budget' = spend limit reached. */
  assess(wantDraft: boolean): Promise<Assessment | 'budget' | null>
  // internal writes — never called in suggest mode
  assign(): Promise<{ userId: string; name: string; reason: string } | null>
  setScore(score: Score): Promise<void>
  createFollowUp(a: { title: string; note: string }): Promise<{ dueText: string } | null>
  nudge(a: { topic: string; text: string }): Promise<void>
  timeline(title: string, why: string): Promise<void>
  // customer messages — draftsMessages for staging, send only in autopilot
  sendFacts(kind: 'text' | 'template'): Promise<Omit<SendFacts, 'mode'>>
  send(kind: 'text' | 'template', text: string): Promise<void>
}

export interface RunResult {
  /** Actions logged in this run, by action name and final status. */
  logged: Array<{ action: string; status: LogStatus }>
}

export async function runLead(mode: AgentMode, facts: LeadFacts, d: RunDeps): Promise<RunResult> {
  const out: RunResult = { logged: [] }
  const caps = capabilitiesOf(mode)
  if (!caps.recommends) return out

  const steps = planSteps(facts)
  if (steps.length === 0) return out

  const log = (action: string, status: LogStatus) => out.logged.push({ action, status })

  // ── Suggest: one card, plus the rating if it can be worked out. No writes. ──
  if (!caps.writesInternally) {
    const top = nextBestAction(steps)
    if (top) {
      const id = await d.claim({ action: 'next_action', status: 'suggested', reason: top.why, payload: { step: top.kind, topic: top.topic ?? null, others: steps.map((s) => s.kind) } })
      if (id) log('next_action', 'suggested')
    }
    if (steps.some((s) => s.kind === 'qualify')) {
      const a = await d.assess(false)
      if (a && a !== 'budget') {
        const id = await d.claim({ action: 'qualify', status: 'suggested', reason: a.reason, payload: { score: a.score } })
        if (id) log('qualify', 'suggested')
      }
    }
    return out
  }

  // ── Assist / Autopilot ──
  let assessment: Assessment | 'budget' | null | undefined
  const getAssessment = async (wantDraft: boolean) => {
    if (assessment === undefined) assessment = await d.assess(wantDraft)
    return assessment
  }
  const wantDraft = steps.some((s) => s.kind === 'draft_message')

  for (const step of steps) {
    await doStep(step)
  }
  return out

  async function doStep(step: PlanStep): Promise<void> {
    switch (step.kind) {
      case 'assign': {
        const id = await d.claim({ action: 'assign', status: 'done', reason: step.why })
        if (!id) return
        const who = await d.assign()
        if (!who) return skip(id, 'assign', 'Nobody is available to take it right now, so it stays in the pool.')
        await d.finish(id, 'done', who.reason, { user_id: who.userId })
        await d.timeline('Agent assigned this lead', `Why: ${who.reason}`)
        { log('assign', 'done'); return }
      }
      case 'qualify': {
        const id = await d.claim({ action: 'qualify', status: 'done', reason: step.why })
        if (!id) return
        const a = await getAssessment(wantDraft)
        if (a === 'budget') return skip(id, 'qualify', 'The monthly AI budget is used up.')
        if (!a) return skip(id, 'qualify', 'Could not read the conversation well enough.')
        if (a.score !== facts.score) await d.setScore(a.score)
        await d.finish(id, 'done', a.reason, { score: a.score, language: a.language })
        await d.timeline(`Agent rated this lead ${a.score}`, `Why: ${a.reason}`)
        { log('qualify', 'done'); return }
      }
      case 'follow_up': {
        const id = await d.claim({ action: 'follow_up', status: 'done', reason: step.why })
        if (!id) return
        const made = await d.createFollowUp({ title: 'Follow up (suggested by the agent)', note: `Why: ${step.why}` })
        if (!made) return skip(id, 'follow_up', 'Could not set a follow-up.')
        await d.finish(id, 'done', step.why, { due: made.dueText })
        await d.timeline('Agent set a follow-up', `Due ${made.dueText}. Why: ${step.why}`)
        { log('follow_up', 'done'); return }
      }
      case 'nudge': {
        const id = await d.claim({ action: 'nudge', status: 'done', reason: step.why, payload: { topic: step.topic ?? null } })
        if (!id) return
        await d.nudge({ topic: step.topic ?? 'cold', text: step.why })
        await d.timeline('Agent nudged the owner', `Why: ${step.why}`)
        { log('nudge', 'done'); return }
      }
      case 'draft_message': {
        const id = await d.claim({ action: 'draft_message', status: 'draft', reason: step.why })
        if (!id) return
        const a = await getAssessment(wantDraft)
        if (a === 'budget') return skip(id, 'draft_message', 'The monthly AI budget is used up.')
        if (!a || !a.draft) return skip(id, 'draft_message', 'No safe message could be written for this lead.')
        const base = await d.sendFacts('text')
        const kind: 'text' | 'template' = base.windowOpen ? 'text' : 'template'
        await d.finish(id, 'draft', step.why, { text: a.draft, kind, language: a.language })
        log('draft_message', 'draft')
        if (!caps.sendsMessages) return
        const sf = kind === 'text' ? base : await d.sendFacts('template')
        const verdict = checkAutoSend({ ...sf, mode, kind })
        if (!verdict.allow) {
          await d.finish(id, 'draft', verdict.reason, { text: a.draft, kind, language: a.language, held: verdict.code })
          return
        }
        // Claim the send in the log before it leaves, so it can only leave once.
        const sent = await d.claim({ action: 'send_message', status: 'sent', reason: step.why, payload: { text: a.draft, kind } })
        if (!sent) return
        try {
          await d.send(kind, a.draft)
        } catch (err) {
          await d.finish(sent, 'skipped', 'The message could not be sent.', { error: err instanceof Error ? err.message.slice(0, 200) : 'failed' })
          return
        }
        await d.finish(id, 'sent', step.why, { text: a.draft, kind })
        await d.timeline('Agent sent a follow-up', `Why: ${step.why}`)
        { log('send_message', 'sent'); return }
      }
      default:
        return
    }
  }

  async function skip(id: string, action: string, why: string): Promise<void> {
    await d.finish(id, 'skipped', why)
    log(action, 'skipped')
  }
}
