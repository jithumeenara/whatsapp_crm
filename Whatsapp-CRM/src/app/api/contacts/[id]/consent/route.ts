import { NextRequest, NextResponse } from "next/server"
import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/db"
import { requireRole, toErrorResponse } from "@/lib/auth/account"
import { businessTimezone } from "@/lib/ai/human-date"

/**
 * GET /api/contacts/[id]/consent   (Lead AI step 7c)
 *
 * When and how this person agreed to offers or stopped them, newest first,
 * from contact_consent_events (migrations 240 + 250), including records of
 * contacts that were merged into this one. Read-only: the history is never
 * changed. Who changed it is a name only, for changes a team member made.
 * The first contact (when the person first reached the business) is the
 * start of the story.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIMIT = 100
const MAX_HOPS = 5
const MAX_CONTACTS = 50

type Row = { status: string; source: string; at: Date; changed_by: string | null }

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole("viewer")
    const { id } = await params
    if (!UUID.test(id)) return NextResponse.json({ error: "Contact not found" }, { status: 404 })

    const contact = await prisma.contact.findFirst({
      where: { id, account_id: ctx.accountId },
      select: { id: true, created_at: true },
    })
    if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 })

    // Contacts merged into this one, also in several steps (A into B, then B into C).
    const ids = [id]
    let firstAt = contact.created_at
    let frontier = [id]
    for (let hop = 0; hop < MAX_HOPS && frontier.length && ids.length < MAX_CONTACTS; hop++) {
      const merged = await prisma.contact.findMany({
        where: { account_id: ctx.accountId, merged_into_contact_id: { in: frontier } },
        select: { id: true, created_at: true },
        take: MAX_CONTACTS - ids.length,
      })
      frontier = merged.map((m) => m.id).filter((x) => !ids.includes(x))
      ids.push(...frontier)
      for (const m of merged) if (m.created_at < firstAt) firstAt = m.created_at
    }
    const rows = await readEvents(ctx.accountId, ids)

    const who = [...new Set(rows.map((r) => r.changed_by).filter((x): x is string => !!x))]
    const people = who.length
      ? await prisma.profile.findMany({ where: { account_id: ctx.accountId, user_id: { in: who } }, select: { user_id: true, full_name: true } })
      : []
    const nameOf = new Map(people.map((p) => [p.user_id, (p.full_name ?? "").trim() || "A team member"]))

    return NextResponse.json({
      timeZone: await businessTimezone(ctx.accountId),
      firstContactAt: firstAt.toISOString(),
      more: rows.length >= LIMIT,
      events: rows.map((r) => ({
        status: r.status === "opted_out" ? "opted_out" : "opted_in",
        source: r.source,
        at: r.at.toISOString(),
        by: r.changed_by ? nameOf.get(r.changed_by) ?? "a former team member" : null,
      })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Newest first. A server without migration 250 still shows the history, without names. */
async function readEvents(accountId: string, ids: string[]): Promise<Row[]> {
  const inIds = Prisma.join(ids.map((x) => Prisma.sql`${x}::uuid`))
  try {
    return await prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT status, source, at, changed_by FROM contact_consent_events
       WHERE account_id = ${accountId}::uuid AND contact_id IN (${inIds})
       ORDER BY at DESC, created_at DESC LIMIT ${LIMIT}`)
  } catch (err) {
    console.warn("[consent] history with names not read:", err instanceof Error ? err.message : err)
  }
  try {
    return await prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT status, source, at, NULL::uuid AS changed_by FROM contact_consent_events
       WHERE account_id = ${accountId}::uuid AND contact_id IN (${inIds})
       ORDER BY at DESC, created_at DESC LIMIT ${LIMIT}`)
  } catch (err) {
    console.error("[consent] history not read:", err instanceof Error ? err.message : err)
    return []
  }
}
