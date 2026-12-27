import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { closeReasonLabels } from '@/lib/leads/close-reasons'
import { parseFunnel } from '@/lib/reports/settings'
import { MAX_ACTIVE_OFFERS, MAX_DAYS_AHEAD, MAX_OFFER_TEXT } from '@/lib/lead-agent/win-back'

/**
 * /api/lead-agent/offers  (Lead AI step 7a, migration 247)
 *   GET   supervisors and above: the offers, the business's lost reasons to pick from, the templates
 *         that can carry an offer (approved, at most one variable), and per offer how many drafts wait and went.
 *   POST  admins and owners: a new offer { offer_text, reasons[], ends_at, template? }. Every field is
 *         checked here; the reasons must come from the business's own list, the template must be approved.
 */

const DAY = 86_400_000

/** Default close reasons that are not a lost sale an offer could win back. */
const NOT_A_LOSS = new Set(['Converted / Enrolled', 'Duplicate', 'Wrong Enquiry'])

/**
 * The reasons a lead can be lost with in this business: its close reasons and its lost funnel stages
 * (stored by key, shown by label), the same list the lead PATCH accepts into lost_reason_key.
 */
async function lostReasons(accountId: string): Promise<Array<{ key: string; label: string }>> {
  const own = await prisma.leadSettings.findUnique({ where: { account_id: accountId }, select: { close_enquiry_reasons: true, funnel_stages: true } })
  const all = [
    ...closeReasonLabels(own?.close_enquiry_reasons).filter((r) => !NOT_A_LOSS.has(r)).map((r) => ({ key: r.trim(), label: r.trim() })),
    ...parseFunnel(own?.funnel_stages).filter((s) => s.outcome === 'lost').map((s) => ({ key: s.key.trim(), label: (s.label || s.key).trim() })),
  ]
  const seen = new Set<string>()
  return all.filter((r) => r.key && !seen.has(r.key) && seen.add(r.key)).slice(0, 60)
}

