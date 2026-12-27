import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { canViewAllLeads } from '@/lib/auth/roles'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { agentLeadScope } from '@/lib/lead-agent/scope'
import { clearFakeFlag } from '@/lib/lead-agent/fake-lead'

/**
 * PATCH /api/lead-agent/fake/[leadId]  { action: 'not_fake' }   (Lead AI step 7b)
 *
 * A person says a lead flagged "May be fake" is real. The flag is cleared
 * for good and Lead AI works the lead again. Agents may do it on leads that
 * are theirs or in the pool (and whose chat is not a colleague's);
 * supervisors and above on any lead of the account. Twice is once.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ leadId: string }> }) {
  try {
    const ctx = await requireRole('agent')
    assertPageAccess(ctx, '/leads')
    const { leadId } = await params
    if (!UUID.test(leadId)) return NextResponse.json({ error: 'That lead was not found.' }, { status: 404 })
    const rl = checkRateLimit(`lead-agent-fake:${ctx.userId}`, { limit: 30, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as { action?: unknown } | null
    if (body?.action !== 'not_fake') return NextResponse.json({ error: 'The only change is "Not fake".' }, { status: 400 })

    const scope = canViewAllLeads(ctx.role) ? {} : agentLeadScope(ctx.userId)
    const lead = await prisma.lead.findFirst({ where: { id: leadId, account_id: ctx.accountId, ...scope }, select: { id: true } })
    if (!lead) return NextResponse.json({ error: 'That lead was not found.' }, { status: 404 })

    const cleared = await clearFakeFlag(ctx.accountId, leadId, ctx.userId, new Date())
    if (cleared) {
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'lead', id: leadId },
        meta: { op: 'lead_not_fake' },
      })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
