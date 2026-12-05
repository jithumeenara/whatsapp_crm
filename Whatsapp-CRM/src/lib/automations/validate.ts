import { validateTimeBasedConfig } from '@/lib/automations/time-based-config'
import type { AutomationTriggerType } from '@/types'
import { AB_BRANCH_KEYS, abSplitProblem } from '@/lib/automations/ab-split'
import { waitOutcomeProblem } from '@/lib/automations/wait-outcome'
import { CARD_TEXT_MAX, CONTENT_TEXT_MAX, LABEL_MAX, isFileId, safeContentUrl } from '@/lib/meta/follow-gate-logic'

// ------------------------------------------------------------
// Pre-flight config validation for automations about to be activated.
//
// Activating a broken automation (e.g. an add_tag step with tag_id="")
// used to succeed silently — every trigger then produced a failed log
// row with a cryptic "add_tag needs contact + tag_id" message, and
// users often didn't notice until reviewing logs. This module lets
// the API refuse activation with a useful 400 response instead.
//
// The rules here mirror the runtime checks in engine.ts's runStep;
// they're the same invariants, enforced one step earlier so failures
// surface at save time.
// ------------------------------------------------------------

export interface ValidationIssue {
  /** Dot-path for the UI to highlight; stable enough to build a table. */
  path: string
  message: string
}

interface StepLike {
  step_type: string
  step_config: Record<string, unknown>
  branches?: Partial<Record<'yes' | 'no' | 'v0' | 'v1' | 'v2' | 'v3', StepLike[]>>
}

export function validateStepsForActivation(
  steps: StepLike[],
  ctx: { triggerType?: AutomationTriggerType | string } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!Array.isArray(steps) || steps.length === 0) {
    issues.push({
      path: 'steps',
      message: 'active automations need at least one step',
    })
    return issues
  }
  walk(steps, '', issues)
  followGateRules(steps, ctx.triggerType, issues)
  return issues
}

function flatten(steps: StepLike[], prefix: string, out: Array<{ step: StepLike; path: string }>): void {
  steps.forEach((s, i) => {
    const path = `${prefix}steps[${i}]`
    out.push({ step: s, path })
    if ((s.step_type === 'condition' || s.step_type === 'wait_outcome') && s.branches) {
      if (s.branches.yes) flatten(s.branches.yes, `${path}.yes.`, out)
      if (s.branches.no) flatten(s.branches.no, `${path}.no.`, out)
    }
    if (s.step_type === 'ab_split' && s.branches) {
      for (const k of AB_BRANCH_KEYS) {
        const kids = s.branches[k]
        if (kids) flatten(kids, `${path}.${k}.`, out)
      }
    }
  })
}

/**
 * The follow gate answers the comment with its one private reply, so it
 * needs a comment trigger, there can be only one, and a "Send message"
 * (which would want the same private reply) cannot sit beside it.
 */
function followGateRules(steps: StepLike[], triggerType: string | undefined, issues: ValidationIssue[]): void {
  const all: Array<{ step: StepLike; path: string }> = []
  flatten(steps, '', all)
  const gates = all.filter((x) => x.step.step_type === 'follow_gate')
  if (gates.length === 0) return
  if (triggerType !== undefined && triggerType !== 'comment_keyword_match') {
    issues.push({ path: gates[0].path, message: 'a follow gate works only with the "Comment keyword (Instagram / Facebook)" trigger' })
  }
  if (gates.length > 1) {
    issues.push({ path: gates[1].path, message: 'only one follow gate per automation (Meta allows one private reply per comment)' })
  }
  const send = all.find((x) => x.step.step_type === 'send_message')
  if (send) {
    issues.push({ path: send.path, message: "remove the \"Send message\" step: the follow gate already uses the comment's one private reply. Put your words in the card text." })
  }
}

function walk(steps: StepLike[], prefix: string, issues: ValidationIssue[]): void {
  steps.forEach((s, i) => {
    const path = `${prefix}steps[${i}]`
    validateOne(s, path, issues)
    if ((s.step_type === 'condition' || s.step_type === 'wait_outcome') && s.branches) {
      if (s.branches.yes) walk(s.branches.yes, `${path}.yes.`, issues)
      if (s.branches.no) walk(s.branches.no, `${path}.no.`, issues)
    }
    if (s.step_type === 'ab_split' && s.branches) {
      for (const k of AB_BRANCH_KEYS) {
        const kids = s.branches[k]
        if (kids) walk(kids, `${path}.${k}.`, issues)
      }
    }
  })
}

