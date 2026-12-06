import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { hasMinRole } from '@/lib/auth/roles'
import { buildKnowledgeInsights } from '@/lib/ai/knowledge-insights/insights'

/**
 * GET /api/ai-knowledge/insights?days=30
 *
 * Content gaps, topic health, unused and expiring entries, entries that
 * disagree, and the "this answer is wrong" count. Read from data the app
 * already holds, no model call. Owner, admin and supervisor, on the AI
 * Quality page. A supervisor is not shown entries meant for staff only.
 */
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  let accountId: string
  let scope: 'customer' | 'all'
  try {
    const ctx = await requirePageAccess('/ai-quality', 'supervisor')
    accountId = ctx.accountId
    // Staff-only entries (margins, supplier terms) are named only to admins and owners.
    scope = hasMinRole(ctx.role, 'admin') ? 'all' : 'customer'
  } catch (err) {
    return toErrorResponse(err)
  }
  const requested = Number(new URL(request.url).searchParams.get('days'))
  const days = Number.isFinite(requested) ? Math.min(365, Math.max(1, Math.round(requested))) : 30
  const to = new Date()
  const from = new Date(to.getTime() - days * 86_400_000)
  try {
    return NextResponse.json({ days, ...(await buildKnowledgeInsights({ accountId, from, to }, new Date(), scope)) })
  } catch (err) {
    console.error('[GET /api/ai-knowledge/insights]', err)
    return NextResponse.json({ error: 'Could not read the knowledge figures.' }, { status: 500 })
  }
}
