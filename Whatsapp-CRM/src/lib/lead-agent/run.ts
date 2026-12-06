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
  /** The channel of the chat messages go out on (absent = WhatsApp). Recorded in the draft and send payloads. */
  channel?: string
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
  /** `tpl` is given for a template: exactly the template the draft showed. */
  send(kind: 'text' | 'template', text: string, tpl?: TemplateSend): Promise<void>
  /** The team's working hours are open now (no hours set = open). Staff pushes, drafts and sends wait for it. */
  outwardOpen(): Promise<boolean>
  /** The follow-up template with the first name filled in — what a customer outside 24 hours would get. */
  followUpTemplate(): Promise<TemplateChoice>
  /** Today's draft that Autopilot held only because the team was off, if any. */
  heldDraft(): Promise<{ id: string; payload: Record<string, unknown> } | null>
  /** draft -> approved, conditional. false = somebody else (staff Approve) already took it. */
  claimDraft(id: string): Promise<boolean>
}

export interface TemplateSend { name: string; params: string[]; language?: string | null }
export type TemplateChoice = { ok: true; name: string; language: string | null; params: string[]; text: string } | { ok: false; reason: string }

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
  const channel = d.channel ?? 'whatsapp'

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
  let base: Omit<SendFacts, 'mode'> | undefined
  const getBase = async () => (base ??= await d.sendFacts('text'))
  let outward: boolean | undefined
  const isOutwardOpen = async () => (outward ??= await d.outwardOpen())
  const hasDraftStep = steps.some((s) => s.kind === 'draft_message')
  // The model writes a text only when a text can actually be sent: inside the
  // 24-hour window and while the team is working. Otherwise the draft is the
  // approved template and no AI call is spent on one.
  const getAssessment = async () => {
    if (assessment === undefined) {
      const wantDraft = hasDraftStep && (await isOutwardOpen()) && (await getBase()).windowOpen
      assessment = await d.assess(wantDraft)
    }
    return assessment
  }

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
        const a = await getAssessment()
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
        // A push to staff waits for working hours; nothing is claimed, so it runs when they open.
        if (!(await isOutwardOpen())) return
        const id = await d.claim({ action: 'nudge', status: 'done', reason: step.why, payload: { topic: step.topic ?? null } })
        if (!id) return
        await d.nudge({ topic: step.topic ?? 'cold', text: step.why })
        await d.timeline('Agent nudged the owner', `Why: ${step.why}`)
        { log('nudge', 'done'); return }
      }
      case 'draft_message': {
        if (!(await isOutwardOpen())) return
        const id = await d.claim({ action: 'draft_message', status: 'draft', reason: step.why, payload: { channel } })
        if (!id) {
          // Already drafted today. Autopilot may still send a draft that was held only for the team's hours.
          if (!caps.sendsMessages) return
          const held = await d.heldDraft()
          if (held) await deliver(held.id, step.why, held.payload)
          return
        }
        const b = await getBase()
        let payload: Record<string, unknown>
        if (b.windowOpen) {
          const a = await getAssessment()
          if (a === 'budget') return skip(id, 'draft_message', 'The monthly AI budget is used up.')
          if (!a || !a.draft) return skip(id, 'draft_message', 'No safe message could be written for this lead.')
          payload = { text: a.draft, kind: 'text', language: a.language, channel }
        } else {
          // Outside 24 hours only an approved template can go out, so that is the draft.
          const tpl = await d.followUpTemplate()
          if (!tpl.ok) return skip(id, 'draft_message', tpl.reason)
          payload = { kind: 'template', template: tpl.name, template_language: tpl.language, params: tpl.params, text: tpl.text, channel }
        }
        await d.finish(id, 'draft', step.why, payload)
        log('draft_message', 'draft')
        if (!caps.sendsMessages) return
        await deliver(id, step.why, payload)
        return
      }
      default:
        return
    }
  }

  /** Autopilot: send a staged draft if every limit passes, claiming it first so a staff Approve cannot also send it. */
  async function deliver(draftId: string, why: string, payload: Record<string, unknown>): Promise<void> {
    const text = typeof payload.text === 'string' ? payload.text : ''
    const kind: 'text' | 'template' = payload.kind === 'template' ? 'template' : 'text'
    const tpl: TemplateSend | undefined = kind === 'template' && typeof payload.template === 'string'
      ? {
          name: payload.template,
          params: Array.isArray(payload.params) ? payload.params.filter((p): p is string => typeof p === 'string') : [],
          language: typeof payload.template_language === 'string' ? payload.template_language : null,
        }
      : undefined
    if (!text || (kind === 'template' && !tpl)) return
    const verdict = checkAutoSend({ ...(await getBase()), mode, kind })
    if (!verdict.allow) {
      await d.finish(draftId, 'draft', verdict.reason, { ...payload, held: verdict.code })
      return
    }
    // Take the draft before anything leaves: a person clicking Approve at the same moment finds it taken.
    if (!(await d.claimDraft(draftId))) return
    // Claim the send in the log too, so it can only leave once.
    const sent = await d.claim({ action: 'send_message', status: 'sent', reason: why, payload: { text, kind, channel } })
    if (!sent) {
      await d.finish(draftId, 'draft')
      return
    }
    try {
      if (tpl) await d.send(kind, text, tpl)
      else await d.send(kind, text)
    } catch (err) {
      await d.finish(sent, 'skipped', 'The message could not be sent.', { error: err instanceof Error ? err.message.slice(0, 200) : 'failed' })
      await d.finish(draftId, 'draft', 'The message could not be sent, so it is kept for your team.', payload)
      return
    }
    // The channel it really went out on (a draft held for hours may have been written on another chat).
    const sentPayload: Record<string, unknown> = { ...payload, channel }
    delete sentPayload.held
    await d.finish(draftId, 'sent', why, sentPayload)
    await d.timeline('Agent sent a follow-up', `Why: ${why}`)
    log('send_message', 'sent')
  }

  async function skip(id: string, action: string, why: string): Promise<void> {
    await d.finish(id, 'skipped', why)
    log(action, 'skipped')
  }
}
