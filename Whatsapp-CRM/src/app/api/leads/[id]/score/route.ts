import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { canViewAllLeads } from '@/lib/auth/roles'
import { getAgentSettings } from '@/lib/lead-agent/store'
import { normalizeMode } from '@/lib/lead-agent/modes'
import { businessTimezone } from '@/lib/ai/human-date'
import { livePoints } from '@/lib/leads/lead-points-store'
import { hourText, loadUsualHour } from '@/lib/lead-agent/reply-hour'
import { customerClock, theirTimeText } from '@/lib/lead-agent/customer-clock'

/**
 * GET /api/leads/[id]/score
 *
 * Lead AI step 2: this lead's 0-100 score, the reasons behind it, which way
 * it moved in a week, and whether the customer is going quiet. Read-only,
 * computed fresh. Only while the workspace's Lead AI is on (otherwise
 * { score: null }). The lead must be this workspace's; an agent may not
 * read a lead that belongs to somebody else. Step 6e adds usual_hour
 * ("Usually writes around 7 pm") when the customer has a clear habit; step 6d
 * adds their_time ("Their time now: 5:30 pm (UAE)") for a customer abroad.
 */

export const dynamic = 'force-dynamic'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const ctx = await requireRole('viewer')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })

    const lead = await prisma.lead.findFirst({ where: { id, account_id: ctx.accountId }, select: { assigned_to: true, is_hidden: true, contact_id: true } })
    // A lead hidden from agents stays hidden here too.
    if (!lead || (lead.is_hidden && !canViewAllLeads(ctx.role))) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
    if (!canViewAllLeads(ctx.role) && lead.assigned_to && lead.assigned_to !== ctx.userId) {
      return NextResponse.json({ error: 'This lead belongs to somebody else.' }, { status: 403 })
    }

    const settings = await getAgentSettings(ctx.accountId)
    if (normalizeMode(settings.mode) === 'off') return NextResponse.json({ score: null })

    const now = new Date()
    const tz = await businessTimezone(ctx.accountId)
    const score = await livePoints(ctx.accountId, id, now, tz)
    const [usual, contact] = score && lead.contact_id
      ? await Promise.all([
          loadUsualHour(ctx.accountId, lead.contact_id, tz, now),
          prisma.contact.findFirst({ where: { id: lead.contact_id, account_id: ctx.accountId }, select: { phone: true } }).catch(() => null),
        ])
      : [null, null]
    const clock = contact ? customerClock(contact.phone, tz, now) : null
    return NextResponse.json({
      score,
      usual_hour: usual ? `Usually writes ${hourText(usual.hour)}` : null,
      their_time: clock ? theirTimeText(clock, now) : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
