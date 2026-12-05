import type {
  Automation,
  AutomationBranchKey,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  SendMessageStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  SendCatalogItemStepConfig,
  CreateLeadStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  AssignConversationStepConfig,
} from '@/types'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { minutesNowIn } from '@/lib/agents/working-hours'
import { createLeadFromAutomation } from '@/lib/leads/create-from-automation'
import { engineSendText, engineSendTemplate, engineSendCatalogItem } from './meta-send'
import { postAutomationWebhook } from './send-webhook'
import { agentRecordWritten } from '@/lib/audit/actors'
import { automatedPrivateReply } from '@/lib/meta/social-comments'
import { mediaScopeMatches } from '@/lib/meta/follow-gate-logic'
import {
  WAIT_OUTCOME_LABELS,
  findOutcome,
  readWaitOutcomeState,
  readWaitOutcomes,
  waitOutcomeDurationMs,
  waitOutcomePollMs,
  waitOutcomeProblem,
  type WaitOutcomeState,
} from './wait-outcome'
import { abBranchKey, abLogDetail, abSeed, chooseVariant, readVariants } from './ab-split'

/** The audit log's record of what an automation step wrote: actor
 *  agent:automation, correlation id = this run's log id. */
function auditStep(
  args: { automation: { id: string; account_id: string }; logId: string | null },
  step: string,
  op: 'create' | 'update' | 'delete',
  target: { type: string; id?: string | null },
  fields?: string[],
): void {
  void agentRecordWritten(args.automation.account_id, {
    kind: 'automation',
    flowOrBotId: args.automation.id,
    correlationId: args.logId ? `automation-run:${args.logId}` : `automation:${args.automation.id}`,
    source: 'job',
  }, { tool: step, op, target, fields })
}

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  message_text?: string
  conversation_id?: string
  vars?: Record<string, unknown>
  tag_id?: string
  /** Where the tag came from (inbox, chatbot, automation, import, …). */
  tag_source?: string
  /** How many tag-added events led here — stops automation loops. */
  tag_hop?: number
  agent_id?: string
}

export interface DispatchInput {
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
}

/**
 * Returns how many automations actually matched and ran.
 *
 * The count exists so a caller can tell "nothing was interested in this
 * message" from "something handled it". The AI fallback needs exactly
 * that distinction: replying on top of an automation that already
 * answered would send the customer two messages.
 */
export async function runAutomationsForTrigger(input: DispatchInput): Promise<{ matched: number }> {
  try {
    if (input.contactId) {
      const owned = await prisma.contact.findFirst({
        where: { id: input.contactId, account_id: input.accountId },
        select: { id: true },
      })
      if (!owned) {
        console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
        return { matched: 0 }
      }
    }

    const automations = await prisma.automation.findMany({
      where: {
        account_id: input.accountId,
        trigger_type: input.triggerType,
        is_active: true,
      },
    })

    if (automations.length === 0) return { matched: 0 }

    let matched = 0
    for (const automation of automations as unknown as Automation[]) {
      if (!triggerMatches(automation, input.context)) continue
      matched++
      try {
        await executeAutomation(automation, input)
      } catch (err) {
        // Counted as matched even when it threw: something was meant to
        // handle this message, so the AI fallback must not also answer.
        console.error('[automations] execute failed:', automation.id, err)
      }
    }
    return { matched }
  } catch (err) {
    console.error('[automations] dispatch failed:', err)
    return { matched: 0 }
  }
}

