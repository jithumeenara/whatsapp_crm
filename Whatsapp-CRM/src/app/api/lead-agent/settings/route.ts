import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditConfigChange } from '@/lib/audit/config-change'
import { auditCtx } from '@/lib/audit'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayKey, dayStartIso } from '@/lib/audit/zoned'
import { teamHoursNow } from '@/lib/ai/team-hours'
import { AGENT_MODES, MAX_DAILY_CAP, normalizeDailyCap, type AgentMode } from '@/lib/lead-agent/modes'
import { getAgentSettings, todaysCounters } from '@/lib/lead-agent/store'
import { ASSIGN_METHODS, isAssignableMember, normalizeAssignMethod } from '@/lib/lead-agent/routing'
import { parseDecisionPatch, readDecisionSettings, type DecisionSettings } from '@/lib/lead-agent/decisions/settings'
import { alertsEnabledFor } from '@/lib/lead-agent/decisions/alerts-gate'
import { decisionRecipients } from '@/lib/lead-agent/decisions/recipients'

/**
 * /api/lead-agent/settings
 *   GET    supervisors and above: mode, caps, today's numbers, working hours.
 *   PATCH  admins and owners only: mode, daily cap, follow-up template, who gets new leads, and the
 *          "decisions when stuck" switches and timings (each field validated, allow-listed, audited).
 */

