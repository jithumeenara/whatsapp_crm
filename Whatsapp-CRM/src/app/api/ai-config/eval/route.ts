import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { runEvalSuite } from '@/lib/ai/eval/runner'
import { STARTER_CASES } from '@/lib/ai/eval/starter-cases'
import { cleanPhrases, ensureEvalColumns } from '@/lib/ai/eval/schema'
import { realQuestions } from '@/lib/ai/eval/real-questions'
import { qualityReport } from '@/lib/ai/eval/quality-report'
import { isUuid } from '@/lib/uuid'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'

/**
 * The evaluation suite: test cases, runs, and results.
 *
 * Admin-floor throughout. A run replays every enabled case against the
 * live configuration and costs real tokens, so it is not something an
 * agent triggers by accident.
 */

export const dynamic = 'force-dynamic'

/** A knowledge source title (or part of one), as stored: a string of at most 200 characters, or null. */
function cleanSource(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null
}

/** Longest question, expected answer, category or note a test case may hold. */
const CASE_TEXT_MAX = 5000
const CASE_TEXT_FIELDS = { question: 'The question', expected: 'The expected answer', category: 'The category', notes: 'The notes' } as const

/** A plain message when a test case's text field is not text (null is allowed) or is too long; null when all are fine. */
function badCaseText(body: Record<string, unknown>): string | null {
  for (const [key, label] of Object.entries(CASE_TEXT_FIELDS)) {
    const v = body[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') return `${label} must be text.`
    if (v.trim().length > CASE_TEXT_MAX) return `${label} is too long (at most ${CASE_TEXT_MAX} characters).`
  }
  return null
}

/** GET — the cases, the last few runs, and one run's results. */
export async function GET(req: Request) {
  let accountId: string
  try {
    accountId = (await requireRole('admin')).accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const aiConfig = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { id: true },
  })
  if (!aiConfig) return NextResponse.json({ cases: [], runs: [], results: [] })

  const url = new URL(req.url)

  // How it did on real conversations over the last week.
  if (url.searchParams.get('view') === 'quality') {
    return NextResponse.json(await qualityReport(accountId))
  }

  await ensureEvalColumns()
  const runId = url.searchParams.get('run_id')

  const [cases, runs] = await Promise.all([
    prisma.aiEvalCase.findMany({
      where: { ai_config_id: aiConfig.id },
      orderBy: { created_at: 'asc' },
    }),
    prisma.aiEvalRun.findMany({
      where: { ai_config_id: aiConfig.id },
      orderBy: { started_at: 'desc' },
      take: 10,
    }),
  ])

  // A run id from the URL is never enough: the run must belong to this
  // account's AI config, or it is not found.
  let selected: (typeof runs)[number] | null = null
  if (runId !== null) {
    selected = isUuid(runId)
      ? await prisma.aiEvalRun.findFirst({ where: { id: runId, ai_config_id: aiConfig.id, account_id: accountId } })
      : null
    if (!selected) return NextResponse.json({ error: 'Test run not found.' }, { status: 404 })
  } else {
    selected = runs[0] ?? null
  }
  const targetRunId = selected?.id ?? null
  const results = targetRunId
    ? await prisma.aiEvalResult.findMany({
        where: { run_id: targetRunId },
        orderBy: { created_at: 'asc' },
      })
    : []

  // Per-case metrics are only sent for the selected run, not the list.
  const withoutPerCase = (r: (typeof runs)[number]) => {
    const snap = r.settings_snapshot as { metrics?: Record<string, unknown> } | null
    if (!snap || typeof snap !== 'object' || !snap.metrics) return r
    const { per_case: _drop, ...metrics } = snap.metrics
    void _drop
    return { ...r, settings_snapshot: { ...snap, metrics } }
  }

  return NextResponse.json({ cases, runs: runs.map(withoutPerCase), results, run_id: targetRunId, run: selected })
}

type PostBody =
  | { action: 'run'; label?: string }
  | { action: 'seed' }
  | { action: 'create_case'; question: string; expected?: string | null; expect_handoff?: boolean; category?: string | null; notes?: string | null; must_include?: unknown; must_not_include?: unknown; expected_source?: unknown }
  | { action: 'update_case'; id: string; question?: string; expected?: string | null; expect_handoff?: boolean; category?: string | null; notes?: string | null; enabled?: boolean; must_include?: unknown; must_not_include?: unknown; expected_source?: unknown }
  | { action: 'delete_case'; id: string }
  | { action: 'suggest_from_chats' }
  | { action: 'add_questions'; questions: unknown }

