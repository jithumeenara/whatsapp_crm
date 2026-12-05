import { NextResponse } from 'next/server'
import { automationsMember } from '@/lib/automations/access'
import { prisma } from '@/lib/db'
import { gateStats } from '@/lib/meta/follow-gate'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Follow gate numbers for one automation: shown → tapped → followed → delivered → opened. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const member = await automationsMember('viewer')
  if (!member.ok) return member.res
  const { userId, accountId } = member.ctx
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  try {
    const own = await prisma.automation.findFirst({ where: { id, user_id: userId, account_id: accountId }, select: { id: true } })
    if (!own) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const stats = await gateStats(accountId, id)
    return NextResponse.json({ stats })
  } catch (err) {
    console.error('[GET /api/automations/[id]/gate-stats]', err)
    return NextResponse.json({ error: 'Could not load the numbers.' }, { status: 500 })
  }
}
