import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { geminiCredentials } from '@/lib/ai/providers/registry'
import { CLAIM_CHECK_MODES, setClaimCheckSettings, claimCheckSettingsFor, type ClaimCheckMode } from '@/lib/ai/claim-check-store'

/**
 * GET / PUT /api/ai-config/claim-check   { mode: 'off' | 'observe' | 'act' }
 *
 * "Check what the reply says about the business" (lib/ai/claim-check.ts):
 * Off / Practice / On. Admin only, like the rest of AI Config. `ready` is
 * false until the AI assistant is set up.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, ai] = await Promise.all([
    claimCheckSettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true, provider_keys: true } }),
  ])
  // Whether a Gemini key is set (the check runs on Gemini) — never the key.
  return { mode: settings.mode, ready: Boolean(ai), gemini: Boolean(ai && geminiCredentials(ai).apiKey) }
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
    const mode = CLAIM_CHECK_MODES.find((m) => m === body?.mode) as ClaimCheckMode | undefined
    if (!mode) return NextResponse.json({ error: 'Choose Off, Practice or On.' }, { status: 400 })
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setClaimCheckSettings(ctx.accountId, mode))) {
      return NextResponse.json({ error: 'This server needs an update before this can be switched on (migration 230).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_claim_check', fields: ['mode'], meta: { mode } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
