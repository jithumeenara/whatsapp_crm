import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditConfigChange } from '@/lib/audit/config-change'
import { auditCtx } from '@/lib/audit'
import { findLockedConflicts, isAgentKey } from '@/lib/ai-agents/profile'
import { listVersions, restoreVersion } from '@/lib/ai-agents/profile-store'

/**
 * /api/ai-agents/[key]/versions
 *   GET   any signed-in member: the saved versions, newest first.
 *   POST  owners and admins only: { version } writes that old version back as
 *         a NEW version. Nothing is deleted.
 */

export async function GET(_req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    const ctx = await requireRole('viewer')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })
    const versions = await listVersions(ctx.accountId, key)
    return NextResponse.json({
      versions: versions.map((v) => ({ version: v.version, created_at: v.createdAt, summary: v.summary })),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { version?: unknown } | null
    const version = body?.version
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return NextResponse.json({ error: 'Choose a version to restore.' }, { status: 400 })
    }
    const r = await restoreVersion({ accountId: ctx.accountId, agentKey: key, userId: ctx.userId, version })
    if (!r.ok) {
      return NextResponse.json(
        { error: r.reason === 'not_found' ? 'That version was not found.' : 'That version could not be read, so nothing was changed.' },
        { status: r.reason === 'not_found' ? 404 : 422 },
      )
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: `ai_agent_${key}`,
      fields: ['restore'],
      meta: { agent: key, verb: 'restore', restored_version: version, new_version: r.stored.version },
    })
    return NextResponse.json({
      profile: r.stored.profile,
      version: r.stored.version,
      updated_at: r.stored.updatedAt,
      conflicts: findLockedConflicts(r.stored.profile),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
