import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { latestStage, temperatureSettingsFor } from '@/lib/ai/temperature-store'

/**
 * GET /api/leads/[id]/ai-reading
 *
 * The newest lead-temperature reading (S5) from this lead's customer's
 * chats: stage, why, and the customer's own words. Read-only. The lead
 * must be this workspace's; an agent only sees readings from chats
 * assigned to them (same scope as the lead summary).
 */

export const dynamic = 'force-dynamic'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const ctx = await requireRole('viewer')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    const lead = await prisma.lead.findFirst({ where: { id, account_id: ctx.accountId }, select: { contact_id: true } })
    if (!lead) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })

    const settings = await temperatureSettingsFor(ctx.accountId)
    if (settings.mode === 'off' || !lead.contact_id) return NextResponse.json({ mode: settings.mode, reading: null })

    const conversations = await prisma.conversation.findMany({
      where: {
        contact_id: lead.contact_id,
        account_id: ctx.accountId,
        ...(ctx.role === 'agent' ? { assigned_agent_id: ctx.userId } : {}),
      },
      select: { id: true },
      take: 50,
    })
    const found = await latestStage(ctx.accountId, conversations.map((c) => c.id))
    const r = found?.reading
    return NextResponse.json({
      mode: settings.mode,
      reading: r ? { stage: r.stage, reason: r.reason, evidence: r.evidence, proposed: r.proposed, at: r.at } : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