function validateOne(step: StepLike, path: string, issues: ValidationIssue[]): void {
  const c = step.step_config ?? {}
  switch (step.step_type) {
    case 'send_message':
      if (!nonEmpty(c.text)) {
        issues.push({ path: `${path}.text`, message: 'message text is required' })
      }
      break
    case 'send_template':
      if (!nonEmpty(c.template_name)) {
        issues.push({ path: `${path}.template_name`, message: 'template name is required' })
      }
      break
    case 'add_tag':
    case 'remove_tag':
      if (!nonEmpty(c.tag_id)) {
        issues.push({ path: `${path}.tag_id`, message: 'tag is required' })
      }
      break
    case 'assign_conversation':
      if (c.mode !== undefined && !['specific', 'round_robin', 'least_busy'].includes(String(c.mode))) {
        issues.push({ path: `${path}.mode`, message: 'mode must be specific, round_robin or least_busy' })
      }
      if (c.mode === 'specific' && !nonEmpty(c.agent_id)) {
        issues.push({
          path: `${path}.agent_id`,
          message: 'agent is required when mode is "specific"',
        })
      }
      if (c.team_user_ids !== undefined && !(Array.isArray(c.team_user_ids) && c.team_user_ids.every((v) => typeof v === 'string'))) {
        issues.push({ path: `${path}.team_user_ids`, message: 'team must be a list of people' })
      }
      break
    case 'update_contact_field':
      if (!nonEmpty(c.field)) {
        issues.push({ path: `${path}.field`, message: 'field name is required' })
      }
      if (c.value === undefined || c.value === null || c.value === '') {
        issues.push({ path: `${path}.value`, message: 'field value is required' })
      }
      break
    case 'wait':
      if (typeof c.amount !== 'number' || !Number.isFinite(c.amount) || c.amount <= 0) {
        issues.push({ path: `${path}.amount`, message: 'wait amount must be greater than 0' })
      }
      if (!['minutes', 'hours', 'days'].includes(String(c.unit))) {
        issues.push({
          path: `${path}.unit`,
          message: 'wait unit must be minutes, hours, or days',
        })
      }
      break
    case 'condition':
      if (!nonEmpty(c.subject)) {
        issues.push({ path: `${path}.subject`, message: 'condition subject is required' })
      }
      if (!nonEmpty(c.operand)) {
        issues.push({ path: `${path}.operand`, message: 'condition operand is required' })
      }
      break
    case 'ab_split': {
      const problem = abSplitProblem(c)
      if (problem) issues.push({ path: `${path}.variants`, message: problem })
      break
    }
    case 'wait_outcome': {
      const problem = waitOutcomeProblem(c)
      if (problem) issues.push({ path: `${path}.outcomes`, message: problem })
      break
    }
    case 'send_webhook':
      if (!nonEmpty(c.url)) {
        issues.push({ path: `${path}.url`, message: 'webhook URL is required' })
        break
      }
      try {
        const u = new URL(String(c.url))
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          issues.push({
            path: `${path}.url`,
            message: 'webhook URL must use http or https',
          })
        }
      } catch {
        issues.push({ path: `${path}.url`, message: 'webhook URL is not a valid URL' })
      }
      break
    case 'close_conversation':
      // No config required.
      break
    case 'send_catalog_item':
      if (!nonEmpty(c.catalog_id) || !nonEmpty(c.retailer_id)) {
        issues.push({ path: `${path}.retailer_id`, message: 'a catalog product must be selected' })
      }
      break
    case 'create_lead': {
      if (c.assign_method !== undefined && !['pool', 'specific', 'round_robin', 'least_busy'].includes(String(c.assign_method))) {
        issues.push({ path: `${path}.assign_method`, message: 'who gets it must be pool, specific, round_robin or least_busy' })
      }
      if (c.assign_method === 'specific' && (!nonEmpty(c.assign_to) || c.assign_to === 'pool')) {
        issues.push({ path: `${path}.assign_to`, message: 'choose the person who gets the lead' })
      }
      if (c.team_user_ids !== undefined && !(Array.isArray(c.team_user_ids) && c.team_user_ids.every((v) => typeof v === 'string'))) {
        issues.push({ path: `${path}.team_user_ids`, message: 'team must be a list of people' })
      }
      // No keywords is legal and means "whatever reached this step".
      // The one combination that cannot work is a matching mode that
      // needs words with no words to match.
      const mode = String(c.match_mode ?? 'word')
      const keywords = Array.isArray(c.keywords)
        ? c.keywords.filter((k) => typeof k === 'string' && k.trim())
        : []
      if (mode === 'exact' && keywords.length === 0) {
        issues.push({
          path: `${path}.keywords`,
          message: '"the whole message is this" needs at least one word to compare against',
        })
      }
      if (
        c.similarity !== undefined &&
        (typeof c.similarity !== 'number' ||
          !Number.isFinite(c.similarity) ||
          c.similarity < 0.5 ||
          c.similarity > 0.99)
      ) {
        issues.push({
          path: `${path}.similarity`,
          message: 'similarity must be between 0.5 and 0.99',
        })
      }
      break
    }
    case 'follow_gate': {
      const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
      const card = text(c.card_text)
      if (!card) issues.push({ path: `${path}.card_text`, message: 'the card needs a message' })
      else if (card.length > CARD_TEXT_MAX) issues.push({ path: `${path}.card_text`, message: `the card message can be at most ${CARD_TEXT_MAX} characters` })
      for (const k of ['button_label', 'recheck_label'] as const) {
        if (c[k] !== undefined && (typeof c[k] !== 'string' || text(c[k]).length > LABEL_MAX)) {
          issues.push({ path: `${path}.${k}`, message: `button text can be at most ${LABEL_MAX} characters` })
        }
      }
      for (const k of ['not_following_text', 'delivered_text'] as const) {
        if (c[k] !== undefined && (typeof c[k] !== 'string' || text(c[k]).length > CARD_TEXT_MAX)) {
          issues.push({ path: `${path}.${k}`, message: `this message can be at most ${CARD_TEXT_MAX} characters` })
        }
      }
      if (c.require_follow !== undefined && typeof c.require_follow !== 'boolean') {
        issues.push({ path: `${path}.require_follow`, message: '"must follow" must be on or off' })
      }
      if (c.expire_hours !== undefined && (typeof c.expire_hours !== 'number' || !Number.isInteger(c.expire_hours) || c.expire_hours < 1 || c.expire_hours > 720)) {
        issues.push({ path: `${path}.expire_hours`, message: 'the link must expire after 1 to 720 hours' })
      }
      const content = (c.content && typeof c.content === 'object' ? c.content : null) as Record<string, unknown> | null
      if (!content) {
        issues.push({ path: `${path}.content`, message: 'choose what to send: a link, a file or a text' })
      } else if (content.kind === 'link') {
        if (!safeContentUrl(content.url)) issues.push({ path: `${path}.content.url`, message: 'the link must be a full https:// address' })
      } else if (content.kind === 'file') {
        if (!isFileId(content.file_id)) issues.push({ path: `${path}.content.file_id`, message: 'choose a file from your files' })
      } else if (content.kind === 'text') {
        const t = text(content.text)
        if (!t) issues.push({ path: `${path}.content.text`, message: 'the text to send is empty' })
        else if (t.length > CONTENT_TEXT_MAX) issues.push({ path: `${path}.content.text`, message: `the text can be at most ${CONTENT_TEXT_MAX} characters` })
      } else {
        issues.push({ path: `${path}.content.kind`, message: 'choose what to send: a link, a file or a text' })
      }
      break
    }
    default:
      issues.push({ path, message: `unknown step type: ${step.step_type}` })
  }
}

