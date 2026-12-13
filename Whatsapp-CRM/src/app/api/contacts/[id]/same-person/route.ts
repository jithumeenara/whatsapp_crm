import { NextRequest, NextResponse } from "next/server"
import { requireRoleOrApiKey, toErrorResponse } from "@/lib/auth/account"
import { prisma } from "@/lib/db"
import { findSamePerson } from "@/lib/contacts/same-person"

/**
 * GET /api/contacts/<id>/same-person
 *
 * Other contacts in this workspace that may be the same person as this
 * one — a typed number that is another contact's number (human-like AI
 * plan 1b, item 2). A hint only: merging stays a person's choice, through
 * Find duplicates' own merge. Agents and up, like Find duplicates.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRoleOrApiKey(req, "agent")
    const { id } = await params
    if (!UUID.test(id)) return NextResponse.json({ error: "Not a contact id." }, { status: 400 })
    const matches = await findSamePerson(prisma, ctx.accountId, id)
    return NextResponse.json({
      matches: matches.map((m) => ({ id: m.id, name: m.name, phone: m.phone, reasons: m.reasons, keep: m.keep })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
