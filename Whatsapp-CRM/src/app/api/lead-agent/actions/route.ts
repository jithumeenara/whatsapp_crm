import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { canViewAllLeads } from '@/lib/auth/roles'
import { getAgentSettings } from '@/lib/lead-agent/store'
import { agentLeadScope } from '@/lib/lead-agent/scope'

/**
 * GET /api/lead-agent/actions
 *   ?lead_id=<id>      the agent's recent proposals and actions on one lead
 *   ?status=draft      message drafts waiting for approval (default view)
 *
 * Agents see only leads that are theirs or still in the pool, and never one
 * whose chat is assigned to a colleague (the Inbox would not show it);
 * supervisors and above see all. Returns nothing while the agent is off.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VISIBLE_ACTIONS = ['qualify', 'assign', 'follow_up', 'nudge', 'draft_message', 'send_message', 'next_action']

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRole('agent')
    assertPageAccess(ctx, '/leads')
    const settings = await getAgentSettings(ctx.accountId)
    if (settings.mode === 'off') return NextResponse.json({ mode: 'off', items: [] })

    const leadId = req.nextUrl.searchParams.get('lead_id')
    if (leadId !== null && !UUID.test(leadId)) return NextResponse.json({ error: 'That lead id is not valid.' }, { status: 400 })

    const leadScope = canViewAllLeads(ctx.role) ? {} : agentLeadScope(ctx.userId)
    const visible = await prisma.lead.findMany({
      where: { account_id: ctx.accountId, ...(leadId ? { id: leadId } : {}), ...leadScope },
      select: { id: true, title: true },
      take: leadId ? 1 : 500,
      orderBy: { updated_at: 'desc' },
    })
    const titles = new Map(visible.map((l) => [l.id, l.title]))
    if (titles.size === 0) return NextResponse.json({ mode: settings.mode, items: [] })

    const rows = await prisma.leadAgentAction.findMany({
      where: {
        account_id: ctx.accountId,
        lead_id: { in: [...titles.keys()] },
        action: { in: VISIBLE_ACTIONS },
        ...(leadId ? {} : { status: 'draft', action: 'draft_message' }),
      },
      orderBy: { created_at: 'desc' },
      take: leadId ? 30 : 100,
      select: { id: true, lead_id: true, action: true, status: true, reason: true, payload: true, created_at: true },
    })
    return NextResponse.json({
      mode: settings.mode,
      items: rows.map((r) => {
        const p = (r.payload ?? {}) as Record<string, unknown>
        return {
          id: r.id,
          lead_id: r.lead_id,
          lead_title: r.lead_id ? titles.get(r.lead_id) ?? null : null,
          action: r.action,
          status: r.status,
          reason: r.reason,
          // Only the fields the screen shows.
          text: typeof p.text === 'string' ? p.text : null,
          score: typeof p.score === 'string' ? p.score : null,
          step: typeof p.step === 'string' ? p.step : null,
          held: typeof p.held === 'string' ? p.held : null,
          // 'template' = outside 24 hours: the approved template is sent as shown, and cannot be edited.
          kind: p.kind === 'template' ? 'template' : p.kind === 'text' ? 'text' : null,
          template: typeof p.template === 'string' ? p.template : null,
          // Step 6c: written in the style of replies that won this many sales (only when it was).
          ...(typeof p.style_won === 'number' && Number.isFinite(p.style_won) && p.style_won > 0 ? { style_won: Math.floor(p.style_won) } : {}),
          created_at: r.created_at.toISOString(),
        }
      }),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
