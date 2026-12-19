import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadMemory, memorySettingsFor } from '@/lib/ai/conversation-memory-store'

/**
 * GET /api/conversations/[id]/memory
 *
 * What the assistant has noted about this chat (conversation-intelligence
 * plan, S2) — so the team can check it in "observe" before it is used in
 * replies. Read-only. The conversation must be this workspace's, and an
 * agent's own.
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

    const [settings, stored] = await Promise.all([memorySettingsFor(ctx.accountId), loadMemory(ctx.accountId, conversation.id)])
    return NextResponse.json({
      mode: settings.mode,
      memory: stored?.memory ?? null,
      updated_at: stored?.updatedAt ? stored.updatedAt.toISOString() : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
