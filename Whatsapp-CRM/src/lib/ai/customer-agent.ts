/**
 * Generating a customer reply, with the option of looking things up.
 *
 * Sits in front of `generateAiReplyWithFallback` rather than replacing
 * it. Function calling is a Gemini-specific protocol here, and the
 * account may be running on any of five providers — so this module takes
 * the tool path when it can and hands straight back to the existing
 * provider-agnostic path when it cannot. An account on DeepSeek keeps
 * working exactly as before; it just does not get lookups.
 *
 * Two details were established by debugging the Admin assistant against
 * the live API and apply identically here:
 *
 *   1. Tool results must be sent back under role `'user'`. The SDK's
 *      ChatSession wraps them in role `'function'` — the older v1beta
 *      convention — and current models reject that with a 400.
 *   2. The model's own turn must be echoed back **verbatim**, from
 *      `candidates[0].content`, not reconstructed from `functionCalls()`.
 *      Gemini 3.x attaches a `thoughtSignature` to function-call parts,
 *      and rebuilding the turn drops it, producing "Function call is
 *      missing a thought_signature".
 */

import { GoogleGenerativeAI, type Content } from '@/lib/ai/genai'
import { looksLikeLeakedToolCall, stripLeakedToolCalls } from './action-tokens'
import {
  generateAiReplyWithFallback,
  getProviderKeys,
  type AiReplyResult,
} from './providers/registry'
import { decrypt } from '@/lib/whatsapp/encryption'
import { fence, neutralizeFence } from './prompt-fence'
import {
  customerToolDeclarations,
  runCustomerTool,
  type CustomerToolContext,
} from './customer-tools'
import { thinkingConfigFor, isThinkingRejection } from './reasoning'
import { tokensFromGemini, type GeminiUsageMetadata } from './pricing'
import { buildContents } from './turns'
export { buildContents, NO_TEXT_MESSAGE, BUSINESS_STARTED } from './turns'

/** Enough rounds for "look up their enquiry, then check the catalog",
 *  which is the deepest real chain seen. Past this the model is looping
 *  rather than working, and the customer is still waiting. */
const MAX_TOOL_ROUNDS = 4

/** Matches the ceiling used on every other provider call in this app.
 *  Node's fetch has no default timeout — without this a hung provider
 *  waits forever and the customer simply never gets a reply. */
const AI_REQUEST_TIMEOUT_MS = 20_000

export type CustomerReplyResult = AiReplyResult & {
  /** Tool names actually called, in order. Empty when the reply was
   *  generated without lookups, which is the common case. */
  toolsUsed: string[]
  /** Everything the tools returned, serialized. Passed to the validator
   *  as legitimate source material — a price that came from the catalog
   *  is supported even though it appears in no knowledge document. */
  toolOutputs: string[]
  /** A chatbot was started and has already messaged the customer.
   *
   *  The model is told to say nothing further, and mostly does. This is
   *  the part that does not depend on it obeying: the caller must not
   *  send whatever text came back, or the customer gets the assistant
   *  talking over the bot it just handed them to. */
  handedToChatbot: boolean
}

/** Whether a reply for this config and context will run with tools —
 *  the one test, shared with callers that must shape the prompt to
 *  match (a table the assistant will search is not also given as text). */
export function customerToolsUsable(
  aiConfig: { active_provider: string; provider_keys: unknown },
  toolContext: CustomerToolContext | null | undefined,
): boolean {
  return (
    Boolean(toolContext) &&
    aiConfig.active_provider === 'gemini' &&
    Boolean(getProviderKeys(aiConfig).gemini?.api_key)
  )
}

