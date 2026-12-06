import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditConfigChange } from '@/lib/audit/config-change'
import { auditCtx } from '@/lib/audit'
import { DEFAULT_PROFILE, findLockedConflicts, isAgentKey, pickProfileFields } from '@/lib/ai-agents/profile'
import { loadStoredProfile, saveProfileFromBody } from '@/lib/ai-agents/profile-store'

/**
 * /api/ai-agents/[key]/profile
 *   GET  any signed-in member of the account: what the business told this agent.
 *   PUT  owners and admins only: save it. Fields left out keep their stored
 *        value, so training and alerts can be saved separately. A training
 *        save may carry the `version` the screen showed; if someone saved
 *        training since, the answer is 409 and nothing is written. The answer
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
    const picked = pickProfileFields(body)
    if (!picked) return NextResponse.json({ error: 'Send the profile as JSON.' }, { status: 400 })

    // The version the screen was showing. Only a training save is checked against it.
    const sent = (body as Record<string, unknown>).version
    if (sent !== undefined && (typeof sent !== 'number' || !Number.isInteger(sent) || sent < 0)) {
      return NextResponse.json({ error: 'The version must be a whole number.' }, { status: 400 })
    }

    // The stored row is read and the body checked against it inside the save,
    // so a training save and an alerts save cannot overwrite each other.
    const r = await saveProfileFromBody({ accountId: ctx.accountId, agentKey: key, userId: ctx.userId, body: picked, expectedVersion: sent })
    if (!r.ok) {
      if (r.reason === 'stale') {
        return NextResponse.json({ error: 'Someone else saved a newer version — reload to see it.', current_version: r.currentVersion }, { status: 409 })
      }
      return NextResponse.json({ error: r.error }, { status: 400 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: `ai_agent_${key}`,
      before: r.before as unknown as Record<string, unknown>,
      after: r.stored.profile as unknown as Record<string, unknown>,
      meta: { agent: key, version: r.stored.version },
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