export function validateTriggerForActivation(
  triggerType: AutomationTriggerType | string,
  triggerConfig: unknown,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const cfg = (triggerConfig ?? {}) as Record<string, unknown>

  if (triggerType === 'keyword_match' || triggerType === 'comment_keyword_match') {
    const k = cfg.keywords
    if (!Array.isArray(k) || k.length === 0) {
      issues.push({ path: 'trigger.keywords', message: 'at least one keyword is required' })
    } else if (k.some((v) => typeof v !== 'string' || v.trim() === '')) {
      issues.push({ path: 'trigger.keywords', message: 'keywords cannot be empty strings' })
    }
    if (cfg.match_type !== 'exact' && cfg.match_type !== 'contains') {
      issues.push({
        path: 'trigger.match_type',
        message: 'match type must be "exact" or "contains"',
      })
    }
    if (triggerType === 'comment_keyword_match') {
      // Chosen posts / reels (none = every post). Meta ids: digits, a
      // Facebook post joined to its Page by "_".
      const one = cfg.media_id
      if (one !== undefined && one !== null && one !== '' && !(typeof one === 'string' && META_POST_ID.test(one))) {
        issues.push({ path: 'trigger.media_id', message: 'that post id is not valid' })
      }
      const list = cfg.media_ids
      if (list !== undefined && list !== null) {
        if (!Array.isArray(list)) {
          issues.push({ path: 'trigger.media_ids', message: 'chosen posts must be a list' })
        } else if (list.length > MAX_MEDIA_IDS) {
          issues.push({ path: 'trigger.media_ids', message: `choose at most ${MAX_MEDIA_IDS} posts` })
        } else if (list.some((v) => typeof v !== 'string' || !META_POST_ID.test(v))) {
          issues.push({ path: 'trigger.media_ids', message: 'one of the chosen post ids is not valid' })
        }
      }
    }
  } else if (triggerType === 'time_based') {
    const sched = cfg.schedule
    if (sched === undefined || sched === null || (typeof sched === 'string' && !sched.trim())) {
      issues.push({ path: 'trigger.schedule', message: 'schedule is required' })
    } else {
      // The schedule (daily / weekly / cron, or the old "HH:mm" text) and who it runs for.
      for (const i of validateTimeBasedConfig(cfg)) issues.push({ path: i.path.replace(/^trigger_config\./, 'trigger.'), message: i.message })
    }
  } else if (triggerType === 'tag_added' || triggerType === 'tag_removed') {
    if (!nonEmpty(cfg.tag_id)) {
      issues.push({ path: 'trigger.tag_id', message: 'tag is required' })
    }
  }

  return issues
}

const META_POST_ID = /^[0-9]{1,40}(_[0-9]{1,40})?$/
export const MAX_MEDIA_IDS = 50

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0
}
