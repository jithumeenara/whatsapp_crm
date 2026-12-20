import { NextResponse } from 'next/server'
import { scheduleKnowledgeRefresh } from '@/lib/ai/knowledge-refresh'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { looksLikeContactList, peopleTableIds } from '@/lib/data-store/people-tables'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { fetchPageText } from '@/lib/ai/web-extract'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { geminiCredentials } from '@/lib/ai/providers/registry'
import { fetchSheetForAccount, serializeSheet } from '@/lib/ai/google-sheet'
import { saveSheetSync } from '@/lib/ai/sheet-rows'
import { serializeDataTable } from '@/lib/ai/data-store-source'
import { serializeChatbot } from '@/lib/ai/chatbot-source'
import { invalidateKnowledge } from '@/lib/ai/knowledge-store'
import { parseValidityInput } from '@/lib/ai/knowledge-validity'
import { businessTimezone } from '@/lib/ai/human-date'

/**
 * The account's knowledge base, as real rows (ai_knowledge_items).
 *
 * Reading is open to any account member — a knowledge entry is business
 * reference material, the same sensitivity as a message template, and
 * agents need to see what the bot is answering from. Writing requires
 * 'admin', matching the AI Config screen's own gate: a bad knowledge
 * entry changes what every customer gets told.
 */

const WRITE_ROLE = 'admin' as const
const READ_ROLE = 'viewer' as const

const KINDS = ['qa', 'document', 'website', 'text', 'database', 'sheet', 'chatbot'] as const
type Kind = (typeof KINDS)[number]

/** Who an entry may be said to — see AiKnowledgeItem.audience. */
const AUDIENCES = ['customer', 'internal', 'both'] as const

async function resolveConfigId(accountId: string): Promise<string | null> {
  const config = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { id: true },
  })
  return config?.id ?? null
}

export async function GET(req: Request) {
  let accountId: string
  try {
    accountId = (await requireRole(READ_ROLE)).accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const url = new URL(req.url)
  const q = url.searchParams.get('q')?.trim() ?? ''
  const kind = url.searchParams.get('kind') ?? ''
  const status = url.searchParams.get('status') ?? ''
  const audience = url.searchParams.get('audience') ?? ''
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1)
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? '10') || 10))

  const where: Prisma.AiKnowledgeItemWhereInput = { account_id: accountId }
  if (kind && (KINDS as readonly string[]).includes(kind)) where.kind = kind
  if (status) where.status = status
  if (audience && (AUDIENCES as readonly string[]).includes(audience)) where.audience = audience
  if (q) {
    // Searches what a person would actually recognize the entry by —
    // its name, and the text of a Q&A pair. Not `content`: a full-text
    // match inside a 200KB synced page would return rows whose name
    // gives no hint why they matched.
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { question: { contains: q, mode: 'insensitive' } },
      { answer: { contains: q, mode: 'insensitive' } },
    ]
  }

  // What the list shows. last_change (migration 215) is selected on its own
  // and dropped if the database has no such column yet, so the list still
  // loads on a server where the code was deployed before the migration.
  const listSelect = {
    id: true, kind: true, name: true, source: true, audience: true, description: true,
    question: true, answer: true,
    effective_from: true, effective_until: true, language: true, department: true, priority: true,
    source_url: true, source_ref: true, status: true, last_error: true,
    last_synced_at: true, created_at: true, updated_at: true,
    // Length only, never the body — a synced page can be hundreds of
    // KB and the table only needs to show how much text there is.
    content: false,
  } as const
  const loadItems = (withLastChange: boolean) =>
    prisma.aiKnowledgeItem.findMany({
      where,
      orderBy: { updated_at: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: withLastChange ? { ...listSelect, last_change: true } : listSelect,
    })
  const itemsWithChange = () =>
    loadItems(true).catch((err) => {
      console.warn('[ai-knowledge] list without last_change (run migration 215):', err instanceof Error ? err.message : err)
      return loadItems(false) as unknown as ReturnType<typeof loadItems>
    })

  const [items, total, counts] = await Promise.all([
    itemsWithChange(),
    prisma.aiKnowledgeItem.count({ where }),
    prisma.aiKnowledgeItem.groupBy({
      by: ['status'],
      where: { account_id: accountId },
      _count: { _all: true },
    }),
  ])

  // Tables of people's submissions are held back from customers when
  // the assistant reads knowledge, whatever audience they were saved
  // with — said here too, so the list does not claim otherwise.
  const structured = items.filter((i) => i.kind === 'database' || i.kind === 'sheet')
  const [people, contents] = await Promise.all([
    peopleTableIds(
      accountId,
      structured.filter((i) => i.kind === 'database' && i.source_ref).map((i) => i.source_ref!),
    ),
    structured.length
      ? prisma.aiKnowledgeItem.findMany({
          where: { account_id: accountId, id: { in: structured.map((i) => i.id) } },
          select: { id: true, content: true },
        })
      : Promise.resolve([]),
  ])
  const contactLists = new Set(contents.filter((c) => looksLikeContactList(c.content)).map((c) => c.id))
  const blocked = (i: (typeof items)[number]) =>
    (i.kind === 'database' && i.source_ref !== null && people.has(i.source_ref)) || contactLists.has(i.id)

  return NextResponse.json({
    items: items.map((i) => (blocked(i) ? { ...i, customer_blocked: true } : i)),
    total,
    page,
    limit,
    status_counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
  })
}

