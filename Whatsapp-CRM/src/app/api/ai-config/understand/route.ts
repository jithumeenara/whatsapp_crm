import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { UNDERSTAND_MODES, setUnderstandSettings, understandSettingsFor, type UnderstandMode } from '@/lib/ai/turn-plan-store'

/**
 * GET / PUT /api/ai-config/understand   { mode: 'off' | 'observe' | 'act' }
 *
 * "Read the message first" (rebuild phase 2; lib/ai/turn-understand.ts and
 * turn-decide.ts): Off / Practice / On. Admin only, like the rest of AI
 * Config. `ready` is false until the AI assistant is set up.
 */

export const dynamic = 'force-dynamic'

const AVAILABLE: readonly UnderstandMode[] = ['off', 'observe']

async function view(accountId: string) {
  const [settings, ai] = await Promise.all([
    understandSettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
  ])
  return { mode: settings.mode, ready: Boolean(ai) }
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await req.json().catch(() => null)) as { mode?: unknown } | null
    const mode = UNDERSTAND_MODES.find((m) => m === body?.mode) as UnderstandMode | undefined
    if (!mode) return NextResponse.json({ error: 'Choose off or practice.' }, { status: 400 })
    // On (replies follow the plan) is not built yet: Practice first, for a week.
    if (!AVAILABLE.includes(mode)) return NextResponse.json({ error: 'On is not available yet. Use Practice first.' }, { status: 400 })
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setUnderstandSettings(ctx.accountId, mode))) {
      return NextResponse.json({ error: 'This server needs an update before this can be switched on (migration 230).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_understand', fields: ['mode'], meta: { mode } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
