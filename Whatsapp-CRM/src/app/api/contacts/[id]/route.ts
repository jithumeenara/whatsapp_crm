import { NextRequest, NextResponse } from "next/server"
import { requireRoleOrApiKey, toErrorResponse } from "@/lib/auth/account"
import { staffSetConsent } from "@/lib/broadcasts/opt-out"
import { prisma } from "@/lib/db"
import { normalizePhone } from "@/lib/whatsapp/phone-utils"
import { checkEmail, checkPhone, isPlaceholderPhone } from "@/lib/contacts/validate"
import { isUniqueViolation } from "@/lib/contacts/dedupe"
import { contactDetailsPatch } from "@/lib/leads/contact-details"
import { emitToAccount } from "@/lib/socket"
import { audit, auditCtx } from "@/lib/audit"
import { contactAuditChange } from "@/lib/audit/contact-fields"

/**
 * GET /api/contacts/[id]
 * Returns a contact with its tags and notes.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, "viewer")
    const { id } = await params

    const contact = await prisma.contact.findFirst({
      where: { id, account_id: ctx.accountId },
    })
    if (!contact) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    const [contactTags, notes] = await Promise.all([
      prisma.contactTag.findMany({
        where: { contact_id: id },
        include: { tag: true },
      }),
      prisma.contactNote.findMany({
        where: { contact_id: id },
        orderBy: { created_at: "desc" },
        // Notes previously showed only text + timestamp — no way to tell
        // which agent/admin/supervisor actually wrote it. Join through to
        // the creator's display name + account role (User has no name
        // field itself; Profile.full_name is the real display name).
        include: {
          user: {
            select: {
              email: true,
              profile: { select: { full_name: true, account_role: true } },
            },
          },
        },
      }),
    ])

    const tags = contactTags.map((ct) => ({
      ...ct.tag,
      contact_tag_id: ct.id,
    }))

    const shapedNotes = notes.map(({ user, ...note }) => ({
      ...note,
      created_by_name: user.profile?.full_name || user.email,
      created_by_role: user.profile?.account_role ?? null,
    }))

    return NextResponse.json({ contact, tags, notes: shapedNotes })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/contacts/[id]
 * Archives a contact: hidden from lists, every conversation, lead, deal
 * and payment kept. A message from them brings the contact back
 * (migration 146 trigger); so does Restore (POST …/restore).
 *
 * DELETE /api/contacts/[id]?permanent=1 — owner only, archived contacts
 * only — removes the person and their history for good (a data-removal
 * request: archive first, then delete for good).
 */
/** A deadlock, write conflict or transaction timeout: nothing was changed,
 *  and the same request can simply be tried again. */
