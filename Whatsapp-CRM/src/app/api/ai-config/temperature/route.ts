import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { memorySettingsFor } from '@/lib/ai/conversation-memory-store'
import { setTemperatureSettings, temperatureSettingsFor } from '@/lib/ai/temperature-store'
import { TEMPERATURE_MODES, type TemperatureMode } from '@/lib/ai/temperature'
/**
 * GET / PUT /api/ai-config/temperature   { mode: 'off' | 'observe' | 'act' }
 *
 * Lead temperature (conversation-intelligence plan, S5;
 * lib/ai/temperature.ts). It is read in the same call as the conversation
 * notes, so it needs those on (`memoryOn`). Admin only, like the rest of
 * AI Config. `ready` is false until the AI assistant is set up.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, memory, ai] = await Promise.all([
    temperatureSettingsFor(accountId),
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
    const mode = TEMPERATURE_MODES.find((m) => m === body?.mode) as TemperatureMode | undefined
    if (!mode) return NextResponse.json({ error: 'Choose off, observe or act.' }, { status: 400 })
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (mode !== 'off' && (await memorySettingsFor(ctx.accountId)).mode === 'off') {
      return NextResponse.json({ error: 'Switch on "Conversation memory" first — the reading comes from those notes.' }, { status: 400 })
    }
    if (!(await setTemperatureSettings(ctx.accountId, { mode }))) {
      return NextResponse.json({ error: 'This server needs an update before lead temperature can be switched on (migration 237).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_temperature', fields: ['mode'], meta: { mode } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
