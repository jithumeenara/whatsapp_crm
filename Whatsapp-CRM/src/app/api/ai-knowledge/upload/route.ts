import { NextResponse } from 'next/server'
import { scheduleKnowledgeRefresh } from '@/lib/ai/knowledge-refresh'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { extractFileText, SUPPORTED_UPLOAD_HINT } from '@/lib/ai/file-extract'
import { invalidateKnowledge } from '@/lib/ai/knowledge-store'
import { looksLikeContactList } from '@/lib/data-store/people-tables'
import { parseValidityInput } from '@/lib/ai/knowledge-validity'
import { businessTimezone } from '@/lib/ai/human-date'
import { geminiCredentials } from '@/lib/ai/providers/registry'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * Upload a document straight into the knowledge base: the file's text is
 * extracted here and stored as the entry's content. The file itself is
 * deliberately not kept — what the bot answers from is the text, and
 * keeping a second copy of every prospectus and policy PDF would grow
 * storage for something nothing reads back.
 */

/** Files above this are refused rather than silently truncated. Real
 *  business documents (a prospectus, a policy, a price list) sit far
 *  below it; anything larger is usually a scan, which has no extractable
 *  text anyway. */
const MAX_BYTES = 10 * 1024 * 1024

export async function POST(req: Request) {
  let ctx: { accountId: string }
  let actor: Awaited<ReturnType<typeof requireRole>>
  try {
    actor = await requireRole('admin')
    ctx = { accountId: actor.accountId }
  } catch (err) {
    return toErrorResponse(err)
  }
  const limited = checkRateLimit(`ai-batch:${ctx.accountId}`, RATE_LIMITS.aiBatch)
  if (!limited.success) return rateLimitResponse(limited)
  // Also per person per minute, like every upload (the line above is the account's AI bill).
  const uploadLimit = checkRateLimit(`upload:${actor.userId}`, RATE_LIMITS.upload)
  if (!uploadLimit.success) return rateLimitResponse(uploadLimit)

  const config = await prisma.aiConfig.findUnique({
    where: { account_id: ctx.accountId },
    // provider_keys, because a scanned PDF has no text to extract and is
    // read by Gemini instead — see src/lib/ai/pdf-extract.ts.
    select: { id: true, provider_keys: true },
  })
  if (!config) {
    return NextResponse.json({ error: 'Connect an AI provider first.' }, { status: 400 })
  }

  const form = await req.formData().catch(() => null)
  const file = form?.get('file')
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'No file was uploaded.' }, { status: 400 })
  }
  if (file.size === 0) {
    return NextResponse.json({ error: 'That file is empty.' }, { status: 400 })
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `That file is larger than ${Math.round(MAX_BYTES / 1024 / 1024)}MB.` },
      { status: 400 },
    )
  }

  const gemini = geminiCredentials(config)

  let text: string
  try {
    text = await extractFileText(file, {
      geminiApiKey: gemini.apiKey,
      model: gemini.model,
      accountId: ctx.accountId,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : `Could not read that file. ${SUPPORTED_UPLOAD_HINT}` },
      { status: 400 },
    )
  }

  if (!text.trim()) {
    // readPdf throws a specific message for a scan it could not read, so
    // reaching here means a file of some other kind turned out to hold
    // nothing at all.
    return NextResponse.json(
      { error: 'No text could be read from that file — it appears to be empty.' },
      { status: 400 },
    )
  }

  const name = (form?.get('name') as string | null)?.trim() || file.name
  const requested = (form?.get('audience') as string | null)?.trim()
  // Same restrictive fallback as the JSON create path: anything
  // unrecognized lands on 'customer'.
  const asked = ['customer', 'internal', 'both'].includes(requested ?? '') ? requested! : 'customer'
  // A file that is a list of people (phone numbers or emails) is for staff
  // only: customers must never be able to be told other people's details.
  const isPeopleList = looksLikeContactList(text)
  const audience = isPeopleList ? 'internal' : asked

  // Same dates the JSON path takes. An uploaded fee list has a closing
  // date as often as a typed one does.
  // A bare date means that day in the business's own zone (knowledge-validity.ts).
  const zone = await businessTimezone(ctx.accountId)
  const dateOf = (value: FormDataEntryValue | null | undefined) => (typeof value === 'string' ? value : null)
  const effectiveFrom = parseValidityInput(dateOf(form?.get('effective_from')), 'from', zone)
  const effectiveUntil = parseValidityInput(dateOf(form?.get('effective_until')), 'until', zone)

  invalidateKnowledge(config.id)
  scheduleKnowledgeRefresh(ctx.accountId)
  const item = await prisma.aiKnowledgeItem.create({
    data: {
      ai_config_id: config.id,
      account_id: ctx.accountId,
      kind: 'document',
      name: name.slice(0, 200),
      source: 'upload',
      content: text,
      description: (form?.get('description') as string | null)?.trim()?.slice(0, 2000) || null,
      audience,
      effective_from: effectiveFrom,
      effective_until: effectiveUntil,
      status: 'pending',
    },
  })

  await audit(auditCtx(req, actor), {
    action: 'file.uploaded',
    target: { type: 'knowledge_source', id: item.id, label: item.name },
    meta: { kind: 'document', characters: text.length, audience },
  })
  const changed = isPeopleList && asked !== 'internal'
  return NextResponse.json(
    {
      item,
      characters: text.length,
      ...(isPeopleList
        ? {
            audienceChanged: changed,
            notice:
              'This file looks like a list of people, with many phone numbers or email addresses. It was saved for staff only, so the assistant will never tell customers anything from it.',
          }
        : {}),
    },
    { status: 201 },
  )
}
