import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { styleSettingsFor, setStyleSettings } from '@/lib/ai/reply-style-store'
import { STYLE_MODES, type StyleMode } from '@/lib/ai/reply-style'
/**
 * GET / PUT /api/ai-config/style   { checks: 'off' | 'observe' | 'act' }
 *
 * Reply style checks (conversation-intelligence plan, S3; lib/ai/reply-style.ts):
 * one question per message, the customer's own script, no hello mid-chat.
 * Admin only, like the rest of AI Config. `ready` is false until the AI
 * assistant is set up.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, ai] = await Promise.all([
    styleSettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
  ])
  return { ...settings, ready: Boolean(ai) }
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
    const body = (await req.json().catch(() => null)) as { checks?: unknown } | null
    const checks = STYLE_MODES.find((m) => m === body?.checks) as StyleMode | undefined
    if (!checks) {
      return NextResponse.json({ error: 'Choose off, observe or act.' }, { status: 400 })
    }
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setStyleSettings(ctx.accountId, { checks }))) {
      return NextResponse.json({ error: 'This server needs an update before style checks can be switched on (migration 230).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_style', fields: ['checks'], meta: { checks } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
