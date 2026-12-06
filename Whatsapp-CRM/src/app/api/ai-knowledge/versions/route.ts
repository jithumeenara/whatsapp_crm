import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { getVersion, listVersions, snapshotItemVersion } from '@/lib/ai/knowledge-insights/versions'

/**
 * Earlier contents of a text, document or Q&A entry (last 20).
 *
 *   GET  ?item_id=            the list, newest first, without bodies
 *   GET  ?item_id=&version_id= one version in full (for Restore)
 *   POST { item_id }          keep what the entry holds now, before an edit
 *
 * Restoring is done by the browser: it takes a snapshot, then writes the
 * chosen version back through PATCH /api/ai-knowledge/[id], so the usual
 * validation, retraining and audit entry all apply. Admin and above, like
 * the edit itself.
 */
export const dynamic = 'force-dynamic'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function ownedItem(accountId: string, itemId: string) {
  return prisma.aiKnowledgeItem.findFirst({ where: { id: itemId, account_id: accountId }, select: { id: true } })
}

export async function GET(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const url = new URL(req.url)
    const itemId = url.searchParams.get('item_id') ?? ''
    if (!UUID.test(itemId) || !(await ownedItem(ctx.accountId, itemId))) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const versionId = url.searchParams.get('version_id')
    if (versionId) {
      if (!UUID.test(versionId)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
      const v = await getVersion(ctx.accountId, itemId, versionId)
      return v ? NextResponse.json({ version: v }) : NextResponse.json({ error: 'Not found.' }, { status: 404 })
    }
    return NextResponse.json({ versions: await listVersions(ctx.accountId, itemId) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await req.json().catch(() => null)) as { item_id?: unknown } | null
    const itemId = typeof body?.item_id === 'string' ? body.item_id : ''
    if (!UUID.test(itemId) || !(await ownedItem(ctx.accountId, itemId))) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const id = await snapshotItemVersion(ctx.accountId, itemId, ctx.userId)
    if (id) {
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'knowledge_source', id: itemId, label: null },
        meta: { op: 'version_kept' },
      })
    }
    return NextResponse.json({ saved: id !== null, id })
  } catch (err) {
    return toErrorResponse(err)
  }
}
