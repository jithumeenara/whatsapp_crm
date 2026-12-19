import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { listLockedRefs, unlockRef } from '@/lib/data-store/confirmation-lockout'
import { refFromInput } from '@/lib/data-store/confirmation-lookup'

/**
 * References locked out of the public "find your confirmation" page after
 * too many wrong last-four-digit tries. Owner and admin only: unlocking
 * lets guessing start again for that reference, so it is a decision for
 * someone who can check the customer is who they say they are.
 */

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findTable(accountId: string, id: string) {
  if (!UUID.test(id)) return null
  return prisma.dataTable.findFirst({ where: { id, account_id: accountId }, select: { id: true } })
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    const table = await findTable(ctx.accountId, id)
    if (!table) return NextResponse.json({ error: 'Table not found.' }, { status: 404 })
    return NextResponse.json({ locked: await listLockedRefs(table.id) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    const table = await findTable(ctx.accountId, id)
    if (!table) return NextResponse.json({ error: 'Table not found.' }, { status: 404 })

    const body = (await req.json().catch(() => null)) as { ref?: unknown } | null
    const typed = body && typeof body === 'object' && typeof body.ref === 'string' ? body.ref.trim() : ''
    if (typed.length < 1 || typed.length > 40) {
      return NextResponse.json({ error: 'Send the reference to unlock (up to 40 characters).' }, { status: 400 })
    }
    // The stored form ("XXXX-XXXX-XXXX") when it was typed loosely, as the public page forgives; else exactly as sent.
    const ref = refFromInput(typed) ?? typed

    const removed = await unlockRef(table.id, ref)
    if (removed) {
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'data_table', id: table.id },
        meta: { what: 'confirmation lookup unlocked', ref },
      })
    }
    return NextResponse.json({ ok: true, unlocked: removed })
  } catch (err) {
    return toErrorResponse(err)
  }
}
