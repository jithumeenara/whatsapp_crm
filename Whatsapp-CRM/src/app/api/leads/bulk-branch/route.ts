import { NextResponse, type NextRequest } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { isUuid } from '@/lib/uuid'
import { activeBranch } from '@/lib/branches/store'

/**
 * POST /api/leads/bulk-branch  { ids, branch_id: uuid | null }
 *
 * A supervisor's own branch for the selected leads (null = follow the
 * number again). Supervisors and above only; the branch must be an active
 * branch of this business and every lead is looked up with this
 * business's account id, so another business's lead is never touched.
 */
const MAX_IDS = 200
const LIMIT = { limit: 20, windowMs: 60_000 }

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/leads')
    const rl = checkRateLimit(`leads-bulk-branch:${ctx.userId}`, LIMIT)
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as { ids?: unknown; branch_id?: unknown } | null
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === 'string'))] : []
    if (ids.length === 0) return NextResponse.json({ error: 'Select at least one lead.' }, { status: 400 })
    if (ids.length > MAX_IDS) return NextResponse.json({ error: `Select at most ${MAX_IDS} leads at a time.` }, { status: 400 })
    if (!ids.every((id) => isUuid(id))) return NextResponse.json({ error: 'Some of the selected leads are not valid.' }, { status: 400 })
    if (!body || !('branch_id' in body)) return NextResponse.json({ error: 'Choose a branch, or none.' }, { status: 400 })
    let branchId: string | null = null
    if (body.branch_id !== null) {
      const b = await activeBranch(ctx.accountId, body.branch_id)
      if (!b) return NextResponse.json({ error: 'That branch is not available.' }, { status: 400 })
      branchId = b.id
    }

    const updated = await prisma.$executeRaw`
      UPDATE leads SET branch_id = ${branchId}::uuid
      WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`
    await audit(auditCtx(req, ctx), {
      action: 'record.bulk_updated',
      target: { type: 'branch', id: branchId },
      meta: { op: branchId ? 'branch_set' : 'branch_cleared', leads: ids.length, changed: updated },
    })
    return NextResponse.json({ updated, skipped: ids.length - updated })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[leads] bulk branch failed:', err)
      return NextResponse.json({ error: 'Could not set the branch right now.' }, { status: 500 })
    }
    return res
  }
}
