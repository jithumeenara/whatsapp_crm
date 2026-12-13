import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { hasMinRole } from '@/lib/auth/roles'
import { prisma } from '@/lib/db'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { cleanBranchName, listBranches, MAX_BRANCHES, numberBranches } from '@/lib/branches/store'

export const dynamic = 'force-dynamic'

/**
 * GET  /api/branches — the business's branches (supervisor and above, for
 *      the lead page picker); admins and above also get each WhatsApp
 *      number's branch for Settings.
 * POST /api/branches { name } — admin and above. Names are unique per
 *      business, capitals ignored.
 */
export async function GET() {
  try {
    const ctx = await requireRole('supervisor')
    const branches = await listBranches(ctx.accountId)
    const numbers = hasMinRole(ctx.role, 'admin') ? await numberBranches(ctx.accountId) : []
    return NextResponse.json({ branches, numbers })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] list failed:', err)
      return NextResponse.json({ error: 'Could not load the branches right now.' }, { status: 500 })
    }
    return res
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRole('admin')
    const limit = checkRateLimit(`branches:${ctx.userId}`, { limit: 30, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)
    const body = (await req.json().catch(() => null)) as { name?: unknown } | null
    const name = cleanBranchName(body?.name)
    if (!name) return NextResponse.json({ error: 'Give the branch a name of 1 to 80 characters.' }, { status: 400 })
    const all = await listBranches(ctx.accountId)
    if (all.length >= MAX_BRANCHES) return NextResponse.json({ error: `You can have up to ${MAX_BRANCHES} branches.` }, { status: 400 })
    if (all.some((b) => b.name.toLowerCase() === name.toLowerCase())) return NextResponse.json({ error: 'A branch with that name already exists.' }, { status: 409 })
    try {
      const branch = await prisma.branch.create({ data: { account_id: ctx.accountId, name }, select: { id: true, name: true, is_active: true } })
      await audit(auditCtx(req, ctx), { action: 'record.created', target: { type: 'branch', id: branch.id, label: name } })
      return NextResponse.json({ branch }, { status: 201 })
    } catch (err) {
      // The unique index closes the race between two saves.
      if ((err as { code?: string })?.code === 'P2002') return NextResponse.json({ error: 'A branch with that name already exists.' }, { status: 409 })
      throw err
    }
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] create failed:', err)
      return NextResponse.json({ error: 'Could not save the branch right now.' }, { status: 500 })
    }
    return res
  }
}
