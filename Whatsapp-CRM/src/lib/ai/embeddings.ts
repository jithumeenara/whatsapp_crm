/**
 * Gemini-based embeddings for semantic knowledge retrieval.
 *
 * Deliberately Gemini-only (not multi-provider like the chat-reply
 * side) — pgvector needs one fixed vector dimension per column, and
 * different providers' embedding models aren't dimension-compatible
 * (OpenAI's text-embedding-3-small is 1536-dim, Gemini's is 3072-dim,
 * etc.), so mixing providers isn't a config choice here the way
 * active_provider/fallback_provider is for chat. Gemini was chosen
 * specifically for Malayalam/Indic-language quality, which is what
 * this app's actual customer base needs.
 *
 * Reuses the account's own stored Gemini key (provider_keys.gemini) —
 * same BYO-key model as chat replies, nothing new to configure. An
 * account with no Gemini key simply never gets embeddings synced;
 * src/lib/ai/knowledge.ts falls back to keyword-overlap search for
 * those accounts, unchanged from before this feature existed.
 */

import { GoogleGenerativeAI, TaskType } from '@/lib/ai/genai'
import { createHash, randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { recordAiUsage, estimateTokensFromText } from './usage'
import { normalizeMalayalam } from './term-bridge'
import { aiBudgetOver, contextualText, deterministicContext, generateChunkContext, needsModelContext } from './chunk-context'
import type { QaPair, KnowledgeDocument } from './knowledge'

/** GA/stable — deliberately not gemini-embedding-2-preview, whose name
 *  and behavior can still change before it leaves preview. Verified
 *  against ai.google.dev/gemini-api/docs/models, Sept 2026. Its
 *  documented default output is 3072 dimensions, matching the
 *  ai_knowledge_embeddings.embedding column (migration 064). Changing
 *  this constant later means every existing row becomes a cache miss
 *  (different embedding_model) and gets regenerated, not silently
 *  compared against vectors from the old model. */
export const EMBEDDING_MODEL = 'gemini-embedding-001'

/**
 * The models an account can search by meaning with. gemini-embedding-2
 * (GA April 2026) is offered, not imposed: its vectors cannot be compared
 * with the old model's, so switching re-embeds the whole knowledge base,
 * and whether it answers a given business better is for its accuracy
 * tests to say — run them, switch, run them again, keep the better.
 * Checked against ai.google.dev/gemini-api/docs/embeddings, Sept 2026:
 * both default to 3072 dimensions (this table's column); the new model
 * takes no task_type — the task goes in the text instead.
 */
export const EMBEDDING_MODELS = ['gemini-embedding-001', 'gemini-embedding-2'] as const
export type EmbeddingModel = (typeof EMBEDDING_MODELS)[number]

export function isEmbeddingModel(value: unknown): value is EmbeddingModel {
  return typeof value === 'string' && (EMBEDDING_MODELS as readonly string[]).includes(value)
}

const MODEL_TTL_MS = 30_000
const modelCache = new Map<string, { at: number; value: EmbeddingModel }>()

/**
 * The model this AI config searches with. Kept in ai_configs.embedding_model
 * (migration 117) and read with plain SQL on purpose: the column is not in
 * the Prisma model, so a server whose database lacks it still loads every
 * config — and simply uses the original model.
 */
export async function embeddingModelFor(aiConfigId: string): Promise<EmbeddingModel> {
  const hit = modelCache.get(aiConfigId)
  if (hit && Date.now() - hit.at < MODEL_TTL_MS) return hit.value
  let value: EmbeddingModel = EMBEDDING_MODEL
  try {
    const rows = await prisma.$queryRaw<Array<{ embedding_model: string | null }>>(
      Prisma.sql`SELECT embedding_model FROM ai_configs WHERE id = ${aiConfigId}::uuid`,
    )
    if (isEmbeddingModel(rows[0]?.embedding_model)) value = rows[0].embedding_model as EmbeddingModel
  } catch {
    // No column yet: the original model.
  }
  modelCache.set(aiConfigId, { at: Date.now(), value })
  return value
}

export async function setEmbeddingModel(aiConfigId: string, model: EmbeddingModel): Promise<void> {
  await prisma.$executeRawUnsafe('ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS embedding_model TEXT')
  await prisma.$executeRaw(Prisma.sql`UPDATE ai_configs SET embedding_model = ${model} WHERE id = ${aiConfigId}::uuid`)
  modelCache.delete(aiConfigId)
  invalidateHasEmbeddings(aiConfigId)
}

/** What is sent to the embedding API for one text. The new model is told
 *  the task in the text itself, in Google's documented format. */
export function embeddingRequest(
  text: string,
  kind: 'query' | 'document',
  model: EmbeddingModel,
): { text: string; taskType?: TaskType } {
  if (model === 'gemini-embedding-2') {
    return { text: kind === 'query' ? `task: search result | query: ${text}` : `title: none | text: ${text}` }
  }
  return { text, taskType: kind === 'query' ? TaskType.RETRIEVAL_QUERY : TaskType.RETRIEVAL_DOCUMENT }
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** The exact text embedded for a Q&A pair — both syncKnowledgeEmbeddings
 *  (write path) and knowledge.ts (read path) must use this same
 *  function, or hashes/text drift out of sync and nothing ever matches. */
export function qaPairEmbeddingText(pair: QaPair): string {
  return `${pair.question}\n${pair.answer}`
}
export function qaPairContentHash(pair: QaPair): string {
  return hashText(qaPairEmbeddingText(pair))
}

/** Same pairing for a document chunk (title kept in the embedded text —
 *  it's often the strongest topical signal a short chunk has). */
export function chunkEmbeddingText(chunk: { title: string; text: string }): string {
  return `${chunk.title}\n${chunk.text}`
}
export function chunkContentHash(chunk: { title: string; text: string }): string {
  return hashText(chunkEmbeddingText(chunk))
}

// Shorter than the chat-reply timeout (providers/types.ts) — a slow
// embedding call has an existing, fast graceful fallback (keyword search,
// see knowledge.ts's selectBySemantic try/catch) that a slow chat-reply
// call doesn't, so there's no reason to make the customer wait as long
// before taking it. Previously had no timeout at all — a hung embedding
// call could add its full hang time on top of the actual reply call.
const EMBED_TIMEOUT_MS = 10_000

async function embed(apiKey: string, text: string, kind: 'query' | 'document', modelName: EmbeddingModel): Promise<number[]> {
  const genAI = new GoogleGenerativeAI(apiKey)
  const model = genAI.getGenerativeModel({ model: modelName }, { timeout: EMBED_TIMEOUT_MS })
  const request = embeddingRequest(text, kind, modelName)
  const result = await model.embedContent({
    content: { role: 'user', parts: [{ text: request.text }] },
    ...(request.taskType ? { taskType: request.taskType } : {}),
  })
  return result.embedding.values
}

/** Embeds the customer's incoming message — RETRIEVAL_QUERY biases the
 *  model toward "this is a question, find matching documents", the
 *  asymmetric counterpart to embedDocument below. Using the same task
 *  type for both sides (the naive approach) measurably hurts retrieval
 *  quality for real RAG systems. */
export function embedQuery(apiKey: string, text: string, model: EmbeddingModel = EMBEDDING_MODEL): Promise<number[]> {
  return embed(apiKey, text, 'query', model)
}

/** Embeds one knowledge item (a Q&A pair or document chunk) for storage —
 *  RETRIEVAL_DOCUMENT is the matching other half of the asymmetric pair. */
export function embedDocument(apiKey: string, text: string, model: EmbeddingModel = EMBEDDING_MODEL): Promise<number[]> {
  return embed(apiKey, text, 'document', model)
}

/** pgvector's text input format: "[0.1,0.2,...]". Passed as a plain
 *  string parameter and cast with ::vector in SQL — Prisma has no
 *  native vector type (see the model's Unsupported() field), so every
 *  read/write of the vector column goes through this. */
function vectorLiteral(v: number[]): string {
  return `[${v.join(',')}]`
}

export interface KnowledgeItem {
  contentHash: string
  kind: 'qa' | 'chunk'
  text: string
  /** The entry's title, for a chunk — what the one-line context is written
   *  from (chunk-context.ts). Not part of the hash. */
  title?: string
  /** The passage text alone (without the title in front), for a chunk — what
   *  the context model reads and what decides whether a model call is worth
   *  it. Not part of the hash. Falls back to `text`. */
  body?: string
}

/** Builds the flat item list syncKnowledgeEmbeddings/hasEmbeddings expect,
 *  from an account's raw training_data/knowledge_documents — the one
 *  place both the API route (sync) and knowledge.ts (lookup-by-hash)
 *  derive it from, so they can never disagree about what a "qa"/"chunk"
 *  item's hash or text actually is. */
export function toKnowledgeItems(qaPairs: QaPair[], documentChunks: Array<{ title: string; text: string }>): KnowledgeItem[] {
  const items: KnowledgeItem[] = []
  for (const p of qaPairs) {
    if (!p.question || !p.answer) continue
    items.push({ contentHash: qaPairContentHash(p), kind: 'qa', text: qaPairEmbeddingText(p) })
  }
  for (const c of documentChunks) {
    items.push({ contentHash: chunkContentHash(c), kind: 'chunk', text: chunkEmbeddingText(c), title: c.title, body: c.text })
  }
  return items
}

/** True iff this account has ever synced at least one embedding —
 *  distinguishes "never synced, use keyword search" from "synced but
 *  nothing scored high enough for this particular message" in
 *  knowledge.ts, which must NOT be treated the same way (the second
 *  case is a legitimate low-confidence signal, not a reason to fall
 *  back to a less accurate search method). */
/**
 * Answered from memory for a few minutes at a time.
 *
 * This question sits directly between a customer's message and their
 * reply, it is asked on every single message, and the honest answer
 * changes roughly never — an account that has synced embeddings has them
 * on the next message too. A database round trip to re-establish that
 * bought nothing and cost every reply.
 *
 * The cache is deliberately one-directional in the risk it takes: a
 * false→true flip (somebody just trained the knowledge base for the
 * first time) is pushed straight through by `syncKnowledgeEmbeddings`
 * below, so the improvement is never delayed. Only a true→false flip —
 * which means somebody deleted every embedding they had — waits out the
 * TTL, and for those few minutes retrieval simply finds nothing and
 * falls back to keyword search, which is what it would do anyway.
 */
const HAS_EMBEDDINGS_TTL_MS = 5 * 60_000
const hasEmbeddingsCache = new Map<string, { value: boolean; at: number }>()

/** Called whenever this app's own code changes what is stored, so a
 *  freshly-trained account does not wait out the TTL. */
export function invalidateHasEmbeddings(aiConfigId: string): void {
  hasEmbeddingsCache.delete(aiConfigId)
}

export async function hasEmbeddings(aiConfigId: string): Promise<boolean> {
  const cached = hasEmbeddingsCache.get(aiConfigId)
  if (cached && Date.now() - cached.at < HAS_EMBEDDINGS_TTL_MS) return cached.value

  try {
    const model = await embeddingModelFor(aiConfigId)
    const rows = await prisma.$queryRaw<Array<{ exists: boolean }>>(
      Prisma.sql`SELECT EXISTS(
        SELECT 1 FROM ai_knowledge_embeddings
        WHERE ai_config_id = ${aiConfigId}::uuid AND embedding_model = ${model}
      ) AS exists`,
    )
    const value = rows[0]?.exists ?? false
    hasEmbeddingsCache.set(aiConfigId, { value, at: Date.now() })
    return value
  } catch (err) {
    // No table or no vector extension on this server: meaning search cannot
    // run here, which callers treat exactly like "nothing embedded yet".
    // Not cached, so a passing database error does not switch it off for
    // minutes.
    console.warn('[embeddings] cannot tell whether knowledge is embedded:', err instanceof Error ? err.message : err)
    return false
  }
}

export interface EmbeddingMatch {
  contentHash: string
  kind: 'qa' | 'chunk'
  /** 1 - cosine distance, so 1.0 = identical, 0 = orthogonal, negative =
   *  opposite. Directly usable as a confidence score. */
  similarity: number
}

/** Nearest-neighbor lookup, filtered to one account's rows first (see
 *  the model's schema comment for why no ivfflat/hnsw index is needed
 *  at this scale). */
export async function findSimilarKnowledge(args: {
  aiConfigId: string
  queryVector: number[]
  limit: number
}): Promise<EmbeddingMatch[]> {
  const literal = vectorLiteral(args.queryVector)
  const model = await embeddingModelFor(args.aiConfigId)
  const rows = await prisma.$queryRaw<Array<{ content_hash: string; kind: string; similarity: number }>>(
    Prisma.sql`
      SELECT content_hash, kind, 1 - (embedding <=> ${literal}::vector) AS similarity
      FROM ai_knowledge_embeddings
      WHERE ai_config_id = ${args.aiConfigId}::uuid AND embedding_model = ${model}
      ORDER BY embedding <=> ${literal}::vector
      LIMIT ${args.limit}
    `,
  )
  return rows.map((r) => ({ contentHash: r.content_hash, kind: r.kind as 'qa' | 'chunk', similarity: r.similarity }))
}

/**
 * Search by words, in Postgres (migration 214).
 *
 * The text of every passage is stored beside its vector (content_text:
 * context + passage). Two lists come back, each best first:
 *   - full-text, the 'simple' configuration — no stemmer, so it is safe for
 *     Malayalam and Manglish, which no English stemmer understands;
 *   - trigram word similarity (pg_trgm) for short tokens, codes and names
 *     ("STP-M", "Jithin") that a full-text match on whole words can miss.
 * Both are scoped to this AI config and its embedding model first.
 *
 * Returns null when the words index cannot be used — the column or the
 * index is missing (migration 214 not run), no passage has stored text yet
 * (the knowledge base was trained before this existed), some passage still
 * lacks its text (the next sync fills it in), or the query failed — and the
 * caller uses the in-app word overlap instead. The caller always adds the
 * in-app overlap as well (it understands Malayalam and Manglish endings,
 * which a whole-word match does not). pg_trgm is optional: without it only
 * the full-text list is returned.
 */
export interface KeywordMatches {
  fts: EmbeddingMatch[]
  trigram: EmbeddingMatch[]
}

const KEYWORD_CANDIDATES = 80
const KEYWORD_INDEX_TTL_MS = 5 * 60_000
const keywordIndexCache = new Map<string, { value: boolean; at: number }>()
let trigramAvailable: boolean | null = null

export function invalidateKeywordIndex(aiConfigId: string): void {
  keywordIndexCache.delete(aiConfigId)
}

/** Test hook: forget what was learned about this server (pg_trgm, readiness). */
export function resetKeywordSearchState(): void {
  keywordIndexCache.clear()
  trigramAvailable = null
}

/**
 * True when a query failed because the server lacks the function, operator
 * or extension (Postgres 42883 undefined_function, 42704 undefined_object,
 * 0A000/58P01 extension files) — a permanent property of this database.
 * Anything else (a timeout, a dropped connection, a deadlock) is transient
 * and the next call tries again.
 */
export function isMissingFeatureError(err: unknown): boolean {
  const codes = new Set<string>()
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; meta?: { code?: unknown } }
    if (typeof e.code === 'string') codes.add(e.code)
    if (typeof e.meta?.code === 'string') codes.add(e.meta.code)
  }
  const message = err instanceof Error ? err.message : String(err ?? '')
  // Prisma words it "Raw query failed. Code: `42883`. Message: ..."; node-postgres
  // and Postgres itself say "SQLSTATE 42883".
  const fromMessage = /(?:code|sqlstate)[:= ]*[`"']?([0-9A-Z]{5})/i.exec(message)
  if (fromMessage) codes.add(fromMessage[1])
  if ([...codes].some((c) => c === '42883' || c === '42704')) return true
  return /(function|operator) [^\n]*does not exist|extension "?pg_trgm"? (is not|does not)|type "?[\w.]*"? does not exist/i.test(message)
}

/** A word-search query that cannot be a syntax error: plain words joined by
 *  "or" for websearch_to_tsquery. Letters, marks and digits only. */
export function ftsQueryText(terms: string[]): string {
  const clean = [...new Set(terms.map((t) => normalizeMalayalam(t).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '')).filter((t) => t.length > 1))]
  return clean.slice(0, 16).join(' or ')
}

/**
 * Ready only when at least one passage has its text AND none of this
 * model's passages lacks it. A knowledge base trained before the words index
 * existed has rows with no text; until the next sync backfills them, the
 * index would silently leave those passages out of word search.
 */
async function hasKeywordIndex(aiConfigId: string, model: string): Promise<boolean> {
  const cached = keywordIndexCache.get(aiConfigId)
  if (cached && Date.now() - cached.at < KEYWORD_INDEX_TTL_MS) return cached.value
  const rows = await prisma.$queryRaw<Array<{ exists: boolean; missing: boolean }>>(
    Prisma.sql`SELECT EXISTS(
      SELECT 1 FROM ai_knowledge_embeddings
      WHERE ai_config_id = ${aiConfigId}::uuid AND embedding_model = ${model} AND content_text IS NOT NULL
    ) AS exists,
    EXISTS(
      SELECT 1 FROM ai_knowledge_embeddings
      WHERE ai_config_id = ${aiConfigId}::uuid AND embedding_model = ${model} AND content_text IS NULL
    ) AS missing`,
  )
  const value = (rows[0]?.exists ?? false) && !(rows[0]?.missing ?? false)
  keywordIndexCache.set(aiConfigId, { value, at: Date.now() })
  return value
}

export async function findKeywordKnowledge(args: {
  aiConfigId: string
  terms: string[]
  limit?: number
}): Promise<KeywordMatches | null> {
  const query = ftsQueryText(args.terms)
  if (!query) return { fts: [], trigram: [] }
  const limit = args.limit ?? KEYWORD_CANDIDATES
  try {
    const model = await embeddingModelFor(args.aiConfigId)
    if (!(await hasKeywordIndex(args.aiConfigId, model))) return null
    // ts_rank_cd with normalisation 2 (divide by the passage's length, so a
    // short exact passage beats a long one that merely mentions the words)
    // and 32 (rank / (rank + 1), a 0-1 score).
    const rows = await prisma.$queryRaw<Array<{ content_hash: string; kind: string; rank: number }>>(
      Prisma.sql`
        SELECT content_hash, kind,
               ts_rank_cd(to_tsvector('simple', coalesce(content_text, '')), q.query, 34)::float8 AS rank
        FROM ai_knowledge_embeddings, (SELECT websearch_to_tsquery('simple', ${query}) AS query) AS q
        WHERE ai_config_id = ${args.aiConfigId}::uuid
          AND embedding_model = ${model}
          AND to_tsvector('simple', coalesce(content_text, '')) @@ q.query
        ORDER BY rank DESC
        LIMIT ${limit}::int
      `,
    )
    const toMatch = (r: { content_hash: string; kind: string; rank: number }): EmbeddingMatch => ({
      contentHash: r.content_hash,
      kind: r.kind as 'qa' | 'chunk',
      similarity: Number(r.rank),
    })
    const fts = rows.map(toMatch)

    let trigram: EmbeddingMatch[] = []
    // Short tokens, codes and names: three or more characters, one word each.
    const shortTerms = [...new Set(args.terms.map((t) => normalizeMalayalam(t).toLowerCase()).filter((t) => t.length >= 3 && t.length <= 12 && !/\s/.test(t)))].slice(0, 6)
    if (shortTerms.length > 0 && trigramAvailable !== false) {
      try {
        const trows = await prisma.$queryRaw<Array<{ content_hash: string; kind: string; rank: number }>>(
          Prisma.sql`
            SELECT content_hash, kind,
                   (SELECT max(word_similarity(t, content_text)) FROM unnest(${shortTerms}::text[]) AS t)::float8 AS rank
            FROM ai_knowledge_embeddings
            WHERE ai_config_id = ${args.aiConfigId}::uuid
              AND embedding_model = ${model}
              AND content_text IS NOT NULL
              AND EXISTS (SELECT 1 FROM unnest(${shortTerms}::text[]) AS t WHERE t <% content_text)
            ORDER BY rank DESC
            LIMIT ${limit}::int
          `,
        )
        trigram = trows.map(toMatch)
        trigramAvailable = true
      } catch (err) {
        // Only "this server has no pg_trgm" switches it off for good; a
        // timeout or a dropped connection is tried again on the next message.
        if (isMissingFeatureError(err)) trigramAvailable = false
        console.warn('[embeddings] trigram search unavailable:', err instanceof Error ? err.message : err)
      }
    }
    return { fts, trigram }
  } catch (err) {
    console.error('[embeddings] word search unavailable, using in-app overlap:', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Gives passages trained before migration 214 their searchable text.
 *
 * A sync only embeds hashes it has not seen, so a row embedded earlier never
 * got content_text and would vanish from word search after one edit made
 * the index "ready". This fills content_text (and context, when empty) for
 * this model's rows whose hash is still current — from the plain
 * "<title> — <heading>" context, no model call and no re-embedding. Never
 * throws: a database without the columns simply skips it.
 */
async function backfillSearchText(aiConfigId: string, model: string, items: KnowledgeItem[]): Promise<number> {
  try {
    const rows = await prisma.$queryRaw<Array<{ content_hash: string }>>(
      Prisma.sql`
        SELECT content_hash FROM ai_knowledge_embeddings
        WHERE ai_config_id = ${aiConfigId}::uuid AND embedding_model = ${model} AND content_text IS NULL
      `,
    )
    if (rows.length === 0) return 0
    const byHash = new Map(items.map((i) => [i.contentHash, i]))
    const todo = rows.map((r) => byHash.get(r.content_hash)).filter((i): i is KnowledgeItem => !!i)
    let done = 0
    for (let i = 0; i < todo.length; i += 200) {
      const batch = todo.slice(i, i + 200)
      const contexts = batch.map((it) => (it.kind === 'chunk' && it.title ? deterministicContext(it.title, it.body ?? it.text) : ''))
      const texts = batch.map((it, n) => normalizeMalayalam(contextualText(contexts[n], it.text)))
      done += await prisma.$executeRaw(
        Prisma.sql`
          UPDATE ai_knowledge_embeddings e
          SET content_text = v.t, context = COALESCE(e.context, NULLIF(v.c, ''))
          FROM unnest(${batch.map((it) => it.contentHash)}::text[], ${texts}::text[], ${contexts}::text[]) AS v(h, t, c)
          WHERE e.ai_config_id = ${aiConfigId}::uuid
            AND e.embedding_model = ${model}
            AND e.content_hash = v.h
            AND e.content_text IS NULL
        `,
      )
    }
    return done
  } catch (err) {
    console.warn('[embeddings] could not fill in search text for older passages:', err instanceof Error ? err.message : err)
    return 0
  }
}

/**
 * Keeps ai_knowledge_embeddings in sync with the account's current
 * knowledge base: embeds anything new, deletes anything no longer
 * present (an edited or removed Q&A pair changes its hash, orphaning
 * the old row). Called from PUT /api/ai-config right after the account
 * saves training_data/knowledge_documents — deliberately at save time,
 * not at reply time, so a WhatsApp reply never pays embedding-generation
 * latency; only the "Save" click in Settings does.
 *
 * Embeds each item on its own (a few in parallel, EMBED_CONCURRENCY) so a
 * failed item does not block the others from saving. A single bad or
 * oversized entry logs and is skipped, not a hard failure of the whole
 * sync.
 */
const EMBED_CONCURRENCY = 4

export async function syncKnowledgeEmbeddings(args: {
  aiConfigId: string
  apiKey: string
  items: KnowledgeItem[]
  /** Optional so existing callers keep working; when given, the run is
   *  recorded in the Usage tab. Training can be the largest single
   *  consumer of an account's Gemini quota, so a Usage tab that ignored
   *  it would understate the bill it is there to explain. */
  accountId?: string
}): Promise<{ embedded: number; deleted: number; failed: number; firstError?: string }> {
  const { aiConfigId, apiKey, items, accountId } = args
  const startedAt = Date.now()
  // Rows of the other model are left alone: switching back reuses them.
  const model = await embeddingModelFor(aiConfigId)
  let estimatedTokens = 0
  const currentHashes = new Set(items.map((i) => i.contentHash))

  const existing = await prisma.$queryRaw<Array<{ content_hash: string }>>(
    Prisma.sql`
      SELECT content_hash FROM ai_knowledge_embeddings
      WHERE ai_config_id = ${aiConfigId}::uuid AND embedding_model = ${model}
    `,
  )
  const existingHashes = new Set(existing.map((r) => r.content_hash))

  const staleHashes = [...existingHashes].filter((h) => !currentHashes.has(h))
  let deleted = 0
  if (staleHashes.length > 0) {
    deleted = await prisma.$executeRaw(
      Prisma.sql`
        DELETE FROM ai_knowledge_embeddings
        WHERE ai_config_id = ${aiConfigId}::uuid
          AND embedding_model = ${model}
          AND content_hash IN (${Prisma.join(staleHashes)})
      `,
    )
  }

  // Rows embedded before the words index existed: give them their text now.
  // The word index is only treated as ready once none is left without it.
  await backfillSearchText(aiConfigId, model, items)

  const missing = items.filter((i) => !existingHashes.has(i.contentHash))
  let embedded = 0
  let failed = 0
  // Kept so the screen can say why. A count on its own tells somebody
  // that training failed and nothing they can act on; the reason was
  // going only to console.error, where the person who needs it is not
  // looking.
  let firstError: string | undefined
  // A few at a time instead of one by one: one-at-a-time with a 10 s
  // timeout each made "Train now" on a large knowledge base outlast the
  // HTTP request. Small enough to stay inside the provider's rate limits.
  let next = 0
  let budgetRead: Promise<boolean> | null = null
  const budgetOverOnce = () => (budgetRead ??= aiBudgetOver(accountId!))
  const embedOne = async (item: (typeof missing)[number]) => {
    try {
      // A passage new to the index gets a one-line context first (only
      // here: unchanged passages are already in `existingHashes`).
      let context: string | null = null
      if (item.kind === 'chunk' && item.title) {
        const body = item.body ?? item.text
        // The budget is read once per run, and only when a model call is
        // really going to be made (a long passage, a key, an account).
        const over = apiKey && accountId && needsModelContext(body) ? await budgetOverOnce() : undefined
        const made = await generateChunkContext({ apiKey, accountId, title: item.title, text: body, budgetOver: over })
        context = made.context || null
      }
      const embeddedText = contextualText(context, item.text)
      const vector = await embedDocument(apiKey, embeddedText, model)
      estimatedTokens += estimateTokensFromText(embeddedText)
      const searchText = normalizeMalayalam(embeddedText)
      // Read the count first, then add it: `embedded += await …` reads
      // `embedded` before the await, so workers running side by side
      // overwrote each other's additions and the screen under-counted.
      let added = 0
      try {
        added = await prisma.$executeRaw(
          Prisma.sql`
            INSERT INTO ai_knowledge_embeddings (id, ai_config_id, content_hash, kind, embedding_model, embedding, context, content_text)
            VALUES (${randomUUID()}::uuid, ${aiConfigId}::uuid, ${item.contentHash}, ${item.kind}, ${model}, ${vectorLiteral(vector)}::vector, ${context}, ${searchText})
            ON CONFLICT (ai_config_id, content_hash, embedding_model) DO NOTHING
          `,
        )
        embedded += added
      } catch (insertErr) {
        // Migration 214 not run on this server yet: store the vector alone,
        // as before. Anything else is a real failure.
        if (!/content_text|context|column/i.test(insertErr instanceof Error ? insertErr.message : String(insertErr))) throw insertErr
        added = await prisma.$executeRaw(
          Prisma.sql`
            INSERT INTO ai_knowledge_embeddings (id, ai_config_id, content_hash, kind, embedding_model, embedding)
            VALUES (${randomUUID()}::uuid, ${aiConfigId}::uuid, ${item.contentHash}, ${item.kind}, ${model}, ${vectorLiteral(vector)}::vector)
            ON CONFLICT (ai_config_id, content_hash, embedding_model) DO NOTHING
          `,
        )
        embedded += added
      }
    } catch (err) {
      failed++
      firstError ??= err instanceof Error ? err.message : String(err)
      console.error(
        '[embeddings] failed to embed knowledge item:',
        item.kind,
        item.contentHash.slice(0, 8),
        err instanceof Error ? err.message : err,
      )
    }
  }
  const worker = async () => {
    while (next < missing.length) {
      const item = missing[next++]
      await embedOne(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(EMBED_CONCURRENCY, missing.length) }, worker))

  if (accountId && embedded > 0) {
    void recordAiUsage({
      accountId,
      model,
      feature: 'embedding',
      // Estimated, not vendor-reported — embedContent returns no usage
      // metadata at all. See estimateTokensFromText.
      tokens: { inputTokens: estimatedTokens, outputTokens: 0, totalTokens: estimatedTokens },
      status: failed > 0 ? 'error' : 'success',
      error: failed > 0 ? `${failed} of ${items.length} entries failed to embed` : undefined,
      latencyMs: Date.now() - startedAt,
    })
  }

  // Whatever just happened, the cached answer to "does this account have
  // embeddings" may no longer be true. Cheaper to drop it than to reason
  // about which of the four counts above could have changed it.
  invalidateHasEmbeddings(aiConfigId)
  invalidateKeywordIndex(aiConfigId)

  return { embedded, deleted, failed, firstError }
}

// Re-exported so callers building a KnowledgeDocument-derived item list
// don't need a second import for the type.
export type { KnowledgeDocument }
