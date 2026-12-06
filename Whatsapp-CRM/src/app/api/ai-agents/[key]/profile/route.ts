import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditConfigChange } from '@/lib/audit/config-change'
import { auditCtx } from '@/lib/audit'
import { DEFAULT_PROFILE, findLockedConflicts, isAgentKey, normalizeProfile } from '@/lib/ai-agents/profile'
import { loadStoredProfile, saveProfile } from '@/lib/ai-agents/profile-store'

/**
 * /api/ai-agents/[key]/profile
 *   GET  any signed-in member of the account: what the business told this agent.
 *   PUT  owners and admins only: save it. Fields left out keep their stored
 *        value, so training and alerts can be saved separately. The answer
 *        carries plain-English warnings for any line that asks to break a
 *        locked rule (those lines are ignored by the agent).
 *
 * The profile is always read and written under the caller's own account.
 */

export async function GET(_req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    const ctx = await requireRole('viewer')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })
    const stored = await loadStoredProfile(ctx.accountId, key)
    const profile = stored?.profile ?? DEFAULT_PROFILE
    return NextResponse.json({
      profile,
      version: stored?.version ?? 0,
      updated_at: stored?.updatedAt ?? null,
      conflicts: findLockedConflicts(profile),
      can_edit: ctx.role === 'owner' || ctx.role === 'admin',
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as unknown
    const before = (await loadStoredProfile(ctx.accountId, key))?.profile ?? DEFAULT_PROFILE
    const result = normalizeProfile(body, before)
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 })

    const stored = await saveProfile({ accountId: ctx.accountId, agentKey: key, userId: ctx.userId, profile: result.profile })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: `ai_agent_${key}`,
      before: before as unknown as Record<string, unknown>,
      after: result.profile as unknown as Record<string, unknown>,
      meta: { agent: key, version: stored.version },
    })
    return NextResponse.json({
      profile: stored.profile,
      version: stored.version,
      updated_at: stored.updatedAt,
      conflicts: findLockedConflicts(stored.profile),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
