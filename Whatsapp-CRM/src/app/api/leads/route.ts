import { NextRequest, NextResponse } from 'next/server'
import { parseScoreInput } from '@/lib/leads/score-input'
import { assertPageAccess, requireRoleOrApiKey, toErrorResponse } from '@/lib/auth/account'
import { withCallablePhones } from '@/lib/contacts/callable'
import { canViewAllLeads } from '@/lib/auth/roles'
import { checkOwnedRefs } from '@/lib/leads/owned-refs'
import { leadOrigin } from '@/lib/leads/origin'
import { prisma } from '@/lib/db'
import { emitToAccount } from '@/lib/socket'
import { audit, auditCtx } from '@/lib/audit'
import { findOrCreateContact } from '@/lib/contacts/find-or-create'
import { normalizeEnteredPhone } from '@/lib/leads/new-follow-up'
import { cleanContactDetails, hasContactDetails, saveContactDetails } from '@/lib/leads/contact-details'
import { cleanPerson, createPerson, detailsAsPerson, findPerson, isPersonId, type PersonFields } from '@/lib/contacts/people'
import { earlierClosedFor, type EarlierClosed } from '@/lib/leads/returning'
import { attachCloseTimes } from '@/lib/leads/close-time'
import { pageByScore, SORT_CAP, storedPoints } from '@/lib/leads/lead-points-store'
import { getAgentSettings } from '@/lib/lead-agent/store'
import { normalizeMode } from '@/lib/lead-agent/modes'
import { isLeadStatus } from '@/lib/leads/statuses'

const PAGE_SIZE = 25

/** tag_id value meaning "leads with no tags at all". */
const NO_TAGS = '__none'

/** Statuses an unassigned lead can have and still be in New Pool. */
const POOL_STATUSES = ['new', 'follow_up']

const TAB_STATUS_MAP: Record<string, string | null> = {
  new_pool: 'new',
  call_not_connected: 'call_not_connected',
  visited: 'visited',
  appointment_fixed: 'appointment_fixed',
  follow_up: 'follow_up',
  closed: 'closed',
  all: null,
  // Everything this person is working, whatever state it is in. The tab
  // that was missing — see the GET handler for what its absence cost.
  mine: null,
  // Open leads nobody has touched past the account's own threshold.
  overdue: null,
  // What the assistant thinks is a lead and nobody has confirmed yet.
  suggested: null,
  // Leads already in the pool that the assistant read and did not think
  // were an enquiry. Not hidden from the other tabs — collected here so
  // somebody can work through them in one sitting.
  not_enquiry: null,
}

/** A finished lead is history, not work. It stays reachable on its own
 *  tab and in search; it does not sit in a list of things to do. */
const CLOSED = 'closed'