export async function generateCustomerReply(args: {
  aiConfig: {
    active_provider: string
    fallback_provider: string | null
    provider_keys: unknown
    temperature: number
    max_tokens: number
    safety_filter?: string
    reasoning_effort?: string
  }
  systemPrompt: string
  userMessage: string
  conversationHistory: { role: 'user' | 'model'; text: string }[]
  /** Absent, or tools disabled, means the plain provider-agnostic path. */
  toolContext?: CustomerToolContext | null
}): Promise<CustomerReplyResult> {
  const geminiEntry = getProviderKeys(args.aiConfig).gemini

  if (!customerToolsUsable(args.aiConfig, args.toolContext)) {
    const plain = await generateAiReplyWithFallback(
      args.aiConfig,
      args.systemPrompt,
      args.userMessage,
      args.conversationHistory,
    )
    return { ...plain, toolsUsed: [], toolOutputs: [], handedToChatbot: false }
  }

  // Filled as tools run, so a failure in a later round keeps them.
  const ran: ToolRun = { toolsUsed: [], toolOutputs: [], handedToChatbot: false, spent: { inputTokens: 0, outputTokens: 0 } }
  try {
    return await runToolLoop(ran, {
      apiKey: decrypt(geminiEntry!.api_key),
      model: geminiEntry!.model || 'gemini-3.6-flash',
      temperature: args.aiConfig.temperature,
      maxTokens: args.aiConfig.max_tokens,
      systemPrompt: args.systemPrompt,
      userMessage: args.userMessage,
      conversationHistory: args.conversationHistory,
      toolContext: args.toolContext!,
      reasoningEffort: args.aiConfig.reasoning_effort,
    })
  } catch (err) {
    // A failure in the tool path must not cost the customer their
    // reply. The plain path uses the same key and model and has its own
    // fallback provider, so it is a genuine second chance rather than a
    // retry of the same thing.
    console.error('[customer-agent] tool path failed, falling back:', err instanceof Error ? err.message : err)
    // A chatbot already messaged the customer: nothing more to say.
    const { spent, ...found } = ran
    if (ran.handedToChatbot) {
      return { reply: '', usedProvider: 'gemini', usedFallback: false, usage: { ...spent, totalTokens: spent.inputTokens + spent.outputTokens }, truncated: false, ...found }
    }
    // What the tools already found goes with it — tables are not in the
    // plain prompt, so without this a found answer became "we will check"
    // (Hospital, 504 after a successful table search).
    const plain = await generateAiReplyWithFallback(
      args.aiConfig,
      withFound(args.systemPrompt, ran.toolOutputs),
      args.userMessage,
      args.conversationHistory,
    )
    // Rounds that ran before the failure were billed too (spend cap).
    const usage = {
      inputTokens: (plain.usage?.inputTokens ?? 0) + spent.inputTokens,
      outputTokens: (plain.usage?.outputTokens ?? 0) + spent.outputTokens,
      totalTokens: (plain.usage?.totalTokens ?? 0) + spent.inputTokens + spent.outputTokens,
    }
    return { ...plain, usage, ...found }
  }
}

/** The reply text for the leak check only; text() throws on a safety block. */
function textOf(result: { response: { text?: () => string | undefined } }): string {
  try {
    return result.response.text?.() ?? ''
  } catch {
    return ''
  }
}

interface ToolRun {
  toolsUsed: string[]
  toolOutputs: string[]
  handedToChatbot: boolean
  /** Tokens of the rounds that already ran. */
  spent: { inputTokens: number; outputTokens: number }
}

const FOUND_MAX_CHARS = 12_000

/** The system prompt plus what the lookups returned this turn. */
export function withFound(systemPrompt: string, toolOutputs: readonly string[]): string {
  if (toolOutputs.length === 0) return systemPrompt
  // Fenced: a row from a table or sheet is the account's data, and may hold a sentence addressed to the model (prompt-fence.ts).
  const found = fence('LOOKUP', neutralizeFence(toolOutputs.join('\n').slice(0, FOUND_MAX_CHARS)))
  // Only when a search returned rows: [[records]] is filled from those.
  const list = toolOutputs.some((o) => o.includes('"kind":"records"') && !o.includes('"records":[]'))
    ? ' Write [[records]] on its own line where the found list should appear.'
    : ''
  return `${systemPrompt}\n\n## Already looked up for this message\nThese lookups already ran for the customer's latest message. Answer from what they found, and do not promise to check or confirm later — except where a lookup itself says it could not check; then say that, as it asks.${list}\n${found}`
}

