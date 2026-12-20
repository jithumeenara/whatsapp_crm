import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { emergencySettingsFor, setEmergencySettings } from '@/lib/ai/emergency-store'
import { EMERGENCY_LIMITS, LINE_PATTERN } from '@/lib/ai/emergency'
/**
 * GET / PUT /api/ai-config/emergency   { enabled, line, message }
 *
 * Medical emergency messages (conversation-intelligence plan, S7;
 * lib/ai/emergency.ts): a customer describing chest pain, breathing
 * trouble, heavy bleeding… gets the emergency number at once, before the
 * AI, and the chat goes to a person. Admin only.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, ai] = await Promise.all([
    emergencySettingsFor(accountId),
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
    const text = await req.text().catch(() => '')
    if (text.length > 4000) return NextResponse.json({ error: 'This is too long to store.' }, { status: 413 })
    let body: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(text) as unknown
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
    } catch {
      body = null
    }
    if (!body || typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'Say whether it is on or off.' }, { status: 400 })
    if (body.line !== undefined && typeof body.line !== 'string') return NextResponse.json({ error: 'The emergency number must be text.' }, { status: 400 })
    if (body.message !== undefined && typeof body.message !== 'string') return NextResponse.json({ error: 'The message must be text.' }, { status: 400 })

    // Field by field.
    const line = ((body.line as string | undefined) ?? '').trim()
    const message = ((body.message as string | undefined) ?? '').replace(/\s+/g, ' ').trim()
    if (line && !LINE_PATTERN.test(line)) {
      return NextResponse.json({ error: 'Enter the emergency number with digits only (spaces, + and - are fine).' }, { status: 400 })
    }
    if (body.enabled && !line) return NextResponse.json({ error: 'Add the emergency number first.' }, { status: 400 })
    if (message.length > EMERGENCY_LIMITS.message) {
      return NextResponse.json({ error: `Keep the message under ${EMERGENCY_LIMITS.message} characters.` }, { status: 400 })
    }
    if (message && !message.includes('{line}')) {
      return NextResponse.json({ error: 'Put {line} in the message where the emergency number should go.' }, { status: 400 })
    }

    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setEmergencySettings(ctx.accountId, { enabled: body.enabled, line, message }))) {
      return NextResponse.json({ error: 'This server needs an update before this can be saved (migration 239).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_emergency',
      fields: ['enabled', 'line', 'message'],
      meta: { enabled: body.enabled, customMessage: Boolean(message) },
    })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