export async function POST(req: Request) {
  let accountId: string
  let ctx: Awaited<ReturnType<typeof requireRole>>
  try {
    ctx = await requireRole('admin')
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }
  // Test-case changes: the verb, counts and ids — never the questions or
  // expected answers (they quote customers).
  const auditCases = (verb: string, extra: { id?: string; count?: number; fields?: string[] }) =>
    auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_eval_cases',
      fields: extra.fields ?? [],
      target: { type: 'ai_eval_case', id: extra.id ?? null },
      meta: { verb, ...(extra.count !== undefined ? { count: extra.count } : {}) },
    })

  const aiConfig = await prisma.aiConfig.findUnique({
    where: { account_id: accountId },
    select: { id: true },
  })
  if (!aiConfig) {
    return NextResponse.json({ error: 'Set up the AI assistant before running tests.' }, { status: 400 })
  }

  const body = (await req.json().catch(() => null)) as PostBody | null
  if (!body?.action) return NextResponse.json({ error: 'Missing action.' }, { status: 400 })
  await ensureEvalColumns()

  switch (body.action) {
    case 'seed': {
      const existing = await prisma.aiEvalCase.count({ where: { ai_config_id: aiConfig.id } })
      if (existing > 0) {
        return NextResponse.json(
          { error: 'You already have test cases. Delete them first if you want to start over.' },
          { status: 400 },
        )
      }
      await prisma.aiEvalCase.createMany({
        data: STARTER_CASES.map((c) => ({
          account_id: accountId,
          ai_config_id: aiConfig.id,
          question: c.question,
          expected: c.expected,
          expect_handoff: c.expect_handoff,
          category: c.category,
          notes: c.notes ?? null,
        })),
      })
      await auditCases('seeded', { count: STARTER_CASES.length })
      return NextResponse.json({ ok: true, added: STARTER_CASES.length })
    }

    case 'create_case': {
      const bad = badCaseText(body)
      if (bad) return NextResponse.json({ error: bad }, { status: 400 })
      const question = body.question?.trim()
      if (!question) return NextResponse.json({ error: 'A test case needs a question.' }, { status: 400 })
      const created = await prisma.aiEvalCase.create({
        data: {
          account_id: accountId,
          ai_config_id: aiConfig.id,
          question,
          expected: body.expected?.trim() || null,
          expect_handoff: body.expect_handoff ?? false,
          category: body.category?.trim() || null,
          notes: body.notes?.trim() || null,
          must_include: cleanPhrases(body.must_include) ?? undefined,
          must_not_include: cleanPhrases(body.must_not_include) ?? undefined,
          expected_source: cleanSource(body.expected_source),
        },
      })
      await auditCases('created', { id: created.id, count: 1 })
      return NextResponse.json({ ok: true, case: created })
    }

    case 'update_case': {
      if (!isUuid(body.id)) return NextResponse.json({ error: 'Test case not found.' }, { status: 404 })
      const badText = badCaseText(body)
      if (badText) return NextResponse.json({ error: badText }, { status: 400 })
      // Scoped by ai_config_id as well as id, so an id from another
      // account cannot be updated even if one were guessed.
      const updated = await prisma.aiEvalCase.updateMany({
        where: { id: body.id, ai_config_id: aiConfig.id },
        data: {
          ...(body.question !== undefined ? { question: body.question.trim() } : {}),
          ...(body.expected !== undefined ? { expected: body.expected?.trim() || null } : {}),
          ...(body.expect_handoff !== undefined ? { expect_handoff: body.expect_handoff } : {}),
          ...(body.category !== undefined ? { category: body.category?.trim() || null } : {}),
          ...(body.notes !== undefined ? { notes: body.notes?.trim() || null } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.must_include !== undefined ? { must_include: cleanPhrases(body.must_include) ?? Prisma.DbNull } : {}),
          ...(body.must_not_include !== undefined
            ? { must_not_include: cleanPhrases(body.must_not_include) ?? Prisma.DbNull }
            : {}),
          ...(body.expected_source !== undefined ? { expected_source: cleanSource(body.expected_source) } : {}),
        },
      })
      if (updated.count === 0) return NextResponse.json({ error: 'Test case not found.' }, { status: 404 })
      await auditCases('updated', {
        id: body.id,
        fields: (['question', 'expected', 'expect_handoff', 'category', 'notes', 'enabled', 'must_include', 'must_not_include', 'expected_source'] as const).filter((k) => body[k] !== undefined),
      })
      return NextResponse.json({ ok: true })
    }

    case 'delete_case': {
      if (!isUuid(body.id)) return NextResponse.json({ error: 'Test case not found.' }, { status: 404 })
      const deleted = await prisma.aiEvalCase.deleteMany({
        where: { id: body.id, ai_config_id: aiConfig.id },
      })
      if (deleted.count === 0) return NextResponse.json({ error: 'Test case not found.' }, { status: 404 })
      await auditCases('deleted', { id: body.id, count: deleted.count })
      return NextResponse.json({ ok: true })
    }

    // Questions customers really asked in the last month, not already
    // tests — offered, never added without the admin choosing them.
    case 'suggest_from_chats': {
      const existing = await prisma.aiEvalCase.findMany({
        where: { ai_config_id: aiConfig.id },
        select: { question: true },
      })
      const questions = await realQuestions(accountId, existing.map((c) => c.question))
      return NextResponse.json({ ok: true, questions })
    }

    case 'add_questions': {
      const questions = Array.isArray(body.questions)
        ? body.questions
            .filter((q): q is string => typeof q === 'string')
            .map((q) => q.trim().slice(0, 500))
            .filter(Boolean)
            .slice(0, 50)
        : []
      if (questions.length === 0) return NextResponse.json({ error: 'Choose at least one question.' }, { status: 400 })
      await prisma.aiEvalCase.createMany({
        data: questions.map((question) => ({
          account_id: accountId,
          ai_config_id: aiConfig.id,
          question,
          category: 'from chats',
          notes: 'Asked by a customer. Write what a correct answer must say.',
        })),
      })
      await auditCases('added_from_chats', { count: questions.length })
      return NextResponse.json({ ok: true, added: questions.length })
    }

    case 'run': {
      const limited = checkRateLimit(`ai-batch:${accountId}`, RATE_LIMITS.aiBatch)
      if (!limited.success) return rateLimitResponse(limited)
      try {
        const result = await runEvalSuite({
          accountId,
          aiConfigId: aiConfig.id,
          label: body.label,
        })
        return NextResponse.json({ ok: true, ...result })
      } catch (err) {
        return NextResponse.json(
          { error: err instanceof Error ? err.message : 'The test run failed.' },
          { status: 400 },
        )
      }
    }

    default:
      return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
  }
}
