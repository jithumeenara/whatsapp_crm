import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { customerHoursFor, setCustomerHours } from '@/lib/ai/customer-hours-store'
import { customerHoursState } from '@/lib/ai/customer-hours'
import { parseWorkingHours, validateWorkingHours } from '@/lib/agents/working-hours'
import { loadCompanyProfile } from '@/lib/ai/company-profile'
/**
 * GET / PUT /api/ai-config/customer-hours   { hours: WorkingHours | null }
 *
 * When the business sees customers — OP timings, showroom or class hours
 * (conversation-intelligence plan, S6; lib/ai/customer-hours.ts). The
 * assistant is told whether it is open now and never agrees to a visit
 * outside them. Same shape and checks as a member's rota. Admin only.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [hours, ai, profile] = await Promise.all([
    customerHoursFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
    loadCompanyProfile(accountId).catch(() => null),
  ])
  const state = customerHoursState(hours)
  return {
    hours,
    now: state ? { open: state.open, next: state.next, summary: state.summary } : null,
    accountTimezone: profile?.timezone?.trim() || null,
    ready: Boolean(ai),
  }
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const text = await req.text().catch(() => '')
    if (text.length > 8000) return NextResponse.json({ error: 'These hours are too long to store.' }, { status: 413 })
    let body: { hours?: unknown } | null = null
    try {
      body = JSON.parse(text) as { hours?: unknown }
    } catch {
      body = null
    }
    if (!body || typeof body !== 'object' || !('hours' in body)) {
      return NextResponse.json({ error: 'Send the hours, or null to clear them.' }, { status: 400 })
    }
    let hours = null
    if (body.hours !== null) {
      const problem = validateWorkingHours(body.hours)
      if (problem) return NextResponse.json({ error: problem }, { status: 400 })
      // Field by field: only the timezone and the seven days are kept.
      hours = parseWorkingHours(body.hours)
    }
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setCustomerHours(ctx.accountId, hours))) {
      return NextResponse.json({ error: 'This server needs an update before hours can be saved (migration 238).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_customer_hours', fields: ['hours'], meta: { set: Boolean(hours) } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
