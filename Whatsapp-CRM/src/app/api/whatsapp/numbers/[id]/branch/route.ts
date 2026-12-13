import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { isUuid } from '@/lib/uuid'
import { activeBranch, countEarlierLeads, setNumberBranch } from '@/lib/branches/store'

/**
 * GET — how many earlier leads giving this number its FIRST branch would place in
 * it (0 once it has had a branch), for the confirm before the first assignment.
 *
 * PUT /api/whatsapp/numbers/[id]/branch { branch_id: uuid | null } — admin and
 * above. Leads that come in on this number count for that branch in the
 * Branch report. The branch and the number must both be this business's.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'Number not found.' }, { status: 404 })
    return NextResponse.json({ earlier_leads: await countEarlierLeads(ctx.accountId, id) })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] number branch count failed:', err)
      return NextResponse.json({ error: 'Could not count the earlier leads right now.' }, { status: 500 })
    }
    return res
  }
}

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
    const done = await setNumberBranch(ctx.accountId, id, branchId)
    if (done.numbers === 0) return NextResponse.json({ error: 'Number not found, or that branch is not available.' }, { status: 404 })
    await auditConfigChange(auditCtx(req, ctx), 'config.whatsapp_changed', {
      area: 'whatsapp_number_branch', fields: ['branch_id'], target: { type: 'whatsapp_config', id },
      // The branch it had, how many earlier leads were stamped, and the first 200 of them.
      meta: { previous: done.previous, stamped: done.stamped, ids: done.ids.slice(0, 200) },
    })
    return NextResponse.json({ branch_id: branchId, stamped: done.stamped })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] number branch failed:', err)
      return NextResponse.json({ error: 'Could not save the branch right now.' }, { status: 500 })
    }
    return res
  }
}
