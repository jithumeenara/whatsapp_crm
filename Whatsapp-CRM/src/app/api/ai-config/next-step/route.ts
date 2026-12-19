import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { memorySettingsFor } from '@/lib/ai/conversation-memory-store'
import { nextStepSettingsFor, setNextStepSettings } from '@/lib/ai/next-step-store'
import { NEXT_STEP_MODES, type NextStepMode } from '@/lib/ai/next-step'
/**
 * GET / PUT /api/ai-config/next-step   { mode: 'off' | 'observe' | 'act' }
 *
 * The suggested next step (conversation-intelligence plan, S6;
 * lib/ai/next-step.ts). It is proposed in the same call as the
 * conversation notes, so it needs those on (`memoryOn`). Admin only, like
 * the rest of AI Config. `ready` is false until the AI assistant is set up.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, memory, ai] = await Promise.all([
    nextStepSettingsFor(accountId),
    memorySettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
  ])
  return { ...settings, memoryOn: memory.mode !== 'off', ready: Boolean(ai) }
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
    const mode = NEXT_STEP_MODES.find((m) => m === body?.mode) as NextStepMode | undefined
    if (!mode) return NextResponse.json({ error: 'Choose off, observe or act.' }, { status: 400 })
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (mode !== 'off' && (await memorySettingsFor(ctx.accountId)).mode === 'off') {
      return NextResponse.json({ error: 'Switch on "Conversation memory" first — the suggestion comes from those notes.' }, { status: 400 })
    }
    if (!(await setNextStepSettings(ctx.accountId, mode))) {
      return NextResponse.json({ error: 'This server needs an update before the next-step suggestion can be switched on (migration 238).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_next_step', fields: ['mode'], meta: { mode } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