export async function GET() {
  try {
    const ctx = await requireRole('supervisor')
    const [settings, tz] = await Promise.all([getAgentSettings(ctx.accountId), businessTimezone(ctx.accountId)])
    const now = new Date()
    const iso = dayStartIso(dayKey(now, tz), tz)
    const [counters, team, templates] = await Promise.all([
      todaysCounters(ctx.accountId, iso ? new Date(iso) : new Date(now.getTime() - 86_400_000)),
      teamHoursNow(ctx.accountId, now),
      prisma.messageTemplate.findMany({
        where: { account_id: ctx.accountId, status: 'APPROVED' },
        select: { name: true, language: true, body_text: true },
        orderBy: { name: 'asc' },
        take: 200,
      }),
    ])
    const decisions = await readDecisionSettings(ctx.accountId)
    const [alertsOn, recipients] = await Promise.all([
      alertsEnabledFor(ctx.accountId).catch(() => false),
      decisionRecipients(ctx.accountId).catch(() => []),
    ])
    return NextResponse.json({
      decisions: decisionsView(decisions),
      decisions_alerts_on: alertsOn,
      decisions_recipients: recipients,
      mode: settings.mode,
      daily_cap: settings.dailyCap,
      template: settings.template,
      template_language: settings.templateLanguage,
      assign_method: normalizeAssignMethod(settings.assignMethod),
      assign_user_id: settings.assignUserId ?? null,
      counters,
      team_hours: { open: team.open, hours: team.hours },
      // Only templates the agent could use: at most one variable.
      templates: templates
        .filter((t) => (t.body_text.match(/\{\{\d+\}\}/g) ?? []).length <= 1)
        .map((t) => ({ name: t.name, language: t.language })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const ctx = await requireRole('admin')
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the settings as JSON.' }, { status: 400 })

    const before = await getAgentSettings(ctx.accountId)
    const data: { mode?: string; daily_send_cap?: number; follow_up_template?: string | null; follow_up_template_language?: string | null; assign_method?: string; assign_user_id?: string | null } & Record<string, unknown> = {}

    if (body.mode !== undefined) {
      if (typeof body.mode !== 'string' || !(AGENT_MODES as readonly string[]).includes(body.mode)) {
        return NextResponse.json({ error: 'Choose Off, Suggest, Assist or Autopilot.' }, { status: 400 })
      }
      data.mode = body.mode as AgentMode
    }
    if (body.daily_cap !== undefined) {
      if (typeof body.daily_cap !== 'number' || !Number.isFinite(body.daily_cap) || body.daily_cap < 0 || body.daily_cap > MAX_DAILY_CAP) {
        return NextResponse.json({ error: `The daily limit must be a number from 0 to ${MAX_DAILY_CAP}.` }, { status: 400 })
      }
      data.daily_send_cap = normalizeDailyCap(body.daily_cap)
    }
    if (body.template !== undefined) {
      if (body.template === null || body.template === '') {
        data.follow_up_template = null
        data.follow_up_template_language = null
      } else {
        if (typeof body.template !== 'string') return NextResponse.json({ error: 'Choose a template from the list.' }, { status: 400 })
        const t = await prisma.messageTemplate.findFirst({
          where: { account_id: ctx.accountId, name: body.template, status: 'APPROVED' },
          select: { name: true, language: true, body_text: true },
        })
        if (!t) return NextResponse.json({ error: 'That template is not approved on this account.' }, { status: 400 })
        if ((t.body_text.match(/\{\{\d+\}\}/g) ?? []).length > 1) {
          return NextResponse.json({ error: 'Pick a template with at most one variable (the first name).' }, { status: 400 })
        }
        data.follow_up_template = t.name
        data.follow_up_template_language = t.language
      }
    }
    if (body.assign_method !== undefined || body.assign_user_id !== undefined) {
      const method = body.assign_method !== undefined ? body.assign_method : normalizeAssignMethod(before.assignMethod)
      if (typeof method !== 'string' || !(ASSIGN_METHODS as readonly string[]).includes(method)) {
        return NextResponse.json({ error: 'Choose Round robin, Least busy, Best closer, One person or Leave in the pool.' }, { status: 400 })
      }
      data.assign_method = method
      if (method === 'specific') {
        const userId = body.assign_user_id !== undefined ? body.assign_user_id : before.assignUserId
        // A person from THIS workspace who can reply; an id from the request is never enough.
        if (typeof userId !== 'string' || !(await isAssignableMember(ctx.accountId, userId))) {
          return NextResponse.json({ error: 'Choose a team member of this workspace who can reply to customers.' }, { status: 400 })
        }
        data.assign_user_id = userId
      } else {
        data.assign_user_id = null
      }
    }
    // "Decisions when stuck": every field is copied one by one after validation.
    const decisionsBefore = await readDecisionSettings(ctx.accountId)
    const dec = parseDecisionPatch(body, decisionsBefore)
    if (!dec.ok) return NextResponse.json({ error: dec.error }, { status: 400 })
    Object.assign(data, dec.data)
    if (Object.keys(data).length === 0) return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 })

    await prisma.leadAgentSettings.upsert({
      where: { account_id: ctx.accountId },
      create: { account_id: ctx.accountId, ...data, updated_by: ctx.userId },
      update: { ...data, updated_by: ctx.userId },
    })
    const after = await getAgentSettings(ctx.accountId)
    const decisionsAfter = await readDecisionSettings(ctx.accountId)
    await auditConfigChange(auditCtx(req, ctx), 'config.lead_settings_changed', {
      area: 'lead_agent',
      before: { mode: before.mode, daily_cap: before.dailyCap, template: before.template, assign_method: before.assignMethod, assign_user_id: before.assignUserId, ...decisionsFlat(decisionsBefore) },
      after: { mode: after.mode, daily_cap: after.dailyCap, template: after.template, assign_method: after.assignMethod, assign_user_id: after.assignUserId, ...decisionsFlat(decisionsAfter) },
      meta: { mode: after.mode },
    })
    return NextResponse.json({ mode: after.mode, daily_cap: after.dailyCap, template: after.template, template_language: after.templateLanguage, assign_method: after.assignMethod, assign_user_id: after.assignUserId, decisions: decisionsView(decisionsAfter) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** The screen's names for the decision settings. */
function decisionsView(d: DecisionSettings) {
  return {
    decisions_enabled: d.enabled,
    ask_new_chat_leads: d.askNewChatLeads,
    ask_assign_when_unsure: d.askAssignWhenUnsure,
    ask_unknown_answers: d.askUnknownAnswers,
    escalate_after_minutes: d.escalateAfterMinutes,
    default_after_minutes: d.defaultAfterMinutes,
    batch_minutes: d.batchMinutes,
    handover_customer_message: d.handoverCustomerMessage,
  }
}

/** The same, under a prefix, for the audit entry's before/after. */
function decisionsFlat(d: DecisionSettings): Record<string, unknown> {
  return Object.fromEntries(Object.entries(decisionsView(d)).map(([k, v]) => [`decisions.${k}`, v]))
}