/**
 * Lists leads for one tab.
 *
 * ── The lead that vanished ──────────────────────────────────────────
 *
 * An agent worked out of New Pool, which is `status = new` AND
 * `assigned_to = null`. Claiming a lead sets `assigned_to`, so the row
 * left the list the instant it was claimed — and any status change took
 * it further away. It was still theirs and still open; there was simply
 * no tab that showed it. "All" was the only place it existed, mixed in
 * with every closed lead the account had ever had.
 *
 * So the work an agent has in hand had no home, and the fix is a tab
 * that is exactly that: `mine`.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRoleOrApiKey(req, 'viewer')
    assertPageAccess(ctx, '/leads')
    const { searchParams } = req.nextUrl

    const tab = searchParams.get('tab')?.trim() ?? 'all'
    const search = searchParams.get('search')?.trim() ?? ''
    const score = searchParams.get('score')?.trim() ?? ''
    const district = searchParams.get('district')?.trim() ?? ''
    const tagId = searchParams.get('tag_id')?.trim() ?? ''
    const page = Math.max(0, parseInt(searchParams.get('page') ?? '0', 10) || 0)
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') ?? String(PAGE_SIZE), 10) || PAGE_SIZE))
    // Only one other order exists: best Lead AI score first (step 2). Anything else = newest first.
    const sortByScore = searchParams.get('sort') === 'score'

    const isPrivileged = canViewAllLeads(ctx.role)

    const where: Record<string, unknown> = { account_id: ctx.accountId }

    // Tab-based status filter
    const tabStatus = TAB_STATUS_MAP[tab]
    if (tabStatus !== undefined && tabStatus !== null) {
      where.status = tabStatus
    }

    // Closed leads are excluded everywhere except their own tab.
    //
    // "All Leads" meant all of them, closed ones included, so a team
    // three months in had a list that was mostly finished business and
    // a handful of live leads somewhere inside it. The tab people open
    // to see what needs doing should show what needs doing.
    // `everything` is the exception, and the reason it exists.
    //
    // "All Open" answers "what needs doing", which is the right default
    // and the wrong question when somebody is looking for a particular
    // person — that search has to be run twice, once in each tab, and
    // whichever one they try first is the one that comes back empty.
    if (tab !== 'closed' && tab !== 'everything' && tabStatus === null) {
      where.status = { not: CLOSED }
    }

    // Untouched for longer than this account allows.
    //
    // Filtered in SQL rather than marked in the browser: the point of
    // the tab is to find the neglected ones among thousands, and a page
    // of fifty cannot be filtered into a list of what is late.
    if (tab === 'overdue') {
      const settings = await prisma.leadSettings.findUnique({
        where: { account_id: ctx.accountId },
        select: { sla_breach_hours: true },
      })
      const breachHours = settings?.sla_breach_hours ?? 72
      // 0 means the account switched the marking off; the tab then has
      // nothing to say, and says nothing rather than everything.
      where.updated_at =
        breachHours > 0
          ? { lt: new Date(Date.now() - breachHours * 60 * 60 * 1000) }
          : { lt: new Date(0) }
    }

    // A suggestion is not a lead until somebody says so.
    //
    // It sits on its own tab and nowhere else — the whole reason the
    // assistant suggests rather than creates is that its mistakes must
    // not reach the lists people work from. Excluded everywhere else by
    // default, including search, including "all".
    if (tab === 'suggested') {
      where.ai_suggested = true
      where.status = 'new'
    } else {
      where.ai_suggested = false
    }

    if (tab === 'not_enquiry') {
      where.ai_verdict = 'not_enquiry'
      where.status = { not: CLOSED }
    }

    // Pool: what nobody has picked up — new enquiries, and call-backs a
    // customer asked for (the assistant puts those in Follow-up). Both
    // are waiting on whoever takes them, so both belong where agents
    // look for work.
    if (tab === 'new_pool') {
      where.status = { in: POOL_STATUSES }
      where.assigned_to = null
    } else if (tab === 'mine') {
      // Mine, whoever you are. A supervisor asking for "mine" wants
      // theirs, not everyone's.
      where.assigned_to = ctx.userId
    } else if (tab === 'suggested') {
      // Unassigned by definition — nobody has claimed something nobody
      // has agreed is real. Scoping this to assigned_to would show an
      // agent an empty tab forever.
      where.assigned_to = null
    } else if (tab === 'follow_up' && !isPrivileged) {
      // A callback the assistant arranged for a customer nobody has
      // picked yet waits here unclaimed. Agents see those beside their
      // own, the way the pool works, so somebody can pick it up.
      where.AND = [{ OR: [{ assigned_to: ctx.userId }, { assigned_to: null }] }]
    } else if (!isPrivileged) {
      // Agents only see their own leads outside the pool — including on
      // the "all" tab, which used to skip this and leak every agent's
      // leads account-wide (the frontend was papering over that by
      // silently substituting new_pool for "all", which hid an agent's
      // own closed/follow-up leads instead of fixing the real gap).
      where.assigned_to = ctx.userId
    }
    // Privileged users (supervisor+) see all leads in all tabs

    // An archived ("deleted") contact's leads stay for the record but
    // leave the lists and totals, as they did when a delete removed them.
    where.NOT = { contact: { archived_at: { not: null } } }

    if (score) where.score = score
    if (district) where.district = district

    // "__none": leads nobody has tagged yet. A lead with no contact has no
    // tags either. Added to AND so the agent/pool rule above still holds.
    if (tagId === NO_TAGS) {
      const and = Array.isArray(where.AND) ? (where.AND as unknown[]) : []
      where.AND = [...and, { OR: [{ contact_id: null }, { contact: { tags: { none: {} } } }] }]
    } else if (tagId) {
      where.contact = { tags: { some: { tag_id: tagId } } }
    }

    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        { contact: { name: { contains: search, mode: 'insensitive' } } },
        { contact: { phone: { contains: search, mode: 'insensitive' } } },
        // A person booked through the number (migration 178).
        { person: { name: { contains: search, mode: 'insensitive' } } },
      ]
    }

    const include = {
      contact: { select: { id: true, name: true, phone: true, alternate_phone: true, avatar_url: true } },
      person: { select: { id: true, name: true, relation: true } },
      assignee: { select: { id: true, email: true, profile: { select: { full_name: true, avatar_url: true } } } },
      _count: { select: { activities: true, follow_ups: true, tasks: true } },
    } as const

    // The Lead AI score (step 2) is shown and sortable only while the agent is on.
    const scoresOn = await getAgentSettings(ctx.accountId)
      .then((s) => normalizeMode(s.mode) !== 'off')
      .catch(() => false)

    // Best score first: the same filters pick the leads (newest 5,000 at most),
    // the stored score orders them, then the page is loaded in that order.
    // Agents never get hidden leads, so they are left out of the ordering too (no short pages).
    // score_sort tells the screen what happened: 'on', 'capped' (only the newest 5,000 were ordered)
    // or 'unavailable' (newest first instead).
    let scorePage: string[] | null = null
    let scoreSort: 'on' | 'capped' | 'unavailable' | undefined
    if (sortByScore && scoresOn) {
      const matching = await prisma.lead.findMany({
        where: isPrivileged ? where : { ...where, is_hidden: false },
        orderBy: { created_at: 'desc' },
        take: SORT_CAP + 1,
        select: { id: true },
      })
      const capped = matching.length > SORT_CAP
      scorePage = tab === 'new_pool'
        ? await pageByScore(ctx.accountId, matching.slice(0, SORT_CAP).map((m) => m.id), page * limit, limit, true)
        : await pageByScore(ctx.accountId, matching.slice(0, SORT_CAP).map((m) => m.id), page * limit, limit)
      scoreSort = scorePage === null ? 'unavailable' : capped ? 'capped' : 'on'
    }

    const [leads, total] = await Promise.all([
      scorePage
        ? prisma.lead
            .findMany({ where: { ...where, id: { in: scorePage } }, include })
            .then((rows) => {
              const at = new Map(scorePage!.map((id, i) => [id, i]))
              return rows.sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0))
            })
        : prisma.lead.findMany({
            where,
            // Step 7b: while Lead AI is on, a lead in the pool that may be fake goes to the bottom; everything else newest first.
            orderBy: tab === 'new_pool' && scoresOn
              ? [{ fake_flag: { flagged_at: { sort: 'asc', nulls: 'first' } } }, { created_at: 'desc' }]
              : { created_at: 'desc' },
            skip: page * limit,
            take: limit,
            include,
          }).catch((err) => {
            // Code ahead of migration 248: the pool is listed newest first rather than failing.
            if (!(tab === 'new_pool' && scoresOn)) throw err
            console.error('[leads] fake-last order failed:', err instanceof Error ? err.message : err)
            return prisma.lead.findMany({ where, orderBy: { created_at: 'desc' }, skip: page * limit, take: limit, include })
          }),
      prisma.lead.count({ where }),
    ])

    // Filter out leads hidden from agents (column may not exist yet — catch gracefully)
    let visibleLeads = leads
    let hiddenSet = new Set<string>()
    if (!isPrivileged) {
      try {
        const hiddenIds = await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM leads
          WHERE account_id = ${ctx.accountId}::uuid AND is_hidden = true
        `
        hiddenSet = new Set(hiddenIds.map((r) => r.id))
        visibleLeads = leads.filter((l) => !hiddenSet.has(l.id))
      } catch {
        // Column doesn't exist yet — show all leads for agents
      }
    }

    // "Returning" badge: the contact's newest closed lead created before
    // this one. Computed, so existing leads get it too. Only this page's
    // contacts, same account. A failure only loses the badge.
    const contactIds = [...new Set(visibleLeads.map((l) => l.contact_id).filter((id): id is string => !!id))]
    let earlier = new Map<string, EarlierClosed>()
    if (contactIds.length > 0) {
      try {
        const closed = await prisma.lead.findMany({
          where: { account_id: ctx.accountId, contact_id: { in: contactIds }, status: 'closed' },
          select: { id: true, contact_id: true, status: true, created_at: true, converted_at: true, lost_at: true, lost_reason: true, updated_at: true },
          orderBy: { created_at: 'desc' },
          take: 500,
        })
        // A lead hidden from agents does not show through as a badge either.
        const withTimes = await attachCloseTimes(prisma, ctx.accountId, closed.filter((c) => !hiddenSet.has(c.id)))
        earlier = earlierClosedFor(visibleLeads, withTimes)
      } catch (err) {
        console.error('[leads] returning badge lookup failed:', err instanceof Error ? err.message : err)
      }
    }
    const withReturning = earlier.size > 0
      ? visibleLeads.map((l) => (earlier.has(l.id) ? { ...l, returning: earlier.get(l.id) } : l))
      : visibleLeads

    // Step 7b: "May be fake" and its reasons, for this page's leads, while Lead AI is on (its card holds "Not fake"). A failure only loses the badge.
    let fakeMap = new Map<string, string[]>()
    if (scoresOn && withReturning.length > 0) {
      try {
        const flags = await prisma.leadFakeFlag.findMany({
          where: { account_id: ctx.accountId, lead_id: { in: withReturning.map((l) => l.id) }, flagged_at: { not: null } },
          select: { lead_id: true, reasons: true },
        })
        fakeMap = new Map(flags.map((f) => [f.lead_id, f.reasons]))
      } catch (err) {
        console.error('[leads] fake flag lookup failed:', err instanceof Error ? err.message : err)
      }
    }
    const withFake = fakeMap.size > 0 ? withReturning.map((l) => (fakeMap.has(l.id) ? { ...l, may_be_fake: fakeMap.get(l.id) } : l)) : withReturning

    const points = scoresOn ? await storedPoints(ctx.accountId, withFake.map((l) => l.id)) : new Map<string, number>()
    const withPoints = points.size > 0
      ? withFake.map((l) => (points.has(l.id) ? { ...l, score_points: points.get(l.id) } : l))
      : withFake

    // Past the cap, "Load more" can only reach the ordered leads, so the count says so.
    const shownTotal = scoreSort === 'capped' ? Math.min(total, SORT_CAP) : total
    return NextResponse.json(withCallablePhones({ leads: withPoints, total: shownTotal, scores_on: scoresOn, ...(scoreSort ? { score_sort: scoreSort } : {}) }))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRoleOrApiKey(req, 'agent')
    const body = await req.json().catch(() => null)
    if (!body) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })

    const {
      title, contact_id: rawContactId, source, status, score, notes, assigned_to,
      lead_quality, district, place,
      force_create,  // when true: bypass duplicate check and always create
    } = body as Record<string, string | boolean | undefined>
    if (!title) return NextResponse.json({ error: 'title is required' }, { status: 400 })
    if (status !== undefined && status !== null && status !== '' && !isLeadStatus(status)) {
      return NextResponse.json({ error: 'That status is not one of the lead statuses. Refresh and try again.' }, { status: 400 })
    }
    let scoreValue = 'warm'
    if (score !== undefined && score !== null && score !== '') {
      const sc = parseScoreInput(score)
      if (!sc.ok) return NextResponse.json({ error: sc.error }, { status: 400 })
      scoreValue = sc.score
    }
    // The assignee must be in this account, and an agent may only create
    // a lead for themselves or for the pool.
    if (assigned_to !== undefined && assigned_to !== null && assigned_to !== '') {
      if (!canViewAllLeads(ctx.role) && assigned_to !== ctx.userId) {
        return NextResponse.json({ error: 'Only a supervisor can assign a lead to somebody else' }, { status: 403 })
      }
      const refProblem = await checkOwnedRefs(ctx.accountId, { assigned_to })
      if (refProblem) return NextResponse.json({ error: refProblem }, { status: 400 })
    }
    // Gender, age and address belong to the contact (checked before anything is saved).
    const details = cleanContactDetails(body as Record<string, unknown>)
    if ('error' in details) return NextResponse.json({ error: details.error }, { status: 400 })

    // ── Who the lead is for ─────────────────────────────────────────────────────
    // A picked contact must be one of this account's. A new number typed
    // into the form (new_contact) is matched to the contact that already
    // has it, or becomes a new one.
    let contact_id: string | undefined
    if (typeof rawContactId === 'string' && rawContactId) {
      const owned = await prisma.contact.findFirst({
        where: { id: rawContactId, account_id: ctx.accountId },
        select: { id: true },
      })
      if (!owned) return NextResponse.json({ error: 'Contact not found' }, { status: 404 })
      contact_id = owned.id
    } else if (body.new_contact && typeof body.new_contact === 'object') {
      const nc = body.new_contact as Record<string, unknown>
      const phone = typeof nc.phone === 'string' ? normalizeEnteredPhone(nc.phone) : null
      if (!phone) {
        return NextResponse.json({ error: 'Enter a valid phone number, e.g. 9847012345 or 919847012345' }, { status: 400 })
      }
      let alternatePhone: string | null = null
      if (typeof nc.alternate_phone === 'string' && nc.alternate_phone.trim()) {
        alternatePhone = normalizeEnteredPhone(nc.alternate_phone)
        if (!alternatePhone) {
          return NextResponse.json({ error: 'The alternate number is not a valid phone number' }, { status: 400 })
        }
      }
      const found = await findOrCreateContact({
        accountId: ctx.accountId,
        userId: ctx.userId,
        phone,
        name: typeof nc.name === 'string' ? nc.name.trim().slice(0, 120) || null : null,
        alternatePhone,
      })
      contact_id = found.contact.id
    }

    // ── Which person on the number (migration 178) ──────────────────────────────
    // A lead can be for one of the people booked through this number (a
    // child, a parent…) — picked (person_id) or added now (new_person). No
    // person = the number's owner, exactly as before.
    let personId: string | null = null
    let newPerson: (PersonFields & { name: string }) | null = null
    const rawPersonId = (body as Record<string, unknown>).person_id
    const rawNewPerson = (body as Record<string, unknown>).new_person
    if (rawPersonId !== undefined && rawPersonId !== null && rawPersonId !== '') {
      if (!isPersonId(rawPersonId)) return NextResponse.json({ error: 'Choose a person from the list.' }, { status: 400 })
      if (!contact_id) return NextResponse.json({ error: 'Choose the phone number first.' }, { status: 400 })
      const person = await findPerson(ctx.accountId, contact_id, rawPersonId)
      if (!person) return NextResponse.json({ error: 'That person is not on this number.' }, { status: 404 })
      personId = person.id
    } else if (rawNewPerson && typeof rawNewPerson === 'object') {
      const cleaned = cleanPerson(rawNewPerson, true)
      if (!cleaned.ok) return NextResponse.json({ error: cleaned.error }, { status: 400 })
      if (!contact_id) return NextResponse.json({ error: 'A person needs a phone number.' }, { status: 400 })
      newPerson = cleaned.value as PersonFields & { name: string }
    }

    // ── Duplicate detection ─────────────────────────────────────────────────────
    // When a contact is linked, check whether they already have leads.
    // Return 409 with enough info for the UI to show the duplicate dialog.
    // The caller passes force_create=true to skip this check and proceed anyway.
    // Per PERSON: a new person on a known number is never a duplicate; the
    // same person (or the number's owner, when no person is chosen) is.
    if (contact_id && !force_create && !newPerson) {
      const existingLeads = await prisma.lead.findMany({
        where: { contact_id: contact_id as string, account_id: ctx.accountId, person_id: personId },
        orderBy: { created_at: 'desc' },
        select: {
          id: true, title: true, status: true, score: true, created_at: true, converted_at: true,
          assigned_to: true,
          assignee: {
            select: {
              id: true, email: true,
              profile: { select: { full_name: true, avatar_url: true } },
            },
          },
          activities: { orderBy: { created_at: 'desc' }, take: 1, select: { created_at: true } },
        },
      })

      if (existingLeads.length > 0) {
        const contact = await prisma.contact.findFirst({
          where: { id: contact_id as string, account_id: ctx.accountId },
          select: { id: true, name: true, phone: true, alternate_phone: true, email: true, avatar_url: true },
        })

        const total  = existingLeads.length
        const active = existingLeads.filter((l) => l.status !== 'closed').length
        const closed = existingLeads.filter((l) => l.status === 'closed').length
        const activeLead = existingLeads.find((l) => l.status !== 'closed') ?? null
        const lastActivityAt = existingLeads
          .flatMap((l) => l.activities)
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0]
          ?.created_at ?? null

        return NextResponse.json(
          {
            duplicate: true,
            contact: withCallablePhones(contact),
            leads: existingLeads,
            counts: { total, active, closed },
            activeLead,
            lastActivityAt,
          },
          { status: 409 },
        )
      }
    }
    // ── End duplicate detection ─────────────────────────────────────────────────

    // A new person is saved now (after the checks), with the details typed
    // on the lead: age, gender and address belong to that person.
    const forPerson = Boolean(personId || newPerson)
    if (newPerson && contact_id) {
      const created = await createPerson(ctx.accountId, contact_id, ctx.userId, { ...detailsAsPerson(details), ...newPerson })
      personId = created.id
    }

    // Number and ad come from the contact's own chats in this account —
    // never from the body.
    const origin = await leadOrigin({ accountId: ctx.accountId, contactId: contact_id ?? null })
    const lead = await prisma.lead.create({
      data: {
        account_id: ctx.accountId,
        user_id: ctx.userId,
        title: title as string,
        contact_id: (contact_id as string) ?? null,
        person_id: personId,
        // A lead made through an integration key is not "made by hand": the
        // dashboard's "new for me" counts only hand-made leads as the maker's own.
        source: (source as string) ?? (ctx.apiKeyId ? 'api' : 'manual'),
        status: isLeadStatus(status) ? status : 'new',
        score: scoreValue,
        lead_quality: (lead_quality as string) ?? null,
        district: (district as string) ?? null,
        place: (place as string) ?? null,
        notes: (notes as string) ?? null,
        assigned_to: (assigned_to as string) ?? null,
        whatsapp_config_id: origin.whatsapp_config_id,
        ad_id: origin.ad_id,
      },
      include: {
        contact: { select: { id: true, name: true, phone: true, alternate_phone: true } },
        person: { select: { id: true, name: true, relation: true } },
        assignee: { select: { id: true, email: true, profile: { select: { full_name: true } } } },
      },
    })

    await prisma.leadActivity.create({
      data: {
        account_id: ctx.accountId,
        lead_id: lead.id,
        contact_id: lead.contact_id ?? null,
        user_id: ctx.userId,
        type: 'created',
        title: 'Lead created',
        description: `Lead "${lead.title}" was created`,
      },
    })

    // The lead is saved either way; a failure here is said, not hidden.
    let details_saved = true
    if (forPerson && personId && hasContactDetails(details) && !newPerson && contact_id) {
      // An existing person: their own age / gender / address, never the
      // shared contact's (the other people on the number keep theirs).
      try {
        await prisma.contactPerson.update({ where: { id: personId }, data: detailsAsPerson(details) })
      } catch (err) {
        console.error('[leads] person details not saved:', err instanceof Error ? err.message : err)
        details_saved = false
      }
    } else if (!forPerson && lead.contact_id && hasContactDetails(details)) {
      try {
        await saveContactDetails(ctx.accountId, lead.contact_id, details)
      } catch (err) {
        console.error('[leads] contact details not saved:', err instanceof Error ? err.message : err)
        details_saved = false
      }
    }

    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'lead', id: lead.id, label: null },
      after: { title: lead.title, contact_id: lead.contact_id, person_id: personId, source: lead.source, status: lead.status, score: lead.score, assigned_to: lead.assigned_to },
      meta: force_create ? { force_create: true } : null,
    })

    emitToAccount(ctx.accountId, 'lead', { eventType: 'INSERT', new: lead, old: {} })
    return NextResponse.json({ ...withCallablePhones({ lead }), details_saved }, { status: 201 })
  } catch (err) {
    return toErrorResponse(err)
  }
}
