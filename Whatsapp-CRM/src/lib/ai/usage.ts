/**
 * Records what each AI call actually consumed.
 *
 * Two rules this module exists to hold:
 *
 *  1. Recording never breaks the thing being recorded. Every write is
 *     wrapped and failure-tolerant — a customer's WhatsApp reply must
 *     not depend on an analytics insert succeeding.
 *  2. Measured and estimated are kept separate. Token counts come from
 *     the provider's own response, so they're what the vendor counted.
 *     Cost comes from pricing.ts and is therefore an estimate — every
 *     surface that displays it says "estimated", and says which
 *     figures are guesses rather than published rates.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export type UsageFeature =
  | 'chat_customer'
  | 'chat_admin'
  /// The AI template kit (Templates → Suggest templates).
  | 'template_kit'
  /// Admin Chat: an admin's question from WhatsApp or Telegram.
  | 'admin_chat'
  | 'test'
  | 'embedding'
  | 'translation'
  /// "Improve" in the composer: an agent's typed message rewritten to
  /// read professional. Its own line so its cost is not hidden in chat.
  | 'message_polish'
  /// Sheet routing: a rule drafted from a sentence (Data Store → Sheet routing).
  | 'sheet_rule'
  /// Q&A drafted from staff chats for the owner to approve (AI quality → Knowledge).
  | 'knowledge_suggest'
  /// The lead page's "Summarise this chat" (2–3 sentences, on request).
  /// Its translations are recorded as 'translation'.
  | 'lead_summary'
  /// The Lead AI agent: rating a lead and drafting a follow-up (src/lib/lead-agent).
  | 'lead_agent'
  /// Reports → Performance guide: AI suggestions from the guide's own facts (opt-in).
  | 'report_guide'
  | 'validation'
  /// The one call made when the assistant cannot answer: is this a
  /// lead, what is it about, can we help, how urgent, did they name a
  /// time. Its own line because it runs on every handover and is the
  /// first thing anybody will want to check the cost of.
  | 'judgement'
  /// What the assistant already knows about a conversation, written after
  /// each reply when memory is on (conversation-memory-update.ts).
  | 'conversation_memory'
  /// Rebuild phase 2: reading the customer's message before a reply is
  /// written (turn-understand.ts). Its own line: it runs on every message
  /// when switched on, so its cost must be visible by itself.
  | 'understand'
  /// Checking a reply's statements about the business against its
  /// material before sending (claim-check.ts). Its own line, like
  /// 'understand': it runs on every reply when switched on.
  | 'claim_check'
  /// Reading what a sent reply did (reply-acts.ts): offered, promised.
  | 'reply_acts'
  /// Grading a run of the evaluation suite. Tracked separately from
  /// 'test' so a suite run's cost is visible as its own line rather
  /// than blurred into the Test AI screen's usage.
  | 'eval_grading'
  /// Comments: the opt-in read of each new Instagram/Facebook comment
  /// (sentiment, intent, language) — src/lib/meta/comment-ai.ts.
  | 'comment_read'
  /// Text-to-speech for a voice reply, on the built-in Gemini engine.
  /// Billed in audio output tokens, which dominate a voice note's cost.
  ///
  /// Every row recorded before Google Cloud TTS was tracked at all is a
  /// Gemini one, so this has always meant exactly what it means now —
  /// no history is reinterpreted by the split.
  | 'tts'
  /// The same job on Google Cloud TTS, kept apart because the two are
  /// not comparable: different voices, different quality, and one is
  /// billed per audio token while the other is billed per character.
  /// Adding them into a single "voice" line would hide which engine an
  /// account is actually paying for.
  | 'tts_cloud'
  /// Turning a customer's voice note into text.
  | 'transcription'
  /// Reading a scanned PDF into the knowledge base. Its own line
  /// because it is one of the larger single charges an account can
  /// incur here — a 60-page scan is 60 images of input — and one it
  /// pays once per document rather than per message.
  | 'pdf_ocr'
  /// Reading a finished conversation to decide whether it was a real
  /// enquiry. Its own line because it is the one charge an account
  /// incurs per conversation rather than per message, and because
  /// somebody weighing up whether the Suggested tab earns its keep
  /// needs to see what it costs beside what it found.
  | 'lead_detect'
  /// Embedding a customer's message to search the knowledge base — once
  /// per message that semantic search answers. Apart from 'embedding'
  /// (training), which is paid once per knowledge item, because this one
  /// grows with message volume and the two answer different questions.
  | 'retrieval'
  /// A live, spoken session in the voice console. Billed per turn for the
  /// whole context so far, audio far dearer than text, and recorded once
  /// per session when it ends.
  | 'live_voice'
  /// Reading an image a customer sent — its text and what it shows
  /// (image-reading.ts). Once per image, and only for accounts that
  /// switched it on.
  | 'image_reading'
  /// Reading a file a customer sent — a PDF or text file. Its own line
  /// because a long PDF costs far more than a photo (every page counts).
  | 'file_reading'

import { cacheWasReported, estimateCostUsd, type TokenCounts } from './pricing'

// Re-exported so every existing import of these from usage.ts keeps
// working. The numbers live in pricing.ts; this module is about
// writing rows.
export {
  estimateCostUsd,
  estimateCloudTtsCostUsd,
  liveVoiceCostUsd,
  tokensFromGemini,
  priceFor,
  isLooselyPriced,
  PRICES_CHECKED_ON,
  type ResolvedPrice,
  type TokenCounts,
} from './pricing'

export interface RecordUsageArgs {
  accountId: string
  provider?: string
  model: string
  feature: UsageFeature
  tokens?: Partial<TokenCounts>
  status?: 'success' | 'error'
  error?: string
  latencyMs?: number
  /** Overrides the token-based estimate. For work that is genuinely not
   *  billed in tokens — Google Cloud TTS charges per character — where
   *  deriving a cost from a token count would be inventing one. */
  costUsd?: number
  /** Whom the call was for: the signed-in person whose action caused it.
   *  Leave out for work done for nobody in particular (training, evaluation). */
  userId?: string | null
  /** The conversation it was about. Its channel and WhatsApp number are
   *  looked up from it, inside the business, unless given. */
  conversationId?: string | null
  channel?: string | null
  whatsappConfigId?: string | null
}

