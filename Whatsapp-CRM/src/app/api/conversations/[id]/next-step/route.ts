import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadNextStep, nextStepSettingsFor } from '@/lib/ai/next-step-store'
import { nextStepView } from '@/lib/ai/next-step'

/**
 * GET /api/conversations/[id]/next-step
 *
 * The suggested next step for this chat (S6), already checked in code.
 * Read-only. The conversation must be this workspace's, and an agent's own.
 */

export const dynamic = 'force-dynamic'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('viewer')
    const { id } = await params
    const conversation = await ctx.db.conversation.findFirst({
      where: {
        id,
        account_id: ctx.accountId,
        ...(ctx.role === 'agent' ? { assigned_agent_id: ctx.userId } : {}),
      },
      select: { id: true },
    })
    if (!conversation) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const settings = await nextStepSettingsFor(ctx.accountId)
    const step = settings.mode === 'off' ? null : await loadNextStep(ctx.accountId, conversation.id)
    return NextResponse.json({ mode: settings.mode, step: nextStepView(step) })
  } catch (err) {
    return toErrorResponse(err)
  }
}