export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  user_id: string
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: AutomationBranchKey | null
  next_step_position: number
  context: AutomationContext
}): Promise<void> {
  const automation = await prisma.automation.findUnique({
    where: { id: pending.automation_id },
  })

  if (!automation) {
    console.error('[automations] resume: missing automation', pending.automation_id)
    await markPending(pending.id, 'failed')
    return
  }
  // Switched off since the run started waiting: it does not continue.
  if (!automation.is_active) {
    await markPending(pending.id, 'cancelled')
    return
  }

  // A "wait for outcome" run is looked at again and again until something
  // happens or the time runs out; it has its own resume.
  const waitState = readWaitOutcomeState(pending.context)
  if (waitState) {
    await resumeOutcomeWait(pending, automation as unknown as Automation, waitState)
    return
  }

  try {
    await executeStepsFrom({
      automation: automation as unknown as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    })
    await markPending(pending.id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', err)
    await markPending(pending.id, 'failed')
  }
}

/**
 * One look at a run waiting for an outcome (the cron claimed the row as
 * 'running'): an outcome since the start continues the 'yes' branch, the
 * deadline passing continues 'no', anything else puts the row back to
 * 'pending' for the next look.
 *
 * Exactly once: the decision is taken by flipping the row from 'running' to
 * 'done' with a conditional update; only the caller that changed a row goes
 * on, so two sweeps holding the same row cannot both continue it.
 */
async function resumeOutcomeWait(
  pending: Parameters<typeof resumePendingExecution>[0],
  automation: Automation,
  state: WaitOutcomeState,
): Promise<void> {
  const { wait_outcome: _state, ...context } = (pending.context ?? {}) as AutomationContext & { wait_outcome?: unknown }
  void _state
  const step = await prisma.automationStep.findFirst({
    where: { id: state.step_id, automation_id: pending.automation_id },
  })
  if (!step || step.step_type !== 'wait_outcome' || !pending.contact_id) {
    console.error('[automations] wait_outcome resume: step or contact missing', pending.id)
    await markPending(pending.id, 'failed')
    return
  }

  const deadline = new Date(state.deadline)
  const now = new Date()
  let outcome: Awaited<ReturnType<typeof findOutcome>> = null
  let checked = true
  try {
    outcome = await findOutcome({
      accountId: pending.account_id,
      contactId: pending.contact_id,
      outcomes: state.outcomes,
      since: new Date(state.started_at),
      until: deadline,
    })
  } catch (err) {
    // A database blip must not decide the run: look again next time.
    checked = false
    console.error('[automations] wait_outcome check failed:', err)
  }

  if (!outcome && (!checked || now < deadline)) {
    const total = deadline.getTime() - Date.parse(state.started_at)
    const next = Math.min(deadline.getTime(), now.getTime() + waitOutcomePollMs(total))
    await prisma.automationPendingExecution.updateMany({
      where: { id: pending.id, status: 'running' },
      data: { status: 'pending', run_at: new Date(Math.max(next, now.getTime() + 1_000)) },
    })
    return
  }

  const decided = await prisma.automationPendingExecution.updateMany({
    where: { id: pending.id, status: 'running' },
    data: { status: 'done' },
  })
  if (decided.count === 0) return

  const branch: AutomationBranchKey = outcome ? 'yes' : 'no'
  try {
    await appendResults(pending.log_id, [{
      step_id: step.id,
      step_type: 'wait_outcome',
      status: 'success',
      detail: outcome ? `happened: ${outcome} (${WAIT_OUTCOME_LABELS[outcome]})` : 'timed out: nothing happened in time',
    }], null, null)
    const common = {
      automation,
      contactId: pending.contact_id,
      context,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    }
    await executeStepsFrom({ ...common, parentStepId: step.id, branch, startPosition: 0 })
    await executeStepsFrom({
      ...common,
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
    })
  } catch (err) {
    console.error('[automations] wait_outcome continue failed:', err)
    await markPending(pending.id, 'failed')
  }
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

async function executeAutomation(automation: Automation, input: DispatchInput) {
  const log = await prisma.automationLog.create({
    data: {
      automation_id: automation.id,
      account_id: automation.account_id,
      user_id: automation.user_id,
      contact_id: input.contactId ?? null,
      trigger_event: input.triggerType,
      steps_executed: [],
      status: 'success',
    },
  })

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  })

  // Atomic increment — avoids read-modify-write race when the same
  // automation fires for two contacts simultaneously.
  await prisma.automation.update({
    where: { id: automation.id },
    data: { execution_count: { increment: 1 }, last_executed_at: new Date() },
  })
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: AutomationBranchKey | null
  startPosition: number
  logId: string | null
  triggerEvent: string
}

