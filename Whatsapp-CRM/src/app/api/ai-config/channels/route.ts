import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'

/**
 * GET / PUT /api/ai-config/channels   { channels: string[] }
 *
 * Which channels the assistant answers on its own when no chatbot or
 * automation took the message (ai_configs.ai_auto_reply_channels, read by
 * auto-reply.ts). WhatsApp was the only one most accounts could reach:
 * Instagram and Messenger had no switch at all. Admin only; only known
 * channel names are stored; audited.
 */

export const dynamic = 'force-dynamic'

export const AUTO_REPLY_CHANNELS = ['whatsapp', 'instagram', 'facebook', 'telegram', 'website', 'sms', 'email'] as const
type Channel = (typeof AUTO_REPLY_CHANNELS)[number]

function channelsOf(raw: unknown): Channel[] {
  if (!Array.isArray(raw)) return ['whatsapp'] // auto-reply.ts's default
  return AUTO_REPLY_CHANNELS.filter((c) => raw.includes(c))
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const cfg = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { ai_auto_reply_enabled: true, ai_auto_reply_channels: true } })
    return NextResponse.json({ enabled: cfg?.ai_auto_reply_enabled ?? false, channels: channelsOf(cfg?.ai_auto_reply_channels) }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = checkRateLimit(`ai-channels:${ctx.userId}`, { limit: 30, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)
    const body = (await req.json().catch(() => null)) as { channels?: unknown } | null
    const list = body?.channels
    if (!Array.isArray(list) || list.length > AUTO_REPLY_CHANNELS.length || !list.every((c) => typeof c === 'string' && (AUTO_REPLY_CHANNELS as readonly string[]).includes(c))) {
      return NextResponse.json({ error: 'Choose channels from the list.' }, { status: 400 })
    }
    const cfg = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!cfg) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    const channels = AUTO_REPLY_CHANNELS.filter((c) => list.includes(c))
    await prisma.aiConfig.update({ where: { id: cfg.id }, data: { ai_auto_reply_channels: channels } })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_auto_reply_channels', fields: ['ai_auto_reply_channels'], meta: { channels } })
    return NextResponse.json({ channels })
  } catch (err) {
    return toErrorResponse(err)
  }
}