export async function GET() {
  try {
    const ctx = await requireRole('supervisor')
    const [offers, reasons, templates] = await Promise.all([
      prisma.leadAgentOffer.findMany({
        where: { account_id: ctx.accountId },
        orderBy: { created_at: 'desc' },
        take: 20,
        select: { id: true, offer_text: true, reasons: true, template: true, ends_at: true, ended_at: true, status: true, created_at: true },
      }),
      lostReasons(ctx.accountId),
      prisma.messageTemplate.findMany({
        where: { account_id: ctx.accountId, status: 'APPROVED' },
        select: { name: true, language: true, body_text: true },
        orderBy: { name: 'asc' },
        take: 200,
      }),
    ])
    const ids = offers.map((o) => o.id)
    const counts = ids.length
      ? await prisma.$queryRaw<Array<{ offer_id: string; status: string; n: number }>>(Prisma.sql`
          SELECT payload->>'win_back_offer_id' AS offer_id, status, count(*)::int AS n
            FROM lead_agent_actions
           WHERE account_id = ${ctx.accountId}::uuid
             AND action = 'draft_message'
             AND payload->>'win_back_offer_id' IN (${Prisma.join(ids)})
           GROUP BY 1, 2`)
      : []
    const count = (id: string, status: string) => counts.filter((c) => c.offer_id === id && c.status === status).reduce((s, c) => s + c.n, 0)
    const now = Date.now()
    const labelOf = new Map(reasons.map((r) => [r.key, r.label]))
    return NextResponse.json({
      offers: offers.map((o) => ({
        id: o.id,
        offer_text: o.offer_text,
        reasons: o.reasons.map((k) => labelOf.get(k) ?? k),
        template: o.template,
        ends_at: o.ends_at.toISOString(),
        // Ended early by the owner: that day, not the planned one.
        ended_at: o.ended_at ? o.ended_at.toISOString() : null,
        active: o.status === 'active' && o.ends_at.getTime() > now,
        waiting: count(o.id, 'draft'),
        sent: count(o.id, 'sent'),
      })),
      reasons,
      templates: templates
        .filter((t) => (t.body_text.match(/\{\{\d+\}\}/g) ?? []).length <= 1)
        .map((t) => ({ name: t.name, language: t.language })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRole('admin')
    const rl = checkRateLimit(`lead-agent-offer:${ctx.userId}`, { limit: 10, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the offer as JSON.' }, { status: 400 })

    const text = typeof body.offer_text === 'string' ? body.offer_text.trim() : ''
    if (!text) return NextResponse.json({ error: 'Write the offer.' }, { status: 400 })
    if (text.length > MAX_OFFER_TEXT) return NextResponse.json({ error: `The offer is too long (limit ${MAX_OFFER_TEXT} characters).` }, { status: 400 })

    if (!Array.isArray(body.reasons) || body.reasons.length === 0 || body.reasons.length > 20 || !body.reasons.every((r) => typeof r === 'string')) {
      return NextResponse.json({ error: 'Choose at least one lost reason this offer answers.' }, { status: 400 })
    }
    const allowed = new Set((await lostReasons(ctx.accountId)).map((r) => r.key))
    const reasons = [...new Set((body.reasons as string[]).map((r) => r.trim()))]
    if (reasons.some((r) => !allowed.has(r))) return NextResponse.json({ error: 'Choose reasons from the list.' }, { status: 400 })

    const endsAt = typeof body.ends_at === 'string' ? new Date(body.ends_at) : null
    const now = Date.now()
    if (!endsAt || Number.isNaN(endsAt.getTime()) || typeof body.ends_at !== 'string' || body.ends_at.length > 40) {
      return NextResponse.json({ error: 'Choose the date the offer ends.' }, { status: 400 })
    }
    if (endsAt.getTime() <= now) return NextResponse.json({ error: 'The end date must be in the future.' }, { status: 400 })
    if (endsAt.getTime() > now + MAX_DAYS_AHEAD * DAY) return NextResponse.json({ error: `An offer can run for at most ${MAX_DAYS_AHEAD} days.` }, { status: 400 })

    const language = typeof body.template_language === 'string' && body.template_language.length <= 20 ? body.template_language : null
    let template: string | null = null
    let templateLanguage: string | null = null
    if (body.template !== undefined && body.template !== null && body.template !== '') {
      if (typeof body.template !== 'string' || body.template.length > 200) return NextResponse.json({ error: 'Choose a template from the list.' }, { status: 400 })
      const t = await prisma.messageTemplate.findFirst({
        where: { account_id: ctx.accountId, name: body.template, status: 'APPROVED', ...(language ? { language } : {}) },
        select: { name: true, language: true, body_text: true },
        orderBy: { language: 'asc' },
      })
      if (!t || (t.body_text.match(/\{\{\d+\}\}/g) ?? []).length > 1) {
        return NextResponse.json({ error: 'Choose an approved template with at most one variable (first name).' }, { status: 400 })
      }
      template = t.name
      templateLanguage = t.language
    }

    // A second click in another tab, or a retry after a timeout: the same running offer is not made twice.
    const same = await prisma.leadAgentOffer.findFirst({ where: { account_id: ctx.accountId, status: 'active', offer_text: text, ends_at: { gt: new Date(now) } }, select: { id: true } })
    if (same) return NextResponse.json({ ok: true, id: same.id, existing: true })

    const active = await prisma.leadAgentOffer.count({ where: { account_id: ctx.accountId, status: 'active', ends_at: { gt: new Date(now) } } })
    if (active >= MAX_ACTIVE_OFFERS) return NextResponse.json({ error: `At most ${MAX_ACTIVE_OFFERS} offers can run at once. End one first.` }, { status: 409 })

    const row = await prisma.leadAgentOffer.create({
      data: {
        account_id: ctx.accountId, offer_text: text, reasons, template, template_language: templateLanguage,
        ends_at: endsAt, status: 'active', created_by: ctx.userId,
      },
      select: { id: true },
    })
    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'lead_agent_offer', id: row.id },
      meta: { op: 'lead_agent_offer_create', reasons: reasons.length, template: template !== null, ends_at: endsAt.toISOString(), length: text.length },
    })
    return NextResponse.json({ ok: true, id: row.id })
  } catch (err) {
    return toErrorResponse(err)
  }
}
