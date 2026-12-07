import { NextRequest, NextResponse } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { hasMinRole } from '@/lib/auth/roles'
import { decisionView } from '@/lib/lead-agent/decisions/api'
import { isUuid, listOpen } from '@/lib/lead-agent/decisions/store'

/**
 * GET /api/lead-agent/decisions[?lead_id=<id>]
 * The questions the Lead AI agent is waiting on (pending or snoozed) in the caller's own workspace.
 * Owners and admins see all of them; a supervisor sees only those escalated to supervisors.
 * Agents and viewers get nothing: these questions are for the people who decide.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/leads')
    const leadId = req.nextUrl.searchParams.get('lead_id')
    if (leadId !== null && !isUuid(leadId)) return NextResponse.json({ error: 'That lead id is not valid.' }, { status: 400 })
    const rows = await listOpen(ctx.accountId, { ...(leadId ? { leadId } : {}), limit: 50 })
    const visible = hasMinRole(ctx.role, 'admin') ? rows : rows.filter((r) => r.level === 'supervisor')
    return NextResponse.json({ items: visible.map((r) => decisionView(r, ctx.role)) })
  } catch (err) {
    return toErrorResponse(err)
  }
}
