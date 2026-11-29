import { NextResponse } from 'next/server'
import { cleanMapping } from '@/lib/whatsapp/alert-fields'
import { Prisma } from '@prisma/client'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api'
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators'
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components'
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize'
import { resolveWhatsAppConfig } from '@/lib/whatsapp/resolve-config'
import { audit, auditCtx } from '@/lib/audit'
import type { AccountContext } from '@/lib/auth/account'

// Unverified WABAs are capped at 250 total templates (verified ones go up
// to 6,000). Meta doesn't expose verification tier anywhere this app reads
// today, so this is a conservative, always-safe warning threshold — never
// a hard block, since a verified account legitimately has room to keep
// creating past it.
const TEMPLATE_CEILING_WARNING = 250

/**
 * Shared upsert payload builder — both the Meta-failure path and the
 * Meta-success path write nearly identical rows; dropping the shared
 * fields here means adding a column later only touches one spot.
 */
function buildUpsertData(
  accountId: string,
  userId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string
    metaTemplateId: string | null
    submissionError: string | null
    wabaId: string | null
  },
) {
  return {
    // Account tenancy — required NOT NULL on message_templates.
    account_id: accountId,
    // Original author — kept as audit only.
    user_id: userId,
    // Which WABA this template belongs to (Finding #14) — null only for
    // the dry-run path, where there's no real Meta connection at all.
    waba_id: extras.wabaId,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    header_type: payload.header_type ?? null,
    header_content: payload.header_content ?? null,
    header_media_url: payload.header_media_url ?? null,
    header_handle: payload.header_handle ?? null,
    body_text: payload.body_text,
    footer_text: payload.footer_text ?? null,
    buttons: payload.buttons != null ? (payload.buttons as Prisma.InputJsonValue) : Prisma.JsonNull,
    sample_values: payload.sample_values != null ? (payload.sample_values as Prisma.InputJsonValue) : Prisma.JsonNull,
    // A template from the AI kit says what each {{n}} carries in a staff
    // alert (alert-fields.ts); kept only when it fits the body exactly.
    ...kitFields(payload),
    status: extras.status,
    meta_template_id: extras.metaTemplateId,
    submission_error: extras.submissionError,
    // Clear stale rejection_reason whenever we re-submit
    rejection_reason: null,
    last_submitted_at: new Date(),
  }
}

/**
 * What each {{n}} carries in a staff alert (from the AI kit). Kept only
 * when it fits this body exactly; given nothing, the stored meanings are
 * cleared — an edited body may have moved its variables (upsertTemplateRow
 * keeps them when the body is unchanged).
 */
function kitFields(payload: TemplatePayload): { variable_fields: Prisma.InputJsonValue | typeof Prisma.DbNull } {
  const raw = (payload as { variable_fields?: unknown }).variable_fields
  const count = new Set([...payload.body_text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1])).size
  const fields = raw === undefined ? null : cleanMapping(raw, count)
  return { variable_fields: fields && fields.length === count ? fields : Prisma.DbNull }
}

async function upsertTemplateRow(
  accountId: string,
  userId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string
    metaTemplateId: string | null
    submissionError: string | null
    wabaId: string | null
  },
) {
  const data = buildUpsertData(accountId, userId, payload, extras)

  // Manual find-then-create/update rather than Prisma's typed .upsert()
  // — the compound unique key (account_id, waba_id, name, language) as
  // of Finding #14 requires a non-null waba_id in its typed where-input
  // even though the column itself is nullable (the dry-run path has no
  // real WABA at all), so a plain findFirst sidesteps that mismatch.
  const existingRow = await prisma.messageTemplate.findFirst({
    where: { account_id: accountId, waba_id: extras.wabaId, name: payload.name, language: payload.language ?? 'en_US' },
    select: { id: true, body_text: true },
  })
  if (existingRow) {
    // Resubmitted unchanged from the editor (which knows nothing of the
    // kit's meanings): keep what was recorded.
    const keep = (payload as { variable_fields?: unknown }).variable_fields === undefined && existingRow.body_text === payload.body_text
    const { variable_fields, ...rest } = data
    return prisma.messageTemplate.update({ where: { id: existingRow.id }, data: keep ? rest : { ...rest, variable_fields } })
  }
  return prisma.messageTemplate.create({ data })
}

/**
 * Submit a template to Meta for approval AND persist it locally.
 *
 * Auth → fetch whatsapp_config → validate → (DRY_RUN short-circuit) →
 * POST to Meta → upsert local row by (account_id, name, language) with
 * status, meta_template_id, sample_values, last_submitted_at.
 *
 * When WHATSAPP_TEMPLATES_DRY_RUN=true, we skip the network call and
 * insert a row with a synthetic `dry-run-<uuid>` meta_template_id so
 * CI / local dev can exercise the full UI without a real Meta App.
 */
