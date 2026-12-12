import { onConversationAssigned } from '@/lib/automations/assignment-trigger'
import { NextRequest, NextResponse } from 'next/server'
import { parseScoreInput } from '@/lib/leads/score-input'
import { onceSchemaPatch } from "@/lib/db/schema-patch"
import { withCallablePhones } from '@/lib/contacts/callable'
import { requireRoleOrApiKey, toErrorResponse } from '@/lib/auth/account'
import { canViewAllLeads } from '@/lib/auth/roles'
import { checkOwnedRefs } from '@/lib/leads/owned-refs'
import { prisma } from '@/lib/db'
import { emitToAccount } from '@/lib/socket'
import { reportConversion } from '@/lib/meta-ads/conversions'
import { audit, auditCtx } from '@/lib/audit'
import { parseFunnel, type FunnelStage } from '@/lib/reports/settings'
import { closeReasonLabels } from '@/lib/leads/close-reasons'
import { isLeadStatus } from '@/lib/leads/statuses'
import { findPerson, isPersonId } from '@/lib/contacts/people'

async function getLead(id: string, accountId: string) {
  return prisma.lead.findFirst({
    where: { id, account_id: accountId },
    include: {
      contact: { select: { id: true, name: true, phone: true, alternate_phone: true, avatar_url: true, gender: true, age: true, address: true } },
      // The person on the number this lead is for (migration 178), if any.
      person: { select: { id: true, name: true, relation: true, age: true, gender: true, address: true } },
      assignee: { select: { id: true, email: true, profile: { select: { full_name: true, avatar_url: true } } } },
      activities: {
        orderBy: { created_at: 'desc' },
        // 51, so the page can tell "this is all of it" from "this is
        // the most recent fifty" without a second count query. The
        // extra row is dropped before it is rendered.
        take: 51,
        // Who did it. Without this the timeline says "Status changed to
        // Follow-up" with nobody attached, which on a shared pool of
        // five agents is most of the question left unanswered.
        include: {
          user: { select: { id: true, email: true, profile: { select: { full_name: true } } } },
        },
      },
      follow_ups: { orderBy: { due_at: 'asc' } },
      tasks: { orderBy: { due_date: 'asc' } },
    },
  })
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, 'viewer')
    const { id } = await params

    // Also return adjacent lead IDs for prev/next navigation
    const fromTab = req.nextUrl.searchParams.get('from') ?? 'all'
    const lead = await getLead(id, ctx.accountId)
    if (!lead) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // Fetch prev/next IDs in same tab ordering
    const TAB_STATUS_MAP: Record<string, string | null> = {
      new_pool: 'new',
      call_not_connected: 'call_not_connected',
      visited: 'visited',
      appointment_fixed: 'appointment_fixed',
      follow_up: 'follow_up',
      closed: 'closed',
      all: null,
      mine: null,
    }

    const isPrivileged = canViewAllLeads(ctx.role)
    const tabStatus = TAB_STATUS_MAP[fromTab]
    const navWhere: Record<string, unknown> = { account_id: ctx.accountId }
    if (tabStatus !== undefined && tabStatus !== null) navWhere.status = tabStatus
    // Same exclusion the list applies, or Previous/Next would walk into
    // closed leads the list never showed.
    if (fromTab !== 'closed' && tabStatus === null) {
      navWhere.status = { not: 'closed' }
    }
    if (fromTab === 'new_pool') {
      // Same as the list: new enquiries and unclaimed call-backs.
      navWhere.status = { in: ['new', 'follow_up'] }
      navWhere.assigned_to = null
    } else if (fromTab === 'mine') {
      navWhere.assigned_to = ctx.userId
    } else if (fromTab === 'follow_up' && !isPrivileged) {
      navWhere.OR = [{ assigned_to: ctx.userId }, { assigned_to: null }]
    } else if (!isPrivileged && fromTab !== 'all') {
      navWhere.assigned_to = ctx.userId
    }

    const allIds = await prisma.lead.findMany({
      where: navWhere,
      orderBy: { created_at: 'desc' },
      select: { id: true },
    })
    const idx = allIds.findIndex((l) => l.id === id)
    const prevId = idx > 0 ? allIds[idx - 1].id : null
    const nextId = idx < allIds.length - 1 ? allIds[idx + 1].id : null

    return NextResponse.json(withCallablePhones({ lead, prevId, nextId }))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, 'agent')
    const { id } = await params
    const existing = await prisma.lead.findFirst({ where: { id, account_id: ctx.accountId } })
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const body = await req.json().catch(() => null)
    if (!body) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })

    const isPrivileged = canViewAllLeads(ctx.role)

    // Claim shorthand: assign this lead to the current user
    if (body.claim === true) {
      if (existing.assigned_to && existing.assigned_to !== ctx.userId && !isPrivileged) {
        return NextResponse.json({ error: 'Lead is already assigned to another agent' }, { status: 409 })
      }
      // The check above read the lead a moment ago. Two agents pressing
      // Claim together both passed it, both got "claimed", and the last
      // write silently won. The claim itself carries the condition, so
      // the database lets exactly one of them through.
      if (!isPrivileged) {
        const taken = await prisma.lead.updateMany({
          where: {
            id,
            account_id: ctx.accountId,
            OR: [{ assigned_to: null }, { assigned_to: ctx.userId }],
          },
          data: { assigned_to: ctx.userId, claimed_at: new Date() },
        })
        if (taken.count === 0) {
          return NextResponse.json({ error: 'Lead is already assigned to another agent' }, { status: 409 })
        }
      }
      const lead = await prisma.lead.update({
        where: { id },
        data: {
          assigned_to: ctx.userId,
          claimed_at: new Date(),
        },
        include: {
          contact: { select: { id: true, name: true, phone: true, alternate_phone: true } },
          assignee: { select: { id: true, email: true, profile: { select: { full_name: true } } } },
        },
      })

      // The conversation comes with the lead.
      //
      // Claiming a lead is saying "I am handling this person", and the
      // handling happens in the Inbox — but the thread stayed
      // unassigned, so it was not in the claimer's Inbox and the
      // assistant carried on answering on their behalf. An agent had to
      // find the same customer twice, in two places, by hand.
      //
      // Only an unassigned thread is taken: one a colleague is already
      // in is theirs, and a lead claim is not a reason to take it.
      // Best effort — the claim itself has already succeeded, and a
      // conversation that cannot be assigned must not undo it.
      if (lead.contact_id) {
        await prisma.conversation
          .updateMany({
            where: {
              account_id: ctx.accountId,
              contact_id: lead.contact_id,
              assigned_agent_id: null,
            },
            data: { assigned_agent_id: ctx.userId },
          })
          .then(async ({ count }) => {
            if (count === 0) return
            onConversationAssigned({ accountId: ctx.accountId, contactId: lead.contact_id, agentId: ctx.userId, previousAgentId: null })
            const { emitToAccount } = await import('@/lib/socket')
            emitToAccount(ctx.accountId, 'conversation', {
              eventType: 'UPDATE',
              new: { contact_id: lead.contact_id, assigned_agent_id: ctx.userId },
              old: {},
            })
          })
          .catch((err) =>
            console.error(
              '[leads] claimed, but the conversation could not be assigned:',
              err instanceof Error ? err.message : err,
            ),
          )
      }
      // A call back arranged while nobody owned the lead is now the
      // claimer's to make — and theirs to be alerted about when it is due.
      await prisma.followUp
        .updateMany({
          where: { account_id: ctx.accountId, lead_id: id, status: 'pending', assigned_to: null },
          data: { assigned_to: ctx.userId },
        })
        .catch((err) =>
          console.error('[leads] claimed, but its follow-ups were not reassigned:', err instanceof Error ? err.message : err),
        )
      await prisma.leadActivity.create({
        data: {
          account_id: ctx.accountId,
          lead_id: id,
          contact_id: lead.contact_id ?? null,
          user_id: ctx.userId,
          type: 'stage_change',
          title: 'Lead claimed',
          description: 'Lead was claimed from the pool',
        },
      })
      await audit(auditCtx(req, ctx), {
        action: 'record.assigned',
        target: { type: 'lead', id, label: null },
        before: { assigned_to: existing.assigned_to },
        after: { assigned_to: ctx.userId },
        meta: { claim: true },
      })
      return NextResponse.json(withCallablePhones({ lead }))
    }

    // An agent works their own leads and the unassigned pool. A lead a
    // colleague holds is theirs: the claim above already refused it, and a
    // plain PATCH must not be the way round that — `{ assigned_to: me }`
    // used to take it, and any other field edited it.
    if (!isPrivileged && existing.assigned_to && existing.assigned_to !== ctx.userId) {
      return NextResponse.json({ error: 'This lead is assigned to another agent' }, { status: 403 })
    }
    // Moving a lead between people is a supervisor's call; an agent may
    // take it (from the pool) or give it back.
    if (!isPrivileged && body.assigned_to !== undefined && body.assigned_to !== null && body.assigned_to !== '' && body.assigned_to !== ctx.userId) {
      return NextResponse.json({ error: 'Only a supervisor can assign a lead to somebody else' }, { status: 403 })
    }
    // Whatever it now points at must be this account's: a contact id from
    // another workspace attached their customer, name and number, to this
    // lead's response.
    const refProblem = await checkOwnedRefs(ctx.accountId, { contact_id: body.contact_id, assigned_to: body.assigned_to })
    if (refProblem) return NextResponse.json({ error: refProblem }, { status: 400 })

    // Handle is_hidden toggle via raw SQL (column added on first use)
    if (typeof body.is_hidden === 'boolean') {
      // No .catch here, matching the original: if this column cannot be
      // created the UPDATE below would fail anyway, and failing loudly
      // is better than reporting a hide that did not happen.
      await onceSchemaPatch('leads.is_hidden', () => prisma.$executeRaw`
        ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE
      `)
      await prisma.$executeRaw`
        UPDATE leads SET is_hidden = ${body.is_hidden} WHERE id = ${id}::uuid
      `
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'lead', id, label: null },
        before: { is_hidden: (existing as { is_hidden?: boolean | null }).is_hidden ?? null },
        after: { is_hidden: body.is_hidden },
      })
      const lead = await getLead(id, ctx.accountId)
      return NextResponse.json(withCallablePhones({ lead }))
    }

    // A stage of the business's own funnel (Settings → Reports). A won or
    // lost stage closes the lead exactly as the close dialog does, by
    // feeding the same fields into the code below.
    let funnelStage: FunnelStage | null = null
    if (body.funnel_stage !== undefined) {
      const settings = await prisma.leadSettings.findUnique({ where: { account_id: ctx.accountId }, select: { funnel_stages: true } })
      funnelStage = parseFunnel(settings?.funnel_stages).find((s) => s.key === body.funnel_stage) ?? null
      if (!funnelStage) return NextResponse.json({ error: 'That stage is not in this business’s list. Refresh and try again.' }, { status: 400 })
      if (funnelStage.outcome === 'won' && !existing.converted_at) {
        body.status = 'closed'
        body.converted_at = new Date().toISOString()
      } else if (funnelStage.outcome === 'lost' && existing.status !== 'closed') {
        body.status = 'closed'
        body.lost_reason = funnelStage.label
        body.lost_reason_key = funnelStage.key
      }
    }

    const {
      title, contact_id, source, status, score, notes, assigned_to,
      lost_reason, converted_at, lead_quality, call_outcome,
      closing_remarks, district, place, call_note,
    } = body as Record<string, string | undefined>

    // Build update payload
    const data: Record<string, unknown> = {}
    if (title !== undefined) data.title = title
    if (contact_id !== undefined) data.contact_id = contact_id || null
    // Another number has other people: its person no longer applies.
    if (contact_id !== undefined && (contact_id || null) !== existing.contact_id) data.person_id = null
    // Which person on the number this lead is for: one of THIS number's
    // people in THIS workspace, or none (the number's owner).
    const rawPerson = (body as Record<string, unknown>).person_id
    if (rawPerson !== undefined) {
      if (rawPerson === null || rawPerson === '') {
        data.person_id = null
      } else {
        if (!isPersonId(rawPerson)) return NextResponse.json({ error: 'Choose a person from the list.' }, { status: 400 })
        // The number this request leaves the lead on: a removed number ('' / null)
        // must not fall back to the old one (null ?? old would).
        const cid = 'contact_id' in data ? (data.contact_id as string | null) : existing.contact_id
        if (!cid) return NextResponse.json({ error: 'This lead has no phone number, so it cannot have a person.' }, { status: 400 })
        const person = await findPerson(ctx.accountId, cid, rawPerson)
        if (!person) return NextResponse.json({ error: 'That person is not on this number.' }, { status: 404 })
        data.person_id = person.id
      }
    }
    if (source !== undefined) data.source = source
    if (status !== undefined) {
      if (!isLeadStatus(status)) {
        return NextResponse.json({ error: 'That status is not one of the lead statuses. Refresh and try again.' }, { status: 400 })
      }
      data.status = status
    }
    if (score !== undefined) {
      const sc = parseScoreInput(score)
      if (!sc.ok) return NextResponse.json({ error: sc.error }, { status: 400 })
      data.score = sc.score
    }
    if (notes !== undefined) {
      // The lead's description — what it is for and what they need.
      if (notes !== null && typeof notes !== 'string') {
        return NextResponse.json({ error: 'Description must be text' }, { status: 400 })
      }
      if (typeof notes === 'string' && notes.length > 2000) {
        return NextResponse.json({ error: 'Keep the description under 2000 characters' }, { status: 400 })
      }
      data.notes = typeof notes === 'string' ? notes.trim() || null : null
    }
    if (lead_quality !== undefined) data.lead_quality = lead_quality || null
    if (call_outcome !== undefined) data.call_outcome = call_outcome || null
    if (closing_remarks !== undefined) data.closing_remarks = closing_remarks || null
    if (district !== undefined) data.district = district || null
    if (place !== undefined) data.place = place || null
    if (assigned_to !== undefined) data.assigned_to = assigned_to || null
    if (lost_reason !== undefined) {
      data.lost_reason = lost_reason || null
      // Stamped and cleared with the reason it belongs to, so the two
      // can never disagree. Clearing matters as much as setting: a lead
      // that was lost and is now being worked again must stop counting
      // as a loss, or the week it was reopened reads worse than it was.
      data.lost_at = lost_reason ? new Date() : null
    }
    if (converted_at !== undefined) {
      // Reports count a win in the period it is dated. Only a supervisor
      // may give the real date of an earlier win; anyone else's is dated
      // now, so an agent cannot move a win into another period.
      const given = converted_at && isPrivileged ? new Date(converted_at) : null
      data.converted_at = converted_at ? (given && !Number.isNaN(given.getTime()) ? given : new Date()) : null
      // Won and lost are not both true. Recording a conversion clears
      // the loss, which is what reopening-then-winning actually means.
      if (converted_at) {
        data.lost_reason = null
        data.lost_at = null
      }
    }
    // And the other way: a recorded loss clears an earlier conversion.
    if (lost_reason && converted_at === undefined) data.converted_at = null
    // The reason picked from the business's list, beside the words.
    const lostReasonKey = body.lost_reason_key
    if (lostReasonKey !== undefined) {
      if (lostReasonKey !== null && (typeof lostReasonKey !== 'string' || lostReasonKey.length > 60)) {
        return NextResponse.json({ error: 'Choose a reason from the list.' }, { status: 400 })
      }
      // Only the business's own reasons (or the defaults) and its lost
      // stages, so the Lost reasons report holds nothing typed in.
      if (lostReasonKey) {
        const own = await prisma.leadSettings.findUnique({ where: { account_id: ctx.accountId }, select: { close_enquiry_reasons: true, funnel_stages: true } })
        const allowed = new Set([
          ...closeReasonLabels(own?.close_enquiry_reasons),
          ...parseFunnel(own?.funnel_stages).filter((s) => s.outcome === 'lost').map((s) => s.key),
        ])
        if (!allowed.has(lostReasonKey)) return NextResponse.json({ error: 'Choose a reason from the list.' }, { status: 400 })
      }
      data.lost_reason_key = lostReasonKey || null
    }
    // A win or loss is credited to whoever closed the lead, and a win of a
    // lead closed as lost earlier to whoever won it.
    if (status === 'closed' && existing.status !== 'closed') data.closed_by = ctx.userId
    if (data.converted_at instanceof Date && !existing.converted_at) data.closed_by = ctx.userId
    // Reopening ends the decision those markers recorded. The page sends
    // only the new status, so the markers are cleared here or not at all.
    if (status !== undefined && status !== 'closed' && existing.status === 'closed') {
      data.converted_at = null
      data.lost_reason = null
      data.lost_at = null
      data.lost_reason_key = null
      data.closed_by = null
    }
    // A call outcome from the lead page. Every call is recorded below,
    // even one that changes nothing else; a call that got through ends
    // the last "not connected" reason.
    const callResult = body.call_result
    if (callResult !== undefined && callResult !== 'connected' && callResult !== 'not_connected') {
      return NextResponse.json({ error: 'Unknown call result.' }, { status: 400 })
    }
    if (callResult === 'connected' && call_outcome === undefined) data.call_outcome = null

    // ── Acting on a lead claims it ───────────────────────────────────
    //
    // An agent could open something from the pool, phone the person,
    // log the outcome and write a note, and the lead stayed unassigned
    // — still in the pool, still offered to everybody. The next agent
    // rang the same customer, who had already been called. The work was
    // done and the record said nobody had done it.
    //
    // Claiming is not a separate intention from working on it. Whoever
    // changed it owns it.
    //
    // Only from unassigned, and never when the change *is* an
    // assignment: a supervisor handing a lead to somebody else must not
    // find they have given it to themselves.
    const autoClaimed =
      Object.keys(data).length > 0 &&
      !existing.assigned_to &&
      assigned_to === undefined
    if (autoClaimed) {
      data.assigned_to = ctx.userId
      data.claimed_at = new Date()
    }

    const lead = await prisma.lead.update({
      where: { id },
      data,
      include: {
        contact: { select: { id: true, name: true, phone: true, alternate_phone: true } },
        assignee: { select: { id: true, email: true, profile: { select: { full_name: true } } } },
      },
    })

    // Status and owner moves get their own names so they can be filtered;
    // any other edit is a plain update. The diff keeps only what changed.
    if (Object.keys(data).length > 0) {
      const statusMoved = data.status !== undefined && data.status !== existing.status
      const ownerMoved = data.assigned_to !== undefined && data.assigned_to !== existing.assigned_to
      const otherFields = Object.keys(data).filter((k) => !['status', 'assigned_to', 'claimed_at'].includes(k))
      const action = statusMoved
        ? 'record.status_changed'
        : ownerMoved && otherFields.length === 0
          ? 'record.assigned'
          : 'record.updated'
      await audit(auditCtx(req, ctx), {
        action,
        target: { type: 'lead', id, label: null },
        before: existing as unknown as Record<string, unknown>,
        after: data,
        meta: autoClaimed ? { auto_claimed: true } : null,
      })
    }

    // Click-to-WhatsApp attribution — a lead qualifying is a real outcome
    // worth reporting back to Meta, if this contact's conversation came
    // from an ad in the first place (reportMetaAdsOutcome no-ops otherwise).
    // Results go back to Meta through one pipeline (outbox + retries +
    // send log): chats from an ad on every channel, and Lead Ads stages.
    if (lead_quality === 'qualified' && existing.lead_quality !== 'qualified') {
      void reportConversion({ accountId: ctx.accountId, stage: 'qualified', contactId: lead.contact_id, leadId: id })
    }
    if (data.converted_at instanceof Date && !existing.converted_at) {
      void reportConversion({ accountId: ctx.accountId, stage: 'won', contactId: lead.contact_id, leadId: id })
    } else if (data.lost_at instanceof Date && !existing.lost_at) {
      void reportConversion({ accountId: ctx.accountId, stage: 'lost', contactId: lead.contact_id, leadId: id })
    }

    const activities: Array<ReturnType<typeof prisma.leadActivity.create>> = []

    if (autoClaimed) {
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: 'note',
            title: 'Claimed by working on it',
            description: 'Assigned automatically — this agent was the one who changed it.',
          },
        }),
      )
    }

    // Log status change
    if (status && status !== existing.status) {
      const isReopening = existing.status === 'closed' && status !== 'closed'
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: isReopening ? 'note' : 'stage_change',
            title: isReopening
              ? 'Lead reopened'
              : `Status: ${status.replace(/_/g, ' ')}`,
            description: isReopening
              ? `Lead was reopened and status set to "${status.replace(/_/g, ' ')}"`
              : `Changed from ${existing.status.replace(/_/g, ' ')} to ${status.replace(/_/g, ' ')}`,
            metadata: { previous_status: existing.status, new_status: status, call_outcome: call_outcome ?? null },
          },
        })
      )
    }

    // The funnel stage, which reports count as "reached".
    if (funnelStage) {
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: 'stage',
            title: `Stage: ${funnelStage.label}`,
            metadata: { stage_key: funnelStage.key, label: funnelStage.label, outcome: funnelStage.outcome },
          },
        }),
      )
    }

    // Every call, so reports count calls rather than status changes. The
    // same person logging a call on the same lead again within half a
    // minute is a double press or a replay, not a second call.
    // A failed check never stops the call from being recorded.
    const repeatCall = callResult
      ? await (async () =>
          prisma.leadActivity.findFirst({
            where: { lead_id: id, account_id: ctx.accountId, user_id: ctx.userId, type: 'call', created_at: { gte: new Date(Date.now() - 30_000) } },
            select: { id: true },
          }))().catch(() => null)
      : null
    if (callResult && !repeatCall) {
      const connected = callResult === 'connected'
      const outcome = connected ? (status ?? existing.status) : (call_outcome ?? null)
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: 'call',
            title: connected ? 'Call connected' : 'Call not connected',
            description: outcome ? String(outcome).replace(/_/g, ' ') : null,
            metadata: { connected, outcome },
          },
        }),
      )
    }

    // Log an optional call note as a separate note activity
    if (call_note?.trim()) {
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: 'note',
            title: 'Call Note',
            description: call_note.trim(),
          },
        })
      )
    }

    // Log agent assignment change
    if (assigned_to !== undefined && assigned_to !== (existing.assigned_to ?? '')) {
      const newAssignee = assigned_to
        ? await prisma.profile.findUnique({
            where: { user_id: assigned_to },
            select: { full_name: true },
          })
        : null
      activities.push(
        prisma.leadActivity.create({
          data: {
            account_id: ctx.accountId,
            lead_id: id,
            contact_id: lead.contact_id ?? null,
            user_id: ctx.userId,
            type: 'note',
            title: 'Agent changed',
            description: newAssignee?.full_name
              ? `Lead assigned to ${newAssignee.full_name}`
              : assigned_to
                ? 'Lead assigned to agent'
                : 'Lead unassigned',
            metadata: { previous_agent: existing.assigned_to, new_agent: assigned_to || null },
          },
        })
      )
    }

    // Auto-create follow-up when status becomes follow_up
    if (status === 'follow_up' && existing.status !== 'follow_up' && body.due_at) {
      await prisma.followUp.create({
        data: {
          account_id: ctx.accountId,
          user_id: ctx.userId,
          contact_id: lead.contact_id ?? null,
          lead_id: id,
          title: `Follow-up: ${lead.title}`,
          note: body.follow_up_note ?? null,
          due_at: new Date(body.due_at),
          assigned_to: lead.assigned_to ?? ctx.userId,
        },
      })
    }

    if (activities.length) await Promise.all(activities)

    // The chat comes with the lead, however the lead was claimed.
    //
    // The explicit claim path already does this. Without it here, an
    // agent who worked a lead would own the lead but not the
    // conversation — so the assistant would carry on answering their
    // customer on their behalf, which is the exact problem that rule
    // was written to end. Two ways to become the owner, one of which
    // quietly does half the job.
    //
    // Only an unassigned thread is taken, same as there: one a
    // colleague is already in is theirs.
    if (autoClaimed && lead.contact_id) {
      await prisma.conversation
        .updateMany({
          where: {
            account_id: ctx.accountId,
            contact_id: lead.contact_id,
            assigned_agent_id: null,
          },
          data: { assigned_agent_id: ctx.userId },
        })
        .then(({ count }) => {
          if (count > 0) onConversationAssigned({ accountId: ctx.accountId, contactId: lead.contact_id, agentId: ctx.userId, previousAgentId: null })
        })
        .catch((err) =>
          console.error(
            '[leads] auto-claimed, but the conversation could not be assigned:',
            err instanceof Error ? err.message : err,
          ),
        )
    }

    // ── Closing the lead hands the chat back to the assistant ────────
    //
    // Claiming a lead takes the conversation with it — "I am handling
    // this person" — and the assistant stays out of an owned thread.
    // Closing the lead is the same sentence in the past tense, and
    // until now nothing acted on it: the thread stayed owned, the
    // assistant stayed silent, and a customer who wrote again was
    // answered only if that one agent happened to be watching.
    //
    // Only the lead's own owner is released. A colleague who has since
    // taken the chat is handling it for a reason of their own, and one
    // person finishing their paperwork is not a reason to take it off
    // them.
    //
    // Best effort, after the lead is already saved: a conversation that
    // cannot be updated must not fail the close.
    if (status === 'closed' && existing.status !== 'closed' && lead.contact_id) {
      const owner = existing.assigned_to ?? ctx.userId
      await prisma.conversation
        .updateMany({
          where: {
            account_id: ctx.accountId,
            contact_id: lead.contact_id,
            assigned_agent_id: owner,
          },
          data: { assigned_agent_id: null },
        })
        .then(({ count }) => {
          if (count === 0) return
          emitToAccount(ctx.accountId, 'conversation', {
            eventType: 'UPDATE',
            new: { contact_id: lead.contact_id, assigned_agent_id: null },
            old: {},
          })
        })
        .catch((err) =>
          console.error(
            '[leads] closed, but the conversation could not be released:',
            err instanceof Error ? err.message : err,
          ),
        )
    }

    // Broadcast lead update to all connected clients in this account
    emitToAccount(ctx.accountId, 'lead', { eventType: 'UPDATE', new: lead })

    return NextResponse.json(withCallablePhones({ lead }))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, 'admin')
    const { id } = await params
    const existing = await prisma.lead.findFirst({ where: { id, account_id: ctx.accountId } })
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    await prisma.lead.delete({ where: { id } })
    await audit(auditCtx(req, ctx), {
      action: 'record.deleted',
      target: { type: 'lead', id, label: null },
      meta: { status: existing.status, contact_id: existing.contact_id, assigned_to: existing.assigned_to },
    })

    // Say so, or the screens keep showing it.
    //
    // Creating a lead emitted an event and changing one emitted an
    // event; removing one emitted nothing. So the waiting-leads alert,
    // which builds its list from these, went on offering a lead that no
    // longer existed until somebody reloaded the page — and clicking it
    // led to a 404.
    //
    // `old` carries the row, because `new` has nothing to carry. A
    // listener has to identify what went away, and the id is the whole
    // of what it needs.
    emitToAccount(ctx.accountId, 'lead', {
      eventType: 'DELETE',
      new: null,
      old: { id, assigned_to: existing.assigned_to, status: existing.status },
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
