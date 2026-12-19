import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { latestNextStep, nextStepSettingsFor } from '@/lib/ai/next-step-store'
import { nextStepView } from '@/lib/ai/next-step'

/**
 * GET /api/leads/[id]/next-step
 *
 * The newest suggested next step (S6) from this lead's customer's chats.
 * Read-only. The lead must be this workspace's; an agent only sees
 * suggestions from chats assigned to them (same scope as the AI reading).
 */

export const dynamic = 'force-dynamic'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const ctx = await requireRole('viewer')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    const lead = await prisma.lead.findFirst({ where: { id, account_id: ctx.accountId }, select: { contact_id: true } })
    if (!lead) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })

    const settings = await nextStepSettingsFor(ctx.accountId)
    if (settings.mode === 'off' || !lead.contact_id) return NextResponse.json({ mode: settings.mode, step: null })

    const conversations = await prisma.conversation.findMany({
      where: {
        contact_id: lead.contact_id,
        account_id: ctx.accountId,
        ...(ctx.role === 'agent' ? { assigned_agent_id: ctx.userId } : {}),
      },
      select: { id: true },
      take: 50,
    })
    const found = await latestNextStep(ctx.accountId, conversations.map((c) => c.id))
    return NextResponse.json({ mode: settings.mode, step: nextStepView(found?.step ?? null) })
  } catch (err) {
    return toErrorResponse(err)
  }
}
