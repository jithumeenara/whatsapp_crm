import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { audit, auditCtx } from '@/lib/audit'
import { isUuid } from '@/lib/uuid'
import { cleanBranchName } from '@/lib/branches/store'

/**
 * PATCH /api/branches/[id] { name?, is_active? } — admin and above.
 * A branch is never deleted: switching it off sends its numbers' and
 * leads' figures to "Unassigned" in the Branch report.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'Branch not found.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { name?: unknown; is_active?: unknown } | null
    if (!body) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })
    const data: { name?: string; is_active?: boolean } = {}
    if ('name' in body) {
      const name = cleanBranchName(body.name)
      if (!name) return NextResponse.json({ error: 'Give the branch a name of 1 to 80 characters.' }, { status: 400 })
      data.name = name
    }
    if ('is_active' in body) {
      if (typeof body.is_active !== 'boolean') return NextResponse.json({ error: 'Choose on or off.' }, { status: 400 })
      data.is_active = body.is_active
    }
    if (Object.keys(data).length === 0) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })

    const found = await prisma.branch.findFirst({ where: { id, account_id: ctx.accountId }, select: { id: true } })
    if (!found) return NextResponse.json({ error: 'Branch not found.' }, { status: 404 })
    if (data.name) {
      const same = await prisma.branch.findFirst({ where: { account_id: ctx.accountId, name: { equals: data.name, mode: 'insensitive' }, NOT: { id } }, select: { id: true } })
      if (same) return NextResponse.json({ error: 'A branch with that name already exists.' }, { status: 409 })
    }
    try {
      const { count } = await prisma.branch.updateMany({ where: { id, account_id: ctx.accountId }, data })
      if (count === 0) return NextResponse.json({ error: 'Branch not found.' }, { status: 404 })
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') return NextResponse.json({ error: 'A branch with that name already exists.' }, { status: 409 })
      throw err
    }
    const branch = await prisma.branch.findFirst({ where: { id, account_id: ctx.accountId }, select: { id: true, name: true, is_active: true } })
    await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'branch', id, label: branch?.name ?? null }, meta: { fields: Object.keys(data) } })
    return NextResponse.json({ branch })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) {
      console.error('[branches] update failed:', err)
      return NextResponse.json({ error: 'Could not save the branch right now.' }, { status: 500 })
    }
    return res
  }
}
