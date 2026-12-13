import { NextRequest, NextResponse } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { isUuid } from '@/lib/uuid'
import { activeBranch, leadBranch, setLeadsBranch } from '@/lib/branches/store'

/**
 * GET /api/leads/[id]/branch — the lead's own branch, its number's, and the
 * one it is counted under (supervisor and above).
 * PUT { branch_id: uuid | null } — a supervisor's own choice for this lead;
 * null = use the number's branch (its current active one, or none).
 */
async function load(accountId: string, id: string) {
  if (!isUuid(id)) return null
  return leadBranch(accountId, id)
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    const b = await load(ctx.accountId, id)
    if (!b) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
    return NextResponse.json({ branch_id: b.own, number_branch_id: b.fromNumber, counted_branch_id: b.counted, has_number: b.hasNumber })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] lead branch load failed:', err)
      return NextResponse.json({ error: 'Could not load the branch right now.' }, { status: 500 })
    }
    return res
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    const body = (await req.json().catch(() => null)) as { branch_id?: unknown } | null
    if (!body || !('branch_id' in body)) return NextResponse.json({ error: 'Choose a branch, or none.' }, { status: 400 })
    if (!(await load(ctx.accountId, id))) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
    let branchId: string | null = null
    if (body.branch_id !== null) {
      const b = await activeBranch(ctx.accountId, body.branch_id)
      if (!b) return NextResponse.json({ error: 'That branch is not available.' }, { status: 400 })
      branchId = b.id
    }
    const rows = await setLeadsBranch(ctx.accountId, [id], branchId)
    // Nothing came back: the lead was already in that branch (not a change, so no audit line).
    if (rows.length === 0) return NextResponse.json({ ok: true, changed: false })
    await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'lead', id }, meta: { fields: ['branch_id'], previous: rows[0].previous } })
    return NextResponse.json({ ok: true, changed: true })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] lead branch failed:', err)
      return NextResponse.json({ error: 'Could not save the branch right now.' }, { status: 500 })
    }
    return res
  }
}