function isBusyError(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null
  if (!e || typeof e !== "object") return false
  return e.code === "P2034" || e.code === "P2028" || e.code === "40P01" || e.meta?.code === "40P01"
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, "agent")
    const { id } = await params
    const permanent = req.nextUrl.searchParams.get("permanent") === "1"

    const contact = await prisma.contact.findFirst({
      where: { id, account_id: ctx.accountId },
      select: { id: true },
    })
    if (!contact) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    if (!permanent) {
      const archived = await prisma.contact.updateMany({
        where: { id, account_id: ctx.accountId, archived_at: null },
        data: { archived_at: new Date(), archived_by: ctx.userId },
      })
      if (archived.count > 0) {
        await audit(auditCtx(req, ctx), { action: "record.archived", target: { type: "contact", id, label: null } })
      }
      // Their leads leave open alerts and the Leads list on screen.
      const leads = await prisma.lead.findMany({ where: { contact_id: id }, select: { id: true } })
      for (const lead of leads) {
        emitToAccount(ctx.accountId, 'lead', { eventType: 'DELETE', new: null, old: { id: lead.id } })
      }
      return NextResponse.json({ ok: true, archived: true })
    }

    if (ctx.role !== "owner") {
      return NextResponse.json(
        { error: "Only the account owner can delete a contact and its history for good. Archive it instead." },
        { status: 403 },
      )
    }

    // Collected inside the transaction, announced outside it.
    let removedLeadIds: string[] = []

    let deleted: "gone" | "active" | "deleted" | undefined
    try {
    deleted = await prisma.$transaction(async (tx) => {
      // ── Hold the contact still while it is taken apart ────────────
      //
      // The ownership check above runs outside the transaction, and the
      // lead collection below runs inside it — leaving a window where a
      // message arriving on the webhook can create a lead after the
      // list has been taken but before the contact is deleted. That
      // lead would survive with a null contact: an orphan, which is the
      // exact thing the explicit lead cleanup here exists to prevent.
      //
      // FOR UPDATE closes it. Inserting a row that references a contact
      // takes FOR KEY SHARE on that contact, and FOR UPDATE conflicts
      // with it — so a concurrent lead insert waits until this
      // transaction ends, by which point the contact is gone and the
      // insert fails on its own foreign key rather than succeeding into
      // nothing.
      //
      // It also re-checks account_id inside the transaction, so the
      // authorisation and the deletion are no longer two separate
      // moments.
      const locked = await tx.$queryRaw<Array<{ id: string; archived_at: Date | null }>>`
        SELECT id, archived_at FROM contacts
        WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid
        FOR UPDATE
      `
      // Already gone (another tab, a double request): nothing to delete
      // and nothing to audit.
      if (locked.length === 0) return "gone" as const
      // For good is only for archived contacts (owner, 2026-12-21). One who
      // messaged back is active again (migration 146 trigger); checked here,
      // under the lock, so that message cannot land between check and delete.
      if (locked[0].archived_at === null) return "active" as const
      // Their conversations too, now rather than in the cascade at the
      // end: a customer message inserted meanwhile then waits here and
      // fails on its foreign key after commit, instead of deadlocking with
      // the cascade (security review 2026-12-21).
      await tx.$queryRaw`
        SELECT id FROM conversations
        WHERE contact_id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid
        FOR UPDATE
      `

      // FlowRun.last_prompt_message_id is a nullable FK to Message with
      // onDelete:SetNull, but the database-level cascade order can race:
      // contact→conversation→message cascade deletes messages before
      // PostgreSQL has a chance to null the FK on flow_runs, causing a
      // constraint violation. Explicitly null + delete flow_runs first.
      await tx.flowRun.updateMany({
        where: { contact_id: id },
        data: { last_prompt_message_id: null },
      })
      await tx.flowRun.deleteMany({ where: { contact_id: id } })

      await tx.broadcastRecipient.deleteMany({ where: { contact_id: id } })
      await tx.deal.deleteMany({ where: { contact_id: id } })
      await tx.task.deleteMany({ where: { contact_id: id } })
      await tx.followUp.deleteMany({ where: { contact_id: id } })

      // ── The leads go too ─────────────────────────────────────────
      //
      // They did not, until now. Lead.contact_id is SetNull, so
      // deleting somebody left their enquiries behind with no contact
      // attached: rows that still counted in every total on the Leads
      // page and in the funnel, that an agent could open and be told to
      // call somebody whose number had been erased, and that no search
      // for that person would ever find again.
      //
      // An orphan is worse than either keeping the lead or removing it,
      // because it is the only one of the three that nobody can act on
      // and nobody can see is broken. Somebody deleting a contact means
      // "remove this person from my CRM", and a lead is part of that
      // person.
      //
      // Activities hang off leads with SetNull as well, so they are
      // removed explicitly for the same reason — a timeline entry
      // pointing at a lead that no longer exists is unreadable by
      // definition.
      const leadIds = (
        await tx.lead.findMany({ where: { contact_id: id }, select: { id: true } })
      ).map((l) => l.id)
      removedLeadIds = leadIds

      if (leadIds.length > 0) {
        await tx.leadActivity.deleteMany({ where: { lead_id: { in: leadIds } } })
        await tx.followUp.deleteMany({ where: { lead_id: { in: leadIds } } })
        await tx.task.deleteMany({ where: { lead_id: { in: leadIds } } })
        await tx.lead.deleteMany({ where: { id: { in: leadIds } } })
      }
      await tx.leadActivity.deleteMany({ where: { contact_id: id } })

      await tx.contact.delete({ where: { id } })
      return "deleted" as const
      // Years of messages can take longer than Prisma's 5-second default.
    }, { timeout: 30_000 })
    } catch (err) {
      if (isBusyError(err)) {
        console.error("[contacts] delete for good: contact busy", err)
        return NextResponse.json(
          { error: "This contact was busy (a message may have just arrived). Nothing was deleted; try again." },
          { status: 503 },
        )
      }
      throw err
    }
    if (deleted === "gone") {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }
    if (deleted === "active") {
      return NextResponse.json(
        { error: "This contact is active again (they messaged after being archived). Archive them first, then delete for good." },
        { status: 409 },
      )
    }

    await audit(auditCtx(req, ctx), {
      action: "record.deleted",
      target: { type: "contact", id, label: null },
      meta: { permanent: true, leads_removed: removedLeadIds.length },
    })

    // Announced after the transaction commits, never inside it.
    //
    // A listener that reacted to a rollback would remove a lead from
    // the screen that is still in the database, and the screen would be
    // wrong until a reload. The cost of announcing late is a second;
    // the cost of announcing wrongly is somebody not calling a customer
    // who is still waiting.
    //
    // Deleting a contact takes their leads with it, and those leads may
    // be sitting in somebody's waiting-to-be-picked-up alert right now.
    // Without this they stay there, pointing at rows that no longer
    // exist — which is what a test deletion showed.
    for (const leadId of removedLeadIds) {
      emitToAccount(ctx.accountId, 'lead', {
        eventType: 'DELETE',
        new: null,
        old: { id: leadId },
      })
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * PATCH /api/contacts/[id]
 * Updates a contact belonging to the current account.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireRoleOrApiKey(req, "agent")
    const { id } = await params
    const body = await req.json().catch(() => null)
    if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })

    const contact = await prisma.contact.findFirst({
      where: { id, account_id: ctx.accountId },
      select: {
        id: true, phone: true, email: true, alternate_phone: true, name: true, company: true,
        avatar_url: true, opt_in_status: true, gender: true, age: true, address: true,
      },
    })
    if (!contact) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    const allowed = ["phone", "name", "email", "company", "avatar_url", "alternate_phone", "opt_in_status"] as const
    const data: Record<string, string | null> = {}
    for (const k of allowed) {
      if (k in body) data[k] = typeof body[k] === "string" ? body[k].trim() || null : body[k] ?? null
    }
    // Gender, age and address: checked, an empty value clears.
    const details = contactDetailsPatch(body as Record<string, unknown>)
    if ("error" in details) return NextResponse.json({ error: details.error }, { status: 400 })

    // Phone and email are checked only when they change. What is already
    // stored stays saveable as it is — an Instagram contact's id, an
    // email-only contact's "email:" placeholder — so editing a name never
    // fails on a value nobody touched.
    if ("phone" in data && data.phone !== contact.phone) {
      if (!data.phone) {
        // An email-only contact has no number to give; keep its identity.
        if (isPlaceholderPhone(contact.phone)) delete data.phone
        else return NextResponse.json({ error: "Phone is required." }, { status: 400 })
      } else {
        const p = checkPhone(data.phone)
        if (!p.ok) return NextResponse.json({ error: p.error }, { status: 400 })
        data.phone = p.value
      }
    }
    if ("alternate_phone" in data && data.alternate_phone && data.alternate_phone !== contact.alternate_phone) {
      const p = checkPhone(data.alternate_phone)
      if (!p.ok) return NextResponse.json({ error: `Alternate phone: ${p.error}` }, { status: 400 })
      data.alternate_phone = p.value
    }
    if ("email" in data && data.email && data.email !== contact.email) {
      const e = checkEmail(data.email)
      if (!e.ok) return NextResponse.json({ error: e.error }, { status: 400 })
      data.email = e.value
    }
    // Keep phone_normalized in sync so the unique index stays valid
    if ("phone" in data && data.phone) {
      data.phone_normalized = normalizePhone(data.phone)
    }
    // Matches the contacts_opt_in_status_check CHECK constraint — reject
    // early with a clear error instead of a raw DB constraint violation.
    if (data.opt_in_status && !["unknown", "opted_in", "opted_out"].includes(data.opt_in_status)) {
      return NextResponse.json({ error: "Invalid opt_in_status" }, { status: 400 })
    }
    // Step 7c: consent goes through its own path, so the history says who changed it.
    // Only from the status the person saw: a STOP that arrived while the page was open is
    // never undone by a save. Once known, it never goes back to "unknown".
    let consent: "opted_in" | "opted_out" | null = null
    const consentFrom = contact.opt_in_status ?? "unknown"
    if ("opt_in_status" in data) {
      const next = data.opt_in_status
      delete data.opt_in_status
      const seen = typeof body.opt_in_status_from === "string" ? body.opt_in_status_from : null
      if (next && next !== consentFrom) {
        if (seen !== null && seen !== consentFrom) {
          return NextResponse.json({ error: "This person's consent changed while you were editing (they may have replied STOP). Close and open the contact to see it." }, { status: 409 })
        }
        // An old page (before 7c) or an integration that did not say what it saw: it may be
        // sending a status read before the customer replied STOP. Undoing a STOP needs proof.
        if (seen === null && consentFrom === "opted_out" && next === "opted_in") {
          return NextResponse.json({ error: "This person stopped offers. Close and open the contact, then choose Opted in only if they agreed again." }, { status: 409 })
        }
        if (next === "unknown") {
          return NextResponse.json({ error: "Consent cannot go back to Unknown. Choose Opted in only if the person agreed again." }, { status: 400 })
        }
        consent = next as "opted_in" | "opted_out"
      }
    }

    let consentChanged = false
    try {
      // Consent first: if a STOP/START landed meanwhile, nothing is saved and the person is told.
      const viaKey = "apiKeyId" in ctx && Boolean((ctx as { apiKeyId?: string | null }).apiKeyId)
      consentChanged = consent
        ? await staffSetConsent({ accountId: ctx.accountId, contactId: id, status: consent, from: consentFrom, userId: ctx.userId, source: viaKey ? "api" : "staff" })
        : false
      if (consent && !consentChanged) {
        return NextResponse.json({ error: "This person's consent changed while you were editing (they may have replied STOP). Close and open the contact to see it." }, { status: 409 })
      }
      const updated = await prisma.contact.update({ where: { id }, data: { ...data, ...details } })
      // Personal fields (name, phone, email, address…): names only, never
      // the values; opt-in status keeps its before/after.
      const change = contactAuditChange(
        contact as unknown as Record<string, unknown>,
        { ...data, ...details, ...(consentChanged ? { opt_in_status: consent } : {}) },
        // Derived from phone; the phone change already says it.
        [...Object.keys(data), ...Object.keys(details), ...(consentChanged ? ["opt_in_status"] : [])].filter((k) => k !== "phone_normalized"),
      )
      await audit(auditCtx(req, ctx), {
        action: "record.updated",
        target: { type: "contact", id, label: null },
        changes: change.changes,
        meta: change.fields.length ? { fields: change.fields } : null,
      })
      return NextResponse.json({ contact: updated })
    } catch (err) {
      if (isUniqueViolation(err)) {
        if (consentChanged) {
          // The consent change already went through: record it and say so, so nobody thinks it did not.
          const change = contactAuditChange(contact as unknown as Record<string, unknown>, { opt_in_status: consent }, ["opt_in_status"])
          await audit(auditCtx(req, ctx), { action: "record.updated", target: { type: "contact", id, label: null }, changes: change.changes, meta: change.fields.length ? { fields: change.fields } : null })
          return NextResponse.json({ error: "Consent was saved. The other changes were not: another contact already has this phone number." }, { status: 409 })
        }
        return NextResponse.json({ error: "Another contact already has this phone number." }, { status: 409 })
      }
      throw err
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