export async function POST(request: Request) {
  try {
    // Supervisors and above, as the Templates page itself — not any
    // signed-in member submitting to Meta in the business's name.
    let accountId: string
    let userId: string
    let ctx: AccountContext
    try {
      ctx = await requireRole('supervisor')
      accountId = ctx.accountId
      userId = ctx.userId
    } catch (err) {
      return toErrorResponse(err)
    }

    let payload: TemplatePayload
    try {
      payload = (await request.json()) as TemplatePayload
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
    }

    if (payload.category === 'Authentication') {
      return NextResponse.json(
        {
          error:
            'AUTHENTICATION templates are not yet supported here — create them in Meta WhatsApp Manager and use "Sync from Meta".',
        },
        { status: 400 },
      )
    }

    try {
      validateTemplatePayload(payload)
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'Validation failed.' },
        { status: 400 },
      )
    }

    const metaPayload = buildMetaTemplatePayload(payload)

    // Proactive heads-up only — never blocks the create. Meta is the real
    // authority on the actual cap (250 unverified / 6,000 verified); this
    // just warns before that call, using the conservative threshold.
    const existingCount = await prisma.messageTemplate.count({ where: { account_id: accountId } })
    const ceilingWarning =
      existingCount >= TEMPLATE_CEILING_WARNING
        ? `You have ${existingCount} templates. Unverified WhatsApp Business Accounts are capped at 250 total — this one may be rejected by Meta unless your business is verified (verified accounts go up to 6,000).`
        : null

    const dryRun =
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1'

    let metaTemplateId: string
    let metaStatus: string
    // Which WABA this template gets created under (Finding #14): the
    // number the person chose (one of this workspace's, checked here),
    // otherwise the default number's.
    let targetWabaId: string | null = null
    const rawNumber = (payload as { whatsapp_config_id?: unknown }).whatsapp_config_id
    let chosenConfigId: string | null = null
    if (rawNumber != null && rawNumber !== '') {
      if (typeof rawNumber !== 'string' || rawNumber.length > 64) {
        return NextResponse.json({ error: 'Choose one of your connected numbers.' }, { status: 400 })
      }
      const own = await prisma.whatsAppConfig.findFirst({ where: { id: rawNumber, account_id: accountId }, select: { id: true } })
      if (!own) return NextResponse.json({ error: 'Choose one of your connected numbers.' }, { status: 400 })
      chosenConfigId = own.id
    }

    if (dryRun) {
      metaTemplateId = `dry-run-${crypto.randomUUID()}`
      metaStatus = 'PENDING'
    } else {
      const config = await resolveWhatsAppConfig({ accountId, whatsappConfigId: chosenConfigId }).catch(() => null)
      if (!config) {
        return NextResponse.json(
          {
            error:
              'WhatsApp not configured. Connect your WhatsApp Business account in Settings first.',
          },
          { status: 400 },
        )
      }
      if (!config.waba_id) {
        return NextResponse.json(
          {
            error:
              'WABA (WhatsApp Business Account) ID missing. Re-connect your account in Settings.',
          },
          { status: 400 },
        )
      }
      targetWabaId = config.waba_id

      const accessToken = decrypt(config.access_token)
      try {
        const meta = await submitMessageTemplate({
          wabaId: config.waba_id,
          accessToken,
          payload: metaPayload,
        })
        metaTemplateId = meta.id
        metaStatus = meta.status
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Meta submit failed.'
        // Persist the failure so the user can retry; row stays DRAFT
        // until they fix and re-submit.
        await upsertTemplateRow(accountId, userId, payload, {
          status: 'DRAFT',
          metaTemplateId: null,
          submissionError: message,
          wabaId: targetWabaId,
        }).catch(() => {/* best-effort */})
        const isRateLimit = /\b429\b/.test(message)
        return NextResponse.json(
          {
            error: isRateLimit
              ? 'Meta rate limit hit (100 template creates per hour). Try again later.'
              : message,
          },
          { status: isRateLimit ? 429 : 502 },
        )
      }
    }

    let row: unknown
    try {
      row = await upsertTemplateRow(accountId, userId, payload, {
        status: normalizeStatus(metaStatus),
        metaTemplateId,
        submissionError: null,
        wabaId: targetWabaId,
      })
    } catch (err) {
      // The submit succeeded on Meta's side but we failed to persist
      // locally. Surface the meta_template_id so the user can recover
      // via "Sync from Meta". Database detail stays in the server log.
      console.error('[templates/submit] local save failed:', err)
      return NextResponse.json(
        {
          error: 'Submitted to Meta but failed to save locally. Run "Sync from Meta" to recover.',
          meta_template_id: metaTemplateId,
        },
        { status: 500 },
      )
    }

    await audit(auditCtx(request, ctx), {
      action: 'record.created',
      target: { type: 'template', id: (row as { id?: string } | null)?.id ?? null, label: payload.name },
      meta: {
        language: payload.language, category: payload.category, status: normalizeStatus(metaStatus),
        body_text: payload.body_text, dry_run: dryRun || undefined,
      },
    })

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: dryRun,
      warning: ceilingWarning,
    })
  } catch (error) {
    console.error('Error submitting template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to submit template.',
      },
      { status: 500 },
    )
  }
}