interface CreateBody {
  /** Chatbot entries only: also let the assistant start this bot. */
  ai_can_start?: boolean
  kind?: Kind
  name?: string
  question?: string
  answer?: string
  content?: string
  source_url?: string
  /** DataTable id, for kind 'database'. */
  source_ref?: string
  /** 'customer' (default) | 'internal' | 'both'. */
  audience?: string
  /** What the entry is for, prepended to its text in the prompt. */
  description?: string
  /**
   * When this entry starts and stops being true. Either may be null.
   *
   * Retrieval already honours these — knowledge-store filters on them
   * before anything is embedded into a prompt, so a lapsed entry is not
   * merely discouraged, it never reaches the model. They were only ever
   * settable by editing an entry afterwards, which meant the one moment
   * somebody knows a closing date — while typing the entry — was the one
   * moment they could not record it.
   */
  effective_from?: string | null
  effective_until?: string | null
}

/** The account's Gemini credentials, for the PDF path inside
 *  fetchPageText. Read here rather than threaded through every caller
 *  because only the PDF branch ever uses it. */
async function geminiFor(accountId: string) {
  const row = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { provider_keys: true },
  })
  const gemini = row ? geminiCredentials(row) : { apiKey: null, model: null }
  return { geminiApiKey: gemini.apiKey, model: gemini.model, accountId }
}

