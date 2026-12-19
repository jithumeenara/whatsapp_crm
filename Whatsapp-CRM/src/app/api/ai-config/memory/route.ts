import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { memorySettingsFor, setMemorySettings } from '@/lib/ai/conversation-memory-store'
import { MEMORY_MODES, type MemoryMode } from '@/lib/ai/conversation-memory'
import { getProviderKeys } from '@/lib/ai/providers/registry'

/**
 * GET / PUT /api/ai-config/memory   { mode: 'off' | 'observe' | 'act' }
 *
 * Conversation memory (conversation-intelligence plan, S2;
 * lib/ai/conversation-memory*.ts). Admin only, like the rest of AI Config.
 * `ready` says whether it can run at all — it needs a Gemini key.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, ai] = await Promise.all([
    memorySettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { provider_keys: true } }),
  ])
  return { ...settings, ready: Boolean(ai && getProviderKeys(ai).gemini?.api_key) }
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
    const mode = MEMORY_MODES.find((m) => m === body?.mode) as MemoryMode | undefined
    if (!mode) {
      return NextResponse.json({ error: 'Choose off, observe or act.' }, { status: 400 })
    }
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setMemorySettings(ctx.accountId, { mode }))) {
      return NextResponse.json({ error: 'This server needs an update before memory can be switched on (migration 229).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_memory', fields: ['mode'], meta: { mode } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