/**
 * The shape of a conversation as the API sees it, and nothing else.
 *
 * Roles and part kinds only -- never message text. A customer's words
 * have no business in a server log, and they are not what is in
 * question: every 400 this path has produced has been about the
 * *arrangement* of turns, not their content.
 *
 * Written for the one error nobody could explain from the source:
 * "Requests ending with a model turn are not supported", raised in
 * production against a loop that appends a user turn before every
 * request. Reading the code could not settle it. This makes the next
 * occurrence settle it instead -- the line says exactly what the
 * request ended on, and how it got there.
 */
export function describeTurns(contents: Content[]): string {
  return contents
    .map((c) => {
      const kinds = (c.parts ?? []).map((part) => {
        const p = part as {
          functionCall?: { name?: string }
          functionResponse?: { name?: string }
          text?: string
          thoughtSignature?: unknown
        }
        if (p.functionCall) return `call:${p.functionCall.name ?? '?'}`
        if (p.functionResponse) return `result:${p.functionResponse.name ?? '?'}`
        if (typeof p.text === 'string') return p.text.trim() ? 'text' : 'EMPTY-TEXT'
        // A thought-only part is exactly the kind of turn that could end
        // a request without looking like it carries anything.
        if (p.thoughtSignature !== undefined) return 'thought'
        return 'other'
      })
      return `${c.role}[${kinds.join('+') || 'NO-PARTS'}]`
    })
    .join(' > ')
}