async function executeStepsFrom(args: ExecuteArgs): Promise<void> {
  const whereClause = args.parentStepId === null
    ? { automation_id: args.automation.id, parent_step_id: null, position: { gte: args.startPosition } }
    : { automation_id: args.automation.id, parent_step_id: args.parentStepId, branch: args.branch ?? 'yes', position: { gte: args.startPosition } }

  const steps = await prisma.automationStep.findMany({
    where: whereClause,
    orderBy: { position: 'asc' },
  })

  if (steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, 'success', null)
    }
    return
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as unknown as AutomationStep[]) {
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const ms = waitMs(cfg)
      await prisma.automationPendingExecution.create({
        data: {
          automation_id: args.automation.id,
          account_id: args.automation.account_id,
          user_id: args.automation.user_id,
          contact_id: args.contactId,
          log_id: args.logId,
          parent_step_id: args.parentStepId,
          branch: args.branch,
          next_step_position: step.position + 1,
          context: args.context as Prisma.InputJsonValue,
          run_at: new Date(Date.now() + ms),
          status: 'pending',
        },
      })
      results.push({ step_id: step.id, step_type: step.step_type, status: 'success', detail: `waiting ${cfg.amount} ${cfg.unit}` })
      status = 'partial'
      await appendResults(args.logId, results, status, errorMessage)
      return
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig
        const taken = await evaluateCondition(cfg, args)
        results.push({ step_id: step.id, step_type: 'condition', status: 'success', detail: `branch=${taken ? 'yes' : 'no'}` })
        await executeStepsFrom({ ...args, parentStepId: step.id, branch: taken ? 'yes' : 'no', startPosition: 0, logId: args.logId })
        continue
      }

      if (step.step_type === 'wait_outcome') {
        const problem = waitOutcomeProblem(step.step_config)
        if (problem) throw new Error(`wait_outcome: ${problem}`)
        if (!args.contactId) throw new Error('wait_outcome needs a contact')
        const outcomes = readWaitOutcomes(step.step_config)
        const durationMs = waitOutcomeDurationMs(step.step_config) as number
        const startedAt = new Date()
        const deadline = new Date(startedAt.getTime() + durationMs)
        const state: WaitOutcomeState = {
          step_id: step.id,
          started_at: startedAt.toISOString(),
          deadline: deadline.toISOString(),
          outcomes,
        }
        await prisma.automationPendingExecution.create({
          data: {
            automation_id: args.automation.id,
            account_id: args.automation.account_id,
            user_id: args.automation.user_id,
            contact_id: args.contactId,
            log_id: args.logId,
            parent_step_id: args.parentStepId,
            branch: args.branch,
            next_step_position: step.position + 1,
            context: { ...args.context, wait_outcome: state } as unknown as Prisma.InputJsonValue,
            run_at: new Date(Math.min(deadline.getTime(), startedAt.getTime() + waitOutcomePollMs(durationMs))),
            status: 'pending',
          },
        })
        results.push({ step_id: step.id, step_type: 'wait_outcome', status: 'success', detail: `waiting for ${outcomes.join(' or ')}, until ${deadline.toISOString()}` })
        status = 'partial'
        await appendResults(args.logId, results, status, errorMessage)
        return
      }

      if (step.step_type === 'ab_split') {
        const variants = readVariants(step.step_config)
        if (!variants || variants.length < 2) throw new Error('ab_split needs 2 to 4 variants')
        // The split's seed survives saves (the step id does not), so a person
        // keeps their variant when the automation is edited.
        const index = chooseVariant(variants, {
          automationId: args.automation.id,
          stepId: abSeed(step.step_config) ?? step.id,
          contactId: args.contactId,
        })
        results.push({ step_id: step.id, step_type: 'ab_split', status: 'success', detail: abLogDetail(variants[index].label, index) })
        await executeStepsFrom({ ...args, parentStepId: step.id, branch: abBranchKey(index) as AutomationBranchKey, startPosition: 0, logId: args.logId })
        continue
      }

      const detail = await runStep(step, args)
      results.push({ step_id: step.id, step_type: step.step_type, status: 'success', detail })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      results.push({ step_id: step.id, step_type: step.step_type, status: 'failed', detail: msg })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage)
  } else {
    await appendResults(args.logId, results, null, errorMessage)
  }
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      // A comment trigger answers by private reply to that comment — the
      // only message Meta allows to someone who has not written to you.
      const commentRow = args.context.vars?.social_comment_id
      if (args.triggerEvent === 'comment_keyword_match' && typeof commentRow === 'string') {
        const text = interpolate(cfg.text, args)
        if (!text.trim()) throw new Error('send_message has empty text')
        const r = await automatedPrivateReply({ accountId: args.automation.account_id, socialCommentId: commentRow, text, userId: args.automation.user_id })
        // 'queued': Meta's hourly allowance is used up; the reply waits in the
        // private-reply queue and goes out later. Not a failure.
        if (!r.ok && r.error === 'queued') return 'private reply queued (Meta hourly limit) — will be sent later'
        if (!r.ok) throw new Error(`private reply not sent: ${r.error}`)
        // Later steps (tag, assign, lead) now have the person's contact.
        if (r.contactId && !args.contactId) args.contactId = r.contactId
        return 'private reply sent to the comment'
      }
      if (!args.contactId) throw new Error('send_message needs a contact')
      const text = interpolate(cfg.text, args)
      if (!text.trim()) throw new Error('send_message has empty text')
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new Error('send_template needs a contact')
      if (!cfg.template_name) throw new Error('send_template needs template_name')
      const conversationId = await resolveConversationId(args)
      const params = cfg.variables
        ? Object.keys(cfg.variables)
            .sort((a, b) => {
              const na = Number(a), nb = Number(b)
              const aNum = Number.isFinite(na), bNum = Number.isFinite(nb)
              if (aNum && bNum) return na - nb
              if (aNum) return -1
              if (bNum) return 1
              return a.localeCompare(b)
            })
            .map((k) => String(cfg.variables![k]))
        : []
      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('add_tag needs contact + tag_id')
      const { addTagsToContact } = await import('@/lib/contacts/tag-events')
      const added = await addTagsToContact({
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagIds: [cfg.tag_id],
        source: 'automation',
        hop: args.context.tag_hop ?? 0,
      })
      if (added.length) auditStep(args, 'add_tag', 'update', { type: 'contact', id: args.contactId }, ['tags'])
      return added.length ? `tag ${cfg.tag_id} added` : `tag ${cfg.tag_id} already present (or not this account's)`
    }

    case 'remove_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('remove_tag needs contact + tag_id')
      const { removeTagsFromContact } = await import('@/lib/contacts/tag-events')
      const removed = await removeTagsFromContact({
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagIds: [cfg.tag_id],
        source: 'automation',
        hop: args.context.tag_hop ?? 0,
      })
      if (removed.length) auditStep(args, 'remove_tag', 'update', { type: 'contact', id: args.contactId }, ['tags'])
      return removed.length ? `tag ${cfg.tag_id} removed` : `tag ${cfg.tag_id} was not on the contact`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new Error('assign_conversation needs a contact')
      // Round robin used to take the account's first profile every time —
      // one person (often the owner, even a viewer) got every chat. Now the
      // team takes turns, among people signed in and on shift (assign.ts).
      const { chooseAssignee, recordAssignment } = await import('@/lib/agents/assign')
      const choice = await chooseAssignee({
        accountId: args.automation.account_id,
        method: cfg.mode === 'round_robin' || cfg.mode === 'least_busy' ? cfg.mode : 'specific',
        userId: cfg.agent_id ?? null,
        teamUserIds: cfg.team_user_ids ?? null,
        scope: `automation:${args.automation.id}`,
      })
      const agentId = choice.userId
      if (!agentId) return choice.reason
      const convs = await prisma.conversation.findMany({
        where: { account_id: args.automation.account_id, contact_id: args.contactId, status: { not: 'closed' } },
        select: { id: true, assigned_agent_id: true },
      }).catch(() => [] as Array<{ id: string; assigned_agent_id: string | null }>)
      for (const c of convs) {
        void recordAssignment({
          accountId: args.automation.account_id, recordType: 'conversation', recordId: c.id,
          previousUserId: c.assigned_agent_id, newUserId: agentId, source: 'automation', method: cfg.mode, reason: choice.reason,
        })
      }
      await prisma.conversation.updateMany({
        where: { account_id: args.automation.account_id, contact_id: args.contactId },
        data: { assigned_agent_id: agentId },
      })
      for (const c of convs) auditStep(args, 'assign_conversation', 'update', { type: 'conversation', id: c.id }, ['assigned_agent_id'])
      // Push notification to the assigned agent
      try {
        const { sendPushToUser } = await import('@/lib/push')
        const contact = await prisma.contact.findUnique({
          where: { id: args.contactId },
          select: { name: true, phone: true },
        })
        const contactName = contact?.name ?? contact?.phone ?? 'a contact'
        void sendPushToUser(agentId, {
          title: 'Conversation Auto-Assigned',
          body: `New conversation with ${contactName} has been assigned to you`,
          tag: `auto-assign-${args.contactId}`,
          data: { type: 'assignment' },
        })
      } catch { /* ignore push errors */ }
      return choice.reason
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new Error('update_contact_field needs a contact')
      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) return `field ${cfg.field} not writable from automations`
      await prisma.contact.updateMany({
        where: { id: args.contactId, account_id: args.automation.account_id },
        data: { [cfg.field]: cfg.value },
      })
      auditStep(args, 'update_contact_field', 'update', { type: 'contact', id: args.contactId }, [cfg.field])
      return `${cfg.field} updated`
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new Error('send_webhook needs url')
      const body = cfg.body_template ? interpolate(cfg.body_template, args) : JSON.stringify(args.context)
      const status = await postAutomationWebhook(cfg.url, cfg.headers, body)
      if (status < 200 || status >= 300) throw new Error(`webhook returned ${status}`)
      return `webhook ${status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new Error('close_conversation needs a contact')
      await prisma.conversation.updateMany({
        where: { account_id: args.automation.account_id, contact_id: args.contactId },
        data: { status: 'closed' },
      })
      auditStep(args, 'close_conversation', 'update', { type: 'contact', id: args.contactId }, ['status'])
      return 'conversation closed'
    }

    case 'send_catalog_item': {
      const cfg = step.step_config as SendCatalogItemStepConfig
      if (!args.contactId) throw new Error('send_catalog_item needs a contact')
      if (!cfg.catalog_id || !cfg.retailer_id) throw new Error('send_catalog_item needs catalog_id and retailer_id')
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendCatalogItem({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        catalogId: cfg.catalog_id,
        retailerId: cfg.retailer_id,
      })
      return `catalog item sent via Meta (${whatsapp_message_id})`
    }

    case 'create_lead': {
      const cfg = step.step_config as CreateLeadStepConfig
      if (!args.contactId) throw new Error('create_lead needs a contact')
      const outcome = await createLeadFromAutomation({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        contactId: args.contactId,
        conversationId: args.context.conversation_id?.toString() ?? null,
        message: (args.context.message_text ?? '').toString(),
        config: cfg,
        queueScope: `automation:${args.automation.id}:lead`,
      })
      if (outcome.created) auditStep(args, 'create_lead', 'create', { type: 'lead', id: outcome.leadId ?? null })
      // A step that decided not to fire is a success, not a failure —
      // "no keyword match" is the rule working. Throwing would mark the
      // whole run failed and stop every step after it.
      return outcome.detail
    }

    case 'follow_gate': {
      // The comment's one private reply becomes a card; the tap is handled
      // by the Instagram / Messenger webhook (src/lib/meta/follow-gate.ts).
      const commentRow = args.context.vars?.social_comment_id
      if (args.triggerEvent !== 'comment_keyword_match' || typeof commentRow !== 'string') {
        throw new Error('follow gate runs only on a comment trigger')
      }
      const { startFollowGate } = await import('@/lib/meta/follow-gate')
      const r = await startFollowGate({
        accountId: args.automation.account_id,
        automationId: args.automation.id,
        userId: args.automation.user_id,
        socialCommentId: commentRow,
        config: step.step_config,
      })
      if (!r.ok) throw new Error(r.error)
      if (r.contactId && !args.contactId) args.contactId = r.contactId
      return r.detail
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) return fromCtx
  if (!args.contactId) throw new Error('cannot resolve conversation: no contact')
  // Triggers with no specific triggering message (time_based, tag_added,
  // new_contact_created) fall back to "some conversation for this contact"
  // — but a contact can now have one conversation per channel (WhatsApp,
  // Instagram, Facebook, SMS, Email, RCS all stay in separate rows by
  // design, see the channel-scoped conversation fix in the webhook
  // handlers). Without an explicit order, Postgres returns an arbitrary
  // row, which could silently route the automation's reply onto whichever
  // channel happens to sort first rather than the one the contact actually
  // uses. Ordering by most-recently-active picks the channel most likely
  // to still be a live, expected conversation.
  const conv = await prisma.conversation.findFirst({
    where: { account_id: args.automation.account_id, contact_id: args.contactId },
    orderBy: { last_message_at: 'desc' },
    select: { id: true },
  })
  if (!conv?.id) throw new Error('no conversation for contact')
  return conv.id
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  // A "Tag added" / "Tag removed" automation names one tag; any other tag
  // is not its event.
  if (automation.trigger_type === 'tag_added' || automation.trigger_type === 'tag_removed') {
    const want = (automation.trigger_config as { tag_id?: unknown } | null)?.tag_id
    return typeof want === 'string' && want !== '' && ctx?.tag_id === want
  }
  if (automation.trigger_type === 'time_based') {
    return ctx?.vars?.time_based_automation_id === automation.id
  }
  // comment_keyword_match (IG·01, gated scaffolding) reuses the exact same
  // keyword-matching logic as keyword_match — comments and DM text are
  // matched identically, only the webhook field that produced ctx differs.
  if (!['keyword_match', 'comment_keyword_match'].includes(automation.trigger_type)) return true
  // A comment automation scoped to chosen posts / reels ignores every
  // other post (media_id: one post; media_ids: a list; none = all).
  if (automation.trigger_type === 'comment_keyword_match' && !mediaScopeMatches(automation.trigger_config, ctx?.vars)) return false
  const cfg = automation.trigger_config as KeywordMatchTriggerConfig
  if (!cfg?.keywords || cfg.keywords.length === 0) return false
  const text = (ctx?.message_text ?? '').toString()
  if (!text) return false
  const haystack = cfg.case_sensitive ? text : text.toLowerCase()
  return cfg.keywords.some((raw) => {
    const k = cfg.case_sensitive ? raw : raw.toLowerCase()
    return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
  })
}

async function evaluateCondition(cfg: ConditionStepConfig, args: ExecuteArgs): Promise<boolean> {
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false
      const count = await prisma.contactTag.count({
        where: { contact_id: args.contactId, tag_id: cfg.operand },
      })
      return count > 0
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand) return false
      const contact = await prisma.contact.findFirst({
        where: { id: args.contactId, account_id: args.automation.account_id },
      })
      if (!contact) return false
      const v = (contact as unknown as Record<string, unknown>)[cfg.operand]
      return v != null && String(v) === String(cfg.value ?? '')
    }
    case 'message_content': {
      const text = (args.context.message_text ?? '').toString()
      return text.toLowerCase().includes((cfg.value ?? '').toLowerCase())
    }
    case 'time_of_day': {
      const [from, to] = (cfg.operand ?? '').split('-')
      if (!from || !to) return false
      // The business's own clock, not the server's: on a machine set to
      // UTC, 09:00-18:00 ran from half two in the afternoon IST.
      const profile = await prisma.companyProfile.findFirst({
        where: { account_id: args.automation.account_id },
        select: { timezone: true },
      })
      const mins = minutesNowIn(profile?.timezone)
      const parse = (s: string) => { const [h, m] = s.split(':').map(Number); return (h || 0) * 60 + (m || 0) }
      const f = parse(from), t = parse(to)
      return f <= t ? mins >= f && mins < t : mins >= f || mins < t
    }
    default:
      return false
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, prop] = String(key).split('.')
    if (ns === 'message' && prop === 'text') return String(args.context.message_text ?? '')
    if (ns === 'vars' && prop) return String(args.context.vars?.[prop] ?? '')
    return ''
  })
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const existing = await prisma.automationLog.findUnique({
    where: { id: logId },
    select: { steps_executed: true },
  })
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const data: Record<string, unknown> = { steps_executed: merged }
  if (status !== null) data.status = status
  if (errorMessage) data.error_message = errorMessage
  await prisma.automationLog.update({ where: { id: logId }, data })
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await prisma.automationLog.update({
    where: { id: logId },
    data: { status, error_message: errorMessage },
  })
}

async function markPending(id: string, status: 'done' | 'failed' | 'cancelled') {
  await prisma.automationPendingExecution.update({ where: { id }, data: { status } })
}
