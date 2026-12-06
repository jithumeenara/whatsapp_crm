import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { INDUSTRY_TEMPLATES, isAgentKey } from '@/lib/ai-agents/profile'

/**
 * GET /api/ai-agents/[key]/templates — the industry starting points, for any
 * signed-in member. Nothing is saved by reading them.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    await requireRole('viewer')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })
    return NextResponse.json({ templates: INDUSTRY_TEMPLATES })
  } catch (err) {
    return toErrorResponse(err)
  }
}