export async function POST(req: Request) {
  let ctx: { accountId: string; userId: string }
  let actor: Awaited<ReturnType<typeof requireRole>>
  try {
    const r = await requireRole(WRITE_ROLE)
    actor = r
    ctx = { accountId: r.accountId, userId: r.userId }
  } catch (err) {
    return toErrorResponse(err)
  }

  const configId = await resolveConfigId(ctx.accountId)
  if (!configId) {
    return NextResponse.json(
      { error: 'Connect an AI provider first — the knowledge base belongs to your AI configuration.' },
      { status: 400 },
    )
  }

  const body = (await req.json().catch(() => null)) as CreateBody | null
  const kind = body?.kind
  const ai_can_start = body?.ai_can_start
  if (!kind || !(KINDS as readonly string[]).includes(kind)) {
    return NextResponse.json({ error: `kind must be one of: ${KINDS.join(', ')}` }, { status: 400 })
  }

  try {
    // Each kind resolves to the same three stored things — a display
    // name, the text that actually gets embedded, and where it came
    // from — just gathered differently.
    let name = body?.name?.trim() ?? ''
    let content = body?.content?.trim() ?? ''
    let source = 'manual'
    let sourceUrl: string | null = null
    let sourceRef: string | null = null
    let lastSyncedAt: Date | null = null
    // Unrecognized values fall back to 'customer' rather than being
    // rejected — the restrictive end of the range is the safe one to
    // land on if a client sends something unexpected.
    const resolvedAudience = (AUDIENCES as readonly string[]).includes(body?.audience ?? '')
      ? (body!.audience as string)
      : 'customer'
    const resolvedDescription = body?.description?.trim()?.slice(0, 2000) || null
    // A bare date means that day in the business's own zone (knowledge-validity.ts).
    const zone = await businessTimezone(ctx.accountId)
    const effectiveFrom = parseValidityInput(body?.effective_from, 'from', zone)
    const effectiveUntil = parseValidityInput(body?.effective_until, 'until', zone)

    if (kind === 'qa') {
      const question = body?.question?.trim()
      const answer = body?.answer?.trim()
      if (!question || !answer) {
        return NextResponse.json({ error: 'A Q&A entry needs both a question and an answer.' }, { status: 400 })
      }
      const item = await prisma.aiKnowledgeItem.create({
        data: {
          ai_config_id: configId,
          account_id: ctx.accountId,
          kind,
          name: name || (question.length > 80 ? `${question.slice(0, 77)}...` : question),
          source: 'manual',
          question,
          answer,
          audience: resolvedAudience,
          description: resolvedDescription,
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          status: 'pending',
        },
      })
      invalidateKnowledge(configId)
      scheduleKnowledgeRefresh(ctx.accountId)
      await audit(auditCtx(req, actor), {
        action: 'record.created',
        target: { type: 'knowledge_source', id: item.id, label: item.name },
        meta: { kind, audience: resolvedAudience },
      })
      return NextResponse.json({ item }, { status: 201 })
    }

    // Kept so its rows can be stored for exact row search right after the create.
    let createdSheet: Awaited<ReturnType<typeof fetchSheetForAccount>> | null = null
    if (kind === 'sheet') {
      const rawUrl = body?.source_url?.trim()
      if (!rawUrl) return NextResponse.json({ error: 'A sheet entry needs a Google Sheets link.' }, { status: 400 })
      const sheet = await fetchSheetForAccount(rawUrl, ctx.accountId)
      createdSheet = sheet
      content = serializeSheet(sheet, resolvedDescription)
      name = name || sheet.title || 'Google Sheet'
      source = 'google_sheet'
      sourceUrl = rawUrl
      lastSyncedAt = new Date()
    } else if (kind === 'website') {
      const rawUrl = body?.source_url?.trim()
      if (!rawUrl) return NextResponse.json({ error: 'A website entry needs a URL.' }, { status: 400 })
      // This server fetches the page (and Gemini may read a scanned PDF at
      // the account's cost); "Whole website" adds up to 50 in a row.
      const limit = checkRateLimit(`ai:knowledgeWebsite:${ctx.accountId}`, RATE_LIMITS.knowledgeWebsite)
      if (!limit.success) return rateLimitResponse(limit)
      // A URL may point at a PDF rather than a page, and a PDF may be a
      // scan — both are handled inside fetchPageText, which needs the
      // account's Gemini key to read one.
      const page = await fetchPageText(rawUrl, await geminiFor(ctx.accountId))
      content = page.text
      name = name || page.title || new URL(rawUrl).hostname
      source = 'web_sync'
      sourceUrl = rawUrl
      lastSyncedAt = new Date()
    } else if (kind === 'chatbot') {
      const flowId = body?.source_ref?.trim()
      if (!flowId) return NextResponse.json({ error: 'Pick a chatbot to connect.' }, { status: 400 })
      const serialized = await serializeChatbot(ctx.accountId, flowId, resolvedDescription)
      content = serialized.text
      name = name || serialized.flowName
      source = 'chatbot'
      sourceRef = flowId
      lastSyncedAt = new Date()

      // Two separate things, granted separately. Connecting a bot lets
      // the assistant *answer from* what it says; this lets the
      // assistant *start* it, which takes the conversation over. The
      // second is off unless asked for.
      //
      // updateMany rather than update, with the account in the filter:
      // the flow id came from a request body, and a bare update by id
      // would happily edit another account's flow.
      await prisma.flow.updateMany({
        where: { id: flowId, account_id: ctx.accountId, flow_type: 'chatbot' },
        data: { ai_can_start: ai_can_start === true },
      })
    } else if (kind === 'database') {
      const tableId = body?.source_ref?.trim()
      if (!tableId) return NextResponse.json({ error: 'Pick a table to connect.' }, { status: 400 })
      const serialized = await serializeDataTable(ctx.accountId, tableId, resolvedDescription)
      content = serialized.text
      name = name || serialized.tableName
      source = 'data_store'
      sourceRef = tableId
      lastSyncedAt = new Date()
    } else {
      // 'text' and 'document' — content is supplied directly (typed in,
      // or extracted from an upload before this call).
      if (!content) return NextResponse.json({ error: 'This entry has no text content.' }, { status: 400 })
      name = name || 'Untitled'
      source = kind === 'document' ? 'upload' : 'manual'
    }

    invalidateKnowledge(configId)
    scheduleKnowledgeRefresh(ctx.accountId)
    const item = await prisma.aiKnowledgeItem.create({
      data: {
        ai_config_id: configId,
        account_id: ctx.accountId,
        kind,
        name: name.slice(0, 200),
        source,
        content,
        source_url: sourceUrl,
        source_ref: sourceRef,
        last_synced_at: lastSyncedAt,
        audience: resolvedAudience,
        description: resolvedDescription,
        effective_from: effectiveFrom,
        effective_until: effectiveUntil,
        status: 'pending',
      },
    })
    await audit(auditCtx(req, actor), {
      action: 'record.created',
      target: { type: 'knowledge_source', id: item.id, label: item.name },
      // Knowledge text is never copied into the audit log (same rule as
      // PATCH): its size, not its words.
      meta: { kind, source, audience: resolvedAudience, chars: typeof content === 'string' ? content.length : 0 },
    })
    if (createdSheet) {
      await saveSheetSync({ accountId: ctx.accountId, itemId: item.id, sheet: createdSheet }).catch((err) => console.warn('[ai-knowledge] sheet rows not stored yet:', err instanceof Error ? err.message : err))
    }
    return NextResponse.json({ item }, { status: 201 })
  } catch (err) {
    // Fetch/extract failures are the user's problem to fix (bad URL,
    // JS-only page, empty table), so the real message goes back rather
    // than a generic 500.
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not add that entry.' },
      { status: 400 },
    )
  }
}
