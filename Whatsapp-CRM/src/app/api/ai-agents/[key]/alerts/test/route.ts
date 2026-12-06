import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditConfigChange } from '@/lib/audit/config-change'
import { auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { isAgentKey } from '@/lib/ai-agents/profile'
import { sendAgentAlert } from '@/lib/ai-agents/alerts'

/**
 * POST /api/ai-agents/[key]/alerts/test — owners and admins only.
 *
 * Sends a clearly marked sample alert, laid out exactly like a real one, to
 * the same people a real alert would reach, on the channels ticked for the
 * agent. It ignores the on/off switch (so you can try it before switching on)
 * and the once-a-day limit. Rate limited, and logged.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { key } = await params
    if (!isAgentKey(key)) return NextResponse.json({ error: 'Unknown agent.' }, { status: 404 })

    const rl = checkRateLimit(`agent-alert-test:${ctx.userId}`, { limit: 5, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const r = await sendAgentAlert({
      accountId: ctx.accountId,
      agentKey: key,
      kind: 'stuck',
      title: 'This is a test alert',
      text: 'Sent from Settings → AI Agents so you can see how alerts look.',
      customerName: 'Sample customer',
      channel: 'whatsapp',
      since: new Date(Date.now() - 3 * 60 * 60_000),
      test: true,
    })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: `ai_agent_${key}`,
      fields: ['test_alert'],
      meta: { agent: key, verb: 'test_alert', telegram: r.telegram, whatsapp: r.whatsapp },
    })

    const reached = r.telegram + r.whatsapp
    return NextResponse.json({
      sent: { telegram: r.telegram, whatsapp: r.whatsapp },
      message:
        reached > 0
          ? `Test alert sent (${[r.telegram ? `${r.telegram} on Telegram` : '', r.whatsapp ? `${r.whatsapp} on WhatsApp` : ''].filter(Boolean).join(', ')}).`
          : `Nothing was sent. ${r.notes.join(' ') || 'No channel is ticked.'}`.trim(),
      notes: r.notes,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
