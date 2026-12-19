import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadStage, temperatureSettingsFor } from '@/lib/ai/temperature-store'

/**
 * GET /api/conversations/[id]/stage
 *
 * The lead-temperature reading of this chat (S5): stage, why, and the
 * customer's own words. Read-only. The conversation must be this
 * workspace's, and an agent's own. Which lead it moved stays server-side.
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

    const settings = await temperatureSettingsFor(ctx.accountId)
    const r = settings.mode === 'off' ? null : await loadStage(ctx.accountId, conversation.id)
    return NextResponse.json({
      mode: settings.mode,
      reading: r ? { stage: r.stage, reason: r.reason, evidence: r.evidence, proposed: r.proposed, at: r.at } : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