export async function recordAiUsage(args: RecordUsageArgs): Promise<void> {
  const tokens: TokenCounts = {
    inputTokens: args.tokens?.inputTokens ?? 0,
    outputTokens: args.tokens?.outputTokens ?? 0,
    totalTokens:
      args.tokens?.totalTokens ?? (args.tokens?.inputTokens ?? 0) + (args.tokens?.outputTokens ?? 0),
    // Billed at the cached rate (pricing.ts CACHED_INPUT_SHARE).
    ...(args.tokens?.cachedInputTokens ? { cachedInputTokens: args.tokens.cachedInputTokens } : {}),
  }

  try {
    // Who and where. A conversation that cannot be found leaves the channel
    // and number empty; the call is still recorded.
    let channel = args.channel ?? null
    let whatsappConfigId = args.whatsappConfigId ?? null
    if (args.conversationId && (!channel || !whatsappConfigId)) {
      const conversation = await prisma.conversation
        .findFirst({
          where: { id: args.conversationId, account_id: args.accountId },
          select: { channel: true, whatsapp_config_id: true },
        })
        .catch(() => null)
      channel = channel ?? conversation?.channel ?? null
      whatsappConfigId = whatsappConfigId ?? conversation?.whatsapp_config_id ?? null
    }

    const event = await prisma.aiUsageEvent.create({
      data: {
        account_id: args.accountId,
        provider: args.provider ?? 'gemini',
        model: args.model,
        feature: args.feature,
        input_tokens: tokens.inputTokens,
        output_tokens: tokens.outputTokens,
        total_tokens: tokens.totalTokens,
        cost_usd: args.costUsd ?? estimateCostUsd(args.model, tokens),
        status: args.status ?? 'success',
        // Truncated: an error string is for recognizing a pattern in the
        // Usage tab, not for storing a full stack trace per call.
        error: args.error ? args.error.slice(0, 500) : null,
        latency_ms: args.latencyMs ?? null,
        user_id: args.userId ?? null,
        conversation_id: args.conversationId ?? null,
        channel,
        whatsapp_config_id: whatsappConfigId,
      },
      select: { id: true },
    })
    await recordCachedTokens(event?.id, args, tokens)
  } catch (err) {
    // Deliberately swallowed. See this module's own header: usage
    // recording is observability, and observability failing is not a
    // reason for the feature being observed to fail.
    console.error('[ai-usage] could not record usage:', err instanceof Error ? err.message : err)
  }
}

/** Calls whose input Google never reuses from its cache: counting them as
 *  "0 reused" would only pull the Usage tab's share down. */
const NOT_CACHEABLE = new Set<UsageFeature>([
  'embedding', 'retrieval', 'transcription', 'tts', 'tts_cloud', 'live_voice', 'validation',
])

/**
 * How many input tokens Google reused from its cache (migration 241), for
 * the Usage tab and RAG plan Phase C. Plain SQL on purpose: the column is
 * not in the Prisma model, so a server that has not run the migration keeps
 * recording every call and only loses this one figure.
 */
async function recordCachedTokens(eventId: string | undefined, args: RecordUsageArgs, tokens: TokenCounts): Promise<void> {
  if (!eventId || tokens.inputTokens <= 0) return
  if ((args.provider ?? 'gemini') !== 'gemini' || NOT_CACHEABLE.has(args.feature)) return
  // A positive count is always real. Otherwise only Google's own report
  // (tokensFromGemini) can say "none reused"; counts copied by hand lost the
  // figure, so they stay unknown (NULL) instead of pulling the share down.
  if (!((tokens.cachedInputTokens ?? 0) > 0) && !cacheWasReported(args.tokens)) return
  const cached = Math.min(Math.max(0, Math.floor(tokens.cachedInputTokens ?? 0)), tokens.inputTokens)
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_usage_events SET cached_input_tokens = ${cached}
                 WHERE id = ${eventId}::uuid AND account_id = ${args.accountId}::uuid`,
    )
  } catch (err) {
    if (!cachedColumnWarned) {
      cachedColumnWarned = true
      console.warn('[ai-usage] cached tokens not saved (migration 241 not run?):', err instanceof Error ? err.message : err)
    }
  }
}
let cachedColumnWarned = false

/**
 * Approximates a token count from raw text, for the one case where the
 * provider genuinely doesn't report one: Gemini's embedContent response
 * carries only the vector, no usageMetadata (verified against the
 * installed SDK's EmbedContentResponse type, which has exactly one
 * field). ~4 characters per token is the usual English-ish rule of
 * thumb and is wrong for Malayalam, so this is a floor on the real
 * number, not a measurement.
 *
 * Kept as its own named function, rather than inlined at the call site,
 * so it is obvious in the usage record which numbers were counted by
 * the vendor and which were estimated here.
 */
export function estimateTokensFromText(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

