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
const VISIBLE_ACTIONS = ['qualify', 'assign', 'follow_up', 'nudge', 'draft_message', 'send_message', 'next_action', 'payment_link', 'mark_won']

function paymentView(p: Record<string, unknown>) {
  const src = (p.source ?? {}) as { type?: unknown; label?: unknown; line?: unknown }
  return {
    amount: typeof p.amount === 'number' && Number.isFinite(p.amount) && p.amount > 0 ? p.amount : null,
    description: typeof p.description === 'string' ? p.description.slice(0, 80) : '',
    source: src.type === 'catalog' || src.type === 'knowledge' ? src.type : null,
    source_label: typeof src.label === 'string' ? src.label.slice(0, 120) : '',
    source_line: typeof src.line === 'string' ? src.line.slice(0, 160) : '',
    // Step 7d-3: the customer paid this link.
    ...(p.paid === true ? { paid: true } : {}),
  }
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRole('agent')
    assertPageAccess(ctx, '/leads')
    const settings = await getAgentSettings(ctx.accountId)
    if (settings.mode === 'off') return NextResponse.json({ mode: 'off', items: [] })

    const leadId = req.nextUrl.searchParams.get('lead_id')
    if (leadId !== null && !UUID.test(leadId)) return NextResponse.json({ error: 'That lead id is not valid.' }, { status: 400 })

    const leadScope = canViewAllLeads(ctx.role) ? {} : agentLeadScope(ctx.userId)
    // Step 7a: win-back drafts are on lost leads, often older than the 500 most recently updated ones below.
    // In the drafts view they are found by the draft first, then checked against the same lead scope.
    const winBackTitles = new Map<string, string>()
    if (!leadId) {
      const wb = await prisma.leadAgentAction.findMany({
        where: { account_id: ctx.accountId, action: 'draft_message', status: 'draft', payload: { path: ['win_back_offer_id'], string_contains: '-' } },
        orderBy: { created_at: 'desc' },
        take: 50,
        select: { lead_id: true },
      })
      const ids = [...new Set(wb.map((r) => r.lead_id).filter((x): x is string => typeof x === 'string'))]
      if (ids.length) {
        const leads = await prisma.lead.findMany({ where: { account_id: ctx.accountId, id: { in: ids }, ...leadScope }, select: { id: true, title: true }, take: 50 })
        for (const l of leads) winBackTitles.set(l.id, l.title)
      }
    }
    const visible = await prisma.lead.findMany({
      where: { account_id: ctx.accountId, ...(leadId ? { id: leadId } : {}), ...leadScope },
      select: { id: true, title: true, converted_at: true },
      take: leadId ? 1 : 500,
      orderBy: { updated_at: 'desc' },
    })
    const titles = new Map([...winBackTitles, ...visible.map((l) => [l.id, l.title] as [string, string])])
    // Step 7d-3: a lead already won another way needs no "Mark won".
    const wonLeads = new Set(visible.filter((l) => l.converted_at).map((l) => l.id))
    if (titles.size === 0) return NextResponse.json({ mode: settings.mode, items: [] })

    const rows = await prisma.leadAgentAction.findMany({
      where: {
        account_id: ctx.accountId,
        lead_id: { in: [...titles.keys()] },
        action: { in: VISIBLE_ACTIONS },
        ...(leadId ? {} : { status: 'draft', action: { in: ['draft_message', 'payment_link'] } }),
      },
      orderBy: { created_at: 'desc' },
      take: leadId ? 30 : 100,
      select: { id: true, lead_id: true, action: true, status: true, reason: true, payload: true, created_at: true },
    })
    // Step 7b: on one lead's card, "May be fake" and why (only when flagged). A failure only loses the note.
    let fake: string[] | null = null
    if (leadId && titles.has(leadId)) {
      try {
        const f = await prisma.leadFakeFlag.findFirst({ where: { lead_id: leadId, account_id: ctx.accountId, flagged_at: { not: null } }, select: { reasons: true } })
        fake = f ? f.reasons : null
      } catch (err) {
        console.error('[lead-agent] fake flag read failed:', err instanceof Error ? err.message : err)
      }
    }
    return NextResponse.json({
      mode: settings.mode,
      ...(fake ? { fake } : {}),
      items: rows.map((r) => {
        const p = (r.payload ?? {}) as Record<string, unknown>
        return {
          id: r.id,
          lead_id: r.lead_id,
          lead_title: r.lead_id ? titles.get(r.lead_id) ?? null : null,
          action: r.action,
          status: r.action === 'mark_won' && r.status === 'suggested' && r.lead_id && wonLeads.has(r.lead_id) ? 'done' : r.status,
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
          // Step 7d-1: the draft lists free times from the business's calendar.
          ...(Array.isArray(p.booking_slots) && p.booking_slots.length > 0 ? { booking_times: true } : {}),
          ...(p.booking_reply === true ? { booking_reply: true } : {}),
          // Step 7a: a win-back message for a lost lead, and the reason it was lost for (only when it is one).
          ...(typeof p.win_back_offer_id === 'string' ? { win_back: typeof p.win_back_reason === 'string' ? p.win_back_reason.slice(0, 60) : '' } : {}),
          // Step 7d-2: a payment link to check: the amount, what for, and where the amount came from.
          ...(r.action === 'payment_link' ? { payment: paymentView(p) } : {}),
          created_at: r.created_at.toISOString(),
        }
      }),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
