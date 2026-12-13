import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { dataStoreMember, rowRank } from '@/lib/data-store/access'
import { isUuid } from '@/lib/uuid'
import { parseFormConfig } from '@/lib/data-store/public-form'
import { cleanBatchPatch, sharedEditableFields, withoutSensitive } from '@/lib/data-store/batch-edit'
import { groupActive } from '@/lib/data-store/form-group'
import { checkRecordData } from '@/lib/data-store/record-data'
import { scheduleKnowledgeRefresh } from '@/lib/ai/knowledge-refresh'
import { afterRecordsChanged } from '@/lib/data-store/record-events'
import { dispatchWebhooks } from '@/lib/webhooks/deliver'
import { audit, auditCtx } from '@/lib/audit'

/**
 * One group of a public form: the rows sharing a batch id (migration 149).
 *
 *   GET    the people of the group, without ID numbers or bank details, and
 *          the fields that can be changed for all of them together
 *   PATCH  change those shared fields on every row of the group at once
 *
 * Every query is scoped by account, table and batch. Only fields asked once
 * on the form (not per person, not sensitive) are accepted, copied one by one.
 */

/** A group is at most GROUP_HARD_MAX (50) people; the reads allow far more so the UPDATE and what is read back always cover the same rows. */
const BATCH_ROWS_MAX = 1000

type Params = { params: Promise<{ id: string; batchId: string }> }

async function load(method: string, tableId: string, batchId: string) {
  if (!isUuid(tableId) || !isUuid(batchId)) return { ok: false as const, status: 400, body: { error: 'That group could not be found.' } }
  const member = await dataStoreMember(rowRank(method))
  if (!member.ok) return member
  const ctx = member.ctx
  const table = await prisma.dataTable.findFirst({
    where: { id: tableId, account_id: ctx.accountId },
    select: { id: true, name: true, form_config: true },
  })
  if (!table) return { ok: false as const, status: 404, body: { error: 'Table not found.' } }
  const fields = await prisma.dataField.findMany({
    where: { table_id: tableId, account_id: ctx.accountId },
    select: { field_key: true, label: true, field_type: true, options: true },
  })
  const config = parseFormConfig(table.form_config, fields.map((f) => f.field_key))
  // Group sign-up switched off: no row is known to be "asked once", so
  // nothing is changed for everyone (a name would overwrite every person).
  const editable = groupActive(config.group) ? sharedEditableFields(fields, config.group.person_keys) : []
  return { ok: true as const, ctx, table, fields, editable }
}

export async function GET(req: Request, { params }: Params) {
  try {
    const { id: tableId, batchId } = await params
    const g = await load(req.method, tableId, batchId)
    if (!g.ok) return NextResponse.json(g.body, { status: g.status })
    const rows = await prisma.dataRecord.findMany({
      where: { account_id: g.ctx.accountId, table_id: tableId, batch_id: batchId },
      orderBy: { batch_index: 'asc' },
      take: BATCH_ROWS_MAX,
      select: { id: true, batch_index: true, data: true, created_at: true, updated_at: true },
    })
    return NextResponse.json({
      records: rows.map((r) => ({ ...r, data: withoutSensitive((r.data ?? {}) as Record<string, unknown>, g.fields) })),
      editable: g.editable.map((f) => ({ field_key: f.field_key, label: f.label, field_type: f.field_type })),
    })
  } catch (err) {
    console.error('[GET /api/data-tables/[id]/batches/[batchId]]', err)
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 })
  }
}

export async function PATCH(req: Request, { params }: Params) {
  try {
    const { id: tableId, batchId } = await params
    const g = await load(req.method, tableId, batchId)
    if (!g.ok) return NextResponse.json(g.body, { status: g.status })

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 })
    const clean = cleanBatchPatch((body as { values?: unknown }).values, g.editable)
    if (!clean.ok) return NextResponse.json({ error: clean.error }, { status: 400 })
    const checked = checkRecordData(clean.patch, g.fields)
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })

    // One statement, scoped by account, table and batch: all rows or none,
    // and a value another request changed meanwhile is merged, not replaced.
    const updated = await prisma.$executeRaw(Prisma.sql`
      UPDATE data_records
         SET data = COALESCE(data, '{}'::jsonb) || ${JSON.stringify(checked.data)}::jsonb,
             updated_at = now()
       WHERE account_id = ${g.ctx.accountId}::uuid
         AND table_id = ${tableId}::uuid
         AND batch_id = ${batchId}::uuid`)
    if (!updated) return NextResponse.json({ error: 'That group has no rows in this table.' }, { status: 404 })

    scheduleKnowledgeRefresh(g.ctx.accountId, tableId)
    afterRecordsChanged(tableId, g.ctx.accountId)

    const rows = await prisma.dataRecord.findMany({
      where: { account_id: g.ctx.accountId, table_id: tableId, batch_id: batchId },
      orderBy: { batch_index: 'asc' },
      take: BATCH_ROWS_MAX,
      select: { id: true, batch_index: true, data: true, created_at: true, updated_at: true },
    })
    for (const r of rows) {
      dispatchWebhooks(g.ctx.accountId, 'record.updated', tableId, {
        id: r.id,
        data: r.data as Record<string, unknown>,
        created_at: r.created_at.toISOString(),
        updated_at: r.updated_at.toISOString(),
      }, g.table.name)
    }

    // Field NAMES and a count only — never the values.
    await audit(auditCtx(req, g.ctx), {
      action: 'record.updated',
      target: { type: 'data_record', id: batchId, label: g.table.name },
      changes: null,
      meta: { table_id: tableId, batch_id: batchId, rows: updated, fields: Object.keys(checked.data) },
    })

    return NextResponse.json({
      updated,
      records: rows.map((r) => ({ ...r, data: withoutSensitive((r.data ?? {}) as Record<string, unknown>, g.fields) })),
    })
  } catch (err) {
    console.error('[PATCH /api/data-tables/[id]/batches/[batchId]]', err)
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 })
  }
}