async function runToolLoop(ran: ToolRun, args: {
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  systemPrompt: string
  userMessage: string
  conversationHistory: { role: 'user' | 'model'; text: string }[]
  toolContext: CustomerToolContext
  reasoningEffort?: string
}): Promise<CustomerReplyResult> {
  const genAI = new GoogleGenerativeAI(args.apiKey)

  // Thinking costs the customer seconds on every round of this loop, not
  // just the first — a registration that needs two tool calls pays it
  // three times. See src/lib/ai/reasoning.ts for why the default is
  // lower than Gemini's own.
  const thinking = thinkingConfigFor(args.model, args.reasoningEffort)
  const buildModel = (withThinking: object | undefined) =>
    genAI.getGenerativeModel(
      {
        model: args.model,
        systemInstruction: args.systemPrompt,
        tools: [{ functionDeclarations: customerToolDeclarations(args.toolContext) }],
        generationConfig: {
          temperature: args.temperature,
          maxOutputTokens: args.maxTokens,
          ...(withThinking ?? {}),
        },
      },
      { timeout: AI_REQUEST_TIMEOUT_MS },
    )

  let model = buildModel(thinking)
  let thinkingDropped = false

  /** One generation, retrying without the thinking parameter the first
   *  time a model turns out not to accept it. Every round goes through
   *  here, so the retry cannot be needed twice. */
  const generate = async (contents: Content[]) => {
    try {
      return await model.generateContent({ contents })
    } catch (err) {
      if (thinkingDropped || !thinking || !isThinkingRejection(err)) {
        // The request that was refused, described. `contents` does not
        // leave this function, so the call site cannot report this and
        // its "tool path failed" line has never been enough to act on.
        console.error(
          `[customer-agent] generate refused (${contents.length} turns) -- ${describeTurns(contents)}`,
        )
        throw err
      }
      console.warn('[customer-agent] model rejected the thinking level, retrying without it:', args.model)
      thinkingDropped = true
      model = buildModel(undefined)
      return model.generateContent({ contents })
    }
  }

  const contents: Content[] = buildContents(args.conversationHistory, args.userMessage)

  const { toolsUsed, toolOutputs } = ran

  const addUsage = (usage: GeminiUsageMetadata | undefined) => {
    // Thinking included: Google bills it as output (see pricing.ts).
    const t = tokensFromGemini(usage)
    ran.spent.inputTokens += t.inputTokens
    ran.spent.outputTokens += t.outputTokens
  }

  let result = await generate(contents)
  addUsage(result.response.usageMetadata)

  // A call written as text (action-tokens.ts) is sent back once.
  let nudged = false
  // A call Gemini could not form (MALFORMED_FUNCTION_CALL) is tried once more.
  let retriedMalformed = false
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const calls = result.response.functionCalls()
    if (!calls || calls.length === 0) {
      // Gemini tried to call a tool and produced arguments it could not
      // parse: no call and no text come back (rebuild plan, phase 0).
      // One more try with a note; a second failure leaves the reply
      // empty, and an empty reply goes to a person (decideTurn).
      const candidate = result.response.candidates?.[0] as { finishReason?: string; finishMessage?: string } | undefined
      if (candidate?.finishReason === 'MALFORMED_FUNCTION_CALL' && !retriedMalformed) {
        retriedMalformed = true
        // Only the tool's name: the message repeats the arguments, which
        // can hold the customer's name or symptoms (security review).
        const tool = /(?:default_api[.:])?([a-z][a-z0-9_]*)\s*[({]/i.exec(candidate.finishMessage ?? '')?.[1] ?? 'unknown'
        console.warn(`[customer-agent] malformed function call (${tool}), trying once more`)
        // Its own turn: two user turns in a row are accepted, a text part
        // beside function responses is not documented either way.
        contents.push({
          role: 'user',
          parts: [{ text: 'SYSTEM NOTE: your last function call could not be read and was not run. Make it again with simple arguments, or answer without it.' }],
        })
        result = await generate(contents)
        addUsage(result.response.usageMetadata)
        // The retry is not one of the tool rounds; still bounded by the flag.
        round--
        continue
      }
      const said = textOf(result)
      const turn = result.response.candidates?.[0]?.content
      if (nudged || !turn || !looksLikeLeakedToolCall(said)) break
      nudged = true
      contents.push(turn)
      contents.push({
        role: 'user',
        parts: [{ text: 'SYSTEM NOTE: your last message wrote a tool call as text, and the customer must never see that. If you need a look-up, make it as a real function call. Otherwise write only the reply to the customer.' }],
      })
      result = await generate(contents)
      addUsage(result.response.usageMetadata)
      continue
    }

    // Verbatim, not rebuilt from `calls` — see this file's header for
    // why (thought signatures).
    const modelTurn = result.response.candidates?.[0]?.content
    if (!modelTurn) break
    contents.push(modelTurn)

    // Concurrently, because the model asked for them concurrently.
    //
    // When Gemini returns two function calls in one turn it has decided
    // it needs both before it can answer; running them one after the
    // other made the customer wait for the sum of two database round
    // trips to satisfy a model that was going to wait for both anyway.
    // Order is preserved — Promise.all resolves positionally — so the
    // responses still line up with the calls that asked for them, which
    // the protocol requires.
    const outputs = await Promise.all(
      calls.map((call) =>
        runCustomerTool(
          call.name,
          (call.args ?? {}) as Record<string, unknown>,
          args.toolContext,
        ),
      ),
    )

    const responseParts = calls.map((call, i) => {
      toolsUsed.push(call.name)
      const output = outputs[i]
      toolOutputs.push(JSON.stringify(output))
      if (
        call.name === 'start_chatbot' &&
        output &&
        typeof output === 'object' &&
        (output as { started?: unknown }).started === true
      ) {
        ran.handedToChatbot = true
      }
      return {
        functionResponse: {
          name: call.name,
          // The SDK requires an object; primitives and arrays are
          // wrapped so a tool returning a list doesn't fail the turn.
          response: (output && typeof output === 'object' && !Array.isArray(output)
            ? output
            : { result: output }) as object,
        },
      }
    })

    // 'user', not 'function' — see this file's header.
    contents.push({ role: 'user', parts: responseParts })
    result = await generate(contents)
    addUsage(result.response.usageMetadata)
  }

  const finishReason = result.response.candidates?.[0]?.finishReason

  return {
    // text() itself here: a safety block still throws into the fallback.
    reply: stripLeakedToolCalls(result.response.text() ?? ''),
    usedProvider: 'gemini',
    usedFallback: false,
    usedModel: args.model,
    usage: { ...ran.spent, totalTokens: ran.spent.inputTokens + ran.spent.outputTokens },
    truncated: finishReason === 'MAX_TOKENS',
    toolsUsed,
    toolOutputs,
    handedToChatbot: ran.handedToChatbot,
  }
}
