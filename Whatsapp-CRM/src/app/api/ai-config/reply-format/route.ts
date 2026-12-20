import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import {
  REPLY_EMOJI,
  REPLY_LENGTHS,
  REPLY_TONES,
  replyFormatFor,
  setReplyFormat,
  type ReplyFormat,
} from '@/lib/ai/reply-format'

/**
 * GET / PUT /api/ai-config/reply-format   { length, tone, emoji }
 *
 * How long and in what tone the customer AI writes (lib/ai/reply-format.ts).
 * Admin only, like the rest of AI Config. Every field must be one of its
 * allowed values; nothing else in the body is read.
 */

export const dynamic = 'force-dynamic'

function oneOf<T extends string>(allowed: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v)
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await replyFormatFor(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const raw = (await req.json().catch(() => null)) as unknown
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
    if (!body || !oneOf(REPLY_LENGTHS, body.length) || !oneOf(REPLY_TONES, body.tone) || !oneOf(REPLY_EMOJI, body.emoji)) {
      return NextResponse.json(
        { error: 'Choose a reply length, a tone and an emoji setting from the lists.' },
        { status: 400 },
      )
    }
    const style: ReplyFormat = { length: body.length, tone: body.tone, emoji: body.emoji }
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setReplyFormat(ctx.accountId, style))) {
      return NextResponse.json(
        { error: 'This server needs an update before reply length and tone can be saved (migration 230).' },
        { status: 409 },
      )
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_reply_format',
      fields: ['length', 'tone', 'emoji'],
      meta: { ...style },
    })
    return NextResponse.json(await replyFormatFor(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
