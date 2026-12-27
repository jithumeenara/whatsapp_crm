import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { loadCompanyProfile, resolveCategory, resolveSection } from '@/lib/ai/company-profile'
import { playbookSettingsFor, setPlaybookSettings } from '@/lib/ai/playbook-store'
import {
  CONVERSION_ACTIONS,
  PLAYBOOK_LIMITS,
  PLAYBOOK_PRESETS,
  PRESET_IDS,
  effectivePlaybook,
  isPresetId,
  normalizePlaybook,
  suggestPreset,
} from '@/lib/ai/playbook'
/**
 * GET / PUT /api/ai-config/playbook
 *   PUT { enabled: boolean, preset: PresetId | null, playbook: Playbook | null }
 *
 * The account's industry playbook (conversation-intelligence plan, S4;
 * lib/ai/playbook.ts). Admin only, like the rest of AI Config. GET also
 * returns the 15 presets and the one suggested by the company profile.
 * The playbook is cleaned field by field on the server (normalizePlaybook):
 * unknown fields dropped, every line capped, keys checked.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, ai, profile] = await Promise.all([
    playbookSettingsFor(accountId),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
    loadCompanyProfile(accountId).catch(() => null),
  ])
  return {
    ...settings,
    ready: Boolean(ai),
    suggested: suggestPreset(profile ? resolveCategory(profile) : null, profile ? resolveSection(profile) : null),
    presets: PRESET_IDS.map((id) => ({ id, label: PLAYBOOK_PRESETS[id].label, playbook: PLAYBOOK_PRESETS[id].playbook })),
    actions: CONVERSION_ACTIONS,
    limits: PLAYBOOK_LIMITS,
  }
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

const MAX_BODY = 30_000
/** The column holds at most 20,000 characters (migration 236); quotes and
 *  backslashes count twice when stored, so measure what is stored, with room. */
const MAX_STORED = 18_000

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const text = await req.text().catch(() => '')
    if (text.length > MAX_BODY) return NextResponse.json({ error: 'The playbook is too long.' }, { status: 413 })
    let body: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(text) as unknown
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
    } catch {
      body = null
    }
    if (!body || typeof body.enabled !== 'boolean') {
      return NextResponse.json({ error: 'Say whether the playbook is on or off.' }, { status: 400 })
    }
    if (body.preset != null && !isPresetId(body.preset)) {
      return NextResponse.json({ error: 'Choose one of the listed kinds of business.' }, { status: 400 })
    }
    const preset = isPresetId(body.preset) ? body.preset : null
    const playbook = body.playbook == null ? null : normalizePlaybook(body.playbook)
    if (body.playbook != null && !playbook) {
      return NextResponse.json({ error: 'Add a goal or at least one detail to find out.' }, { status: 400 })
    }
    const settings = { enabled: body.enabled, preset, playbook }
    if (settings.enabled && !effectivePlaybook(settings)) {
      return NextResponse.json({ error: 'Choose a kind of business first.' }, { status: 400 })
    }

    if (JSON.stringify(settings).length > MAX_STORED) {
      return NextResponse.json({ error: 'The playbook is too long. Shorten some lines.' }, { status: 413 })
    }

    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setPlaybookSettings(ctx.accountId, settings))) {
      return NextResponse.json({ error: 'This server needs an update before a playbook can be saved (migration 236).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_playbook',
      fields: ['enabled', 'preset', ...(playbook ? ['playbook'] : [])],
      meta: { enabled: settings.enabled, preset },
    })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}
