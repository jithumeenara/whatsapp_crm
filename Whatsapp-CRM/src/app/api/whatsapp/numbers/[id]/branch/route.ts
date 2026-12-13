import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { isUuid } from '@/lib/uuid'
import { activeBranch, setNumberBranch } from '@/lib/branches/store'

/**
 * PUT /api/whatsapp/numbers/[id]/branch { branch_id: uuid | null } — admin and
 * above. Leads that come in on this number count for that branch in the
 * Branch report. The branch and the number must both be this business's.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'Number not found.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { branch_id?: unknown } | null
    if (!body || !('branch_id' in body)) return NextResponse.json({ error: 'Choose a branch, or none.' }, { status: 400 })
    let branchId: string | null = null
    if (body.branch_id !== null) {
      const b = await activeBranch(ctx.accountId, body.branch_id)
      if (!b) return NextResponse.json({ error: 'That branch is not available.' }, { status: 400 })
      branchId = b.id
    }
    if ((await setNumberBranch(ctx.accountId, id, branchId)) === 0) return NextResponse.json({ error: 'Number not found.' }, { status: 404 })
    await auditConfigChange(auditCtx(req, ctx), 'config.whatsapp_changed', { area: 'whatsapp_number_branch', fields: ['branch_id'], target: { type: 'whatsapp_config', id } })
    return NextResponse.json({ branch_id: branchId })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] number branch failed:', err)
      return NextResponse.json({ error: 'Could not save the branch right now.' }, { status: 500 })
    }
    return res
  }
}
