/**
 * One small doorway to Gemini through Google's current SDK, @google/genai.
 *
 * The old @google/generative-ai SDK is deprecated. Call sites move here in
 * stages (admin features first, the customer reply path last), so each
 * stage can be checked live before the next. This file speaks the shapes
 * the old call sites already use — a schema written with the old
 * SchemaType values, a thinking level from reasoning.ts — and translates:
 *
 *   - schema `type` values: old SDK lowercase ("object") → "OBJECT";
 *   - thinkingConfig.thinkingLevel: "minimal" → "MINIMAL";
 *   - a timeout is always set (the SDK's own, plus our outbound deadline,
 *     since the SDK uses fetch);
 *   - usage comes back in the old `usageMetadata` shape for pricing.ts.
 *
 * The API key is passed per call and never logged.
 */

import { GoogleGenAI } from '@google/genai'
import type { GeminiUsageMetadata } from './pricing'

const DEFAULT_TIMEOUT_MS = 60_000

/** Google refuses a request whose deadline is under 10 s ("400 Manually set
 *  deadline 4s is too short"), and the SDK sends httpOptions.timeout to
 *  Google as that deadline. So Google is always given at least 10 s, and a
 *  shorter deadline of ours (rerank, chunk context) is kept on our side with
 *  an abort signal: we stop waiting on time either way. */
export const GOOGLE_MIN_DEADLINE_MS = 10_000

function deadlines(timeoutMs: number | undefined): { httpTimeout: number; abortSignal?: AbortSignal } {
  const ours = timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (ours >= GOOGLE_MIN_DEADLINE_MS) return { httpTimeout: ours }
  return { httpTimeout: GOOGLE_MIN_DEADLINE_MS, abortSignal: AbortSignal.timeout(Math.max(1, ours)) }
}

/** Schema type names, so moved call sites keep writing `SchemaType.STRING`
 *  without importing the old SDK. Values are what the API expects. */
export const SchemaType = {
  STRING: 'STRING',
  NUMBER: 'NUMBER',
  INTEGER: 'INTEGER',
  BOOLEAN: 'BOOLEAN',
  ARRAY: 'ARRAY',
  OBJECT: 'OBJECT',
} as const

/** A JSON reply schema (OpenAPI subset), as call sites write it. */
export type ResponseSchema = {
  type: string
  description?: string
  enum?: string[]
  items?: ResponseSchema
  properties?: Record<string, ResponseSchema>
  required?: string[]
  nullable?: boolean
  format?: string
  maxItems?: number
  minItems?: number
}

/** A schema with its `type` values upper-cased, recursively (no mutation). */
export function normaliseSchema<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map((s) => normaliseSchema(s)) as unknown as T
  if (!schema || typeof schema !== 'object') return schema
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'type' && typeof v === 'string') out[k] = v.toUpperCase()
    else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, normaliseSchema(pv)]))
    } else if (v && typeof v === 'object') out[k] = normaliseSchema(v)
    else out[k] = v
  }
  return out as T
}

/** reasoning.ts's { thinkingConfig: { thinkingLevel: 'minimal' } } in the new SDK's form. */
export function normaliseThinking(t: { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } } | undefined | null) {
  const c = t?.thinkingConfig
  if (!c) return undefined
  return {
    ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel.toUpperCase() } : {}),
    ...(typeof c.thinkingBudget === 'number' ? { thinkingBudget: c.thinkingBudget } : {}),
  } as Record<string, unknown>
}

export interface GenerateArgs {
  apiKey: string
  model: string
  /** A plain prompt, or the old SDK's array of parts / contents. */
  contents: unknown
  systemInstruction?: string
  /** JSON reply: give a schema (old SchemaType values are fine). */
  responseSchema?: unknown
  responseMimeType?: string
  thinking?: { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } } | null
  temperature?: number
  maxOutputTokens?: number
  timeoutMs?: number
  /** Function calling: the tools the model may ask for (old SchemaType values are fine). */
  tools?: Tool[]
  /** e.g. { functionCallingConfig: { mode: 'NONE' } } to forbid more calls. */
  toolConfig?: ToolConfig
  safetySettings?: SafetySetting[]
}

export interface GenerateResult {
  text: string
  usageMetadata: GeminiUsageMetadata | undefined
}

/** The raw response: candidates (with the model's turn verbatim, thought
 *  signatures included), promptFeedback and usage. */
export interface RawGenerateResponse {
  candidates?: Candidate[]
  promptFeedback?: PromptFeedback
  usageMetadata?: GeminiUsageMetadata
  text?: string
}

function buildConfig(args: GenerateArgs): Record<string, unknown> {
  const thinkingConfig = normaliseThinking(args.thinking)
  return {
    ...(args.systemInstruction ? { systemInstruction: args.systemInstruction } : {}),
    ...(args.responseSchema ? { responseMimeType: args.responseMimeType ?? 'application/json', responseSchema: normaliseSchema(args.responseSchema) } : {}),
    ...(!args.responseSchema && args.responseMimeType ? { responseMimeType: args.responseMimeType } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(typeof args.temperature === 'number' ? { temperature: args.temperature } : {}),
    ...(typeof args.maxOutputTokens === 'number' ? { maxOutputTokens: args.maxOutputTokens } : {}),
    ...(args.tools?.length ? { tools: normaliseSchema(args.tools) } : {}),
    ...(args.toolConfig ? { toolConfig: args.toolConfig } : {}),
    ...(args.safetySettings?.length ? { safetySettings: args.safetySettings } : {}),
  }
}

/** One generateContent call, answered with the raw response. */
export async function geminiGenerateRaw(args: GenerateArgs): Promise<RawGenerateResponse> {
  const { httpTimeout, abortSignal } = deadlines(args.timeoutMs)
  const ai = new GoogleGenAI({ apiKey: args.apiKey, httpOptions: { timeout: httpTimeout } })
  const res = await ai.models.generateContent({
    model: args.model,
    contents: args.contents as never,
    config: { ...buildConfig(args), ...(abortSignal ? { abortSignal } : {}) } as never,
  })
  return res as unknown as RawGenerateResponse
}

export async function geminiGenerate(args: GenerateArgs): Promise<GenerateResult> {
  const res = await geminiGenerateRaw(args)
  return { text: res.text ?? '', usageMetadata: res.usageMetadata as GeminiUsageMetadata | undefined }
}

// ── Embeddings ──────────────────────────────────────────────────────

export interface EmbedArgs {
  apiKey: string
  model: string
  text: string
  taskType?: TaskType
  timeoutMs?: number
}

/** One text → one vector. Throws when no vector comes back. (The API
 *  reports no token usage for embeddings; callers estimate it.) */
export async function geminiEmbed(args: EmbedArgs): Promise<number[]> {
  const { httpTimeout, abortSignal } = deadlines(args.timeoutMs)
  const ai = new GoogleGenAI({ apiKey: args.apiKey, httpOptions: { timeout: httpTimeout } })
  const config = { ...(args.taskType ? { taskType: args.taskType } : {}), ...(abortSignal ? { abortSignal } : {}) }
  const res = await ai.models.embedContent({
    model: args.model,
    contents: [{ role: 'user', parts: [{ text: args.text }] }],
    ...(Object.keys(config).length ? { config } : {}),
  })
  const values = res.embeddings?.[0]?.values
  if (!Array.isArray(values) || values.length === 0) throw new Error('Gemini returned no embedding.')
  return values
}

// ── The old SDK's types and enums ───────────────────────────────────
//
// Values are the strings the API speaks, exactly as the old SDK's enums.

export const FinishReason = {
  FINISH_REASON_UNSPECIFIED: 'FINISH_REASON_UNSPECIFIED',
  STOP: 'STOP',
  MAX_TOKENS: 'MAX_TOKENS',
  SAFETY: 'SAFETY',
  RECITATION: 'RECITATION',
  LANGUAGE: 'LANGUAGE',
  BLOCKLIST: 'BLOCKLIST',
  PROHIBITED_CONTENT: 'PROHIBITED_CONTENT',
  SPII: 'SPII',
  MALFORMED_FUNCTION_CALL: 'MALFORMED_FUNCTION_CALL',
  OTHER: 'OTHER',
} as const

export const FunctionCallingMode = {
  MODE_UNSPECIFIED: 'MODE_UNSPECIFIED',
  AUTO: 'AUTO',
  ANY: 'ANY',
  NONE: 'NONE',
} as const

export const HarmCategory = {
  HARM_CATEGORY_UNSPECIFIED: 'HARM_CATEGORY_UNSPECIFIED',
  HARM_CATEGORY_HATE_SPEECH: 'HARM_CATEGORY_HATE_SPEECH',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  HARM_CATEGORY_HARASSMENT: 'HARM_CATEGORY_HARASSMENT',
  HARM_CATEGORY_DANGEROUS_CONTENT: 'HARM_CATEGORY_DANGEROUS_CONTENT',
  HARM_CATEGORY_CIVIC_INTEGRITY: 'HARM_CATEGORY_CIVIC_INTEGRITY',
} as const
export type HarmCategory = (typeof HarmCategory)[keyof typeof HarmCategory]

export const HarmBlockThreshold = {
  HARM_BLOCK_THRESHOLD_UNSPECIFIED: 'HARM_BLOCK_THRESHOLD_UNSPECIFIED',
  BLOCK_LOW_AND_ABOVE: 'BLOCK_LOW_AND_ABOVE',
  BLOCK_MEDIUM_AND_ABOVE: 'BLOCK_MEDIUM_AND_ABOVE',
  BLOCK_ONLY_HIGH: 'BLOCK_ONLY_HIGH',
  BLOCK_NONE: 'BLOCK_NONE',
} as const
export type HarmBlockThreshold = (typeof HarmBlockThreshold)[keyof typeof HarmBlockThreshold]

export const TaskType = {
  TASK_TYPE_UNSPECIFIED: 'TASK_TYPE_UNSPECIFIED',
  RETRIEVAL_QUERY: 'RETRIEVAL_QUERY',
  RETRIEVAL_DOCUMENT: 'RETRIEVAL_DOCUMENT',
  SEMANTIC_SIMILARITY: 'SEMANTIC_SIMILARITY',
  CLASSIFICATION: 'CLASSIFICATION',
  CLUSTERING: 'CLUSTERING',
} as const
export type TaskType = (typeof TaskType)[keyof typeof TaskType]

export interface FunctionCall {
  name: string
  args: object
}

export interface Part {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: { mimeType: string; data: string }
  functionCall?: FunctionCall
  functionResponse?: { name: string; response: object }
  executableCode?: { language: string; code: string }
  codeExecutionResult?: { outcome: string; output: string }
}

export interface Content {
  role: string
  parts: Part[]
}

/** A tool parameter: the same OpenAPI subset as a reply schema. */
export type FunctionDeclarationSchemaProperty = ResponseSchema

export interface FunctionDeclaration {
  name: string
  description?: string
  parameters?: ResponseSchema
}

export interface Tool {
  functionDeclarations?: FunctionDeclaration[]
}

export interface ToolConfig {
  functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] }
}

export interface SafetySetting {
  category: string
  threshold: string
}

export interface Candidate {
  content?: Content
  finishReason?: string
  finishMessage?: string
  index?: number
}

export interface PromptFeedback {
  blockReason?: string
  blockReasonMessage?: string
}

/** The old SDK's response object: raw fields plus text() / functionCalls(). */
export interface EnhancedGenerateContentResponse {
  candidates?: Candidate[]
  promptFeedback?: PromptFeedback
  usageMetadata?: GeminiUsageMetadata
  text(): string
  functionCalls(): FunctionCall[] | undefined
}

/** The old SDK's error class names and message prefix, so error text
 *  shown to admins and matched by classifiers reads as before. */
export class GoogleGenerativeAIError extends Error {
  constructor(message: string) {
    super(`[GoogleGenerativeAI Error]: ${message}`)
    this.name = 'GoogleGenerativeAIError'
  }
}
export class GoogleGenerativeAIResponseError extends GoogleGenerativeAIError {
  constructor(message: string, readonly response?: unknown) {
    super(message)
    this.name = 'GoogleGenerativeAIResponseError'
  }
}
export class GoogleGenerativeAIFetchError extends GoogleGenerativeAIError {
  constructor(message: string, readonly status?: number, readonly statusText?: string, readonly errorDetails?: unknown) {
    super(message)
    this.name = 'GoogleGenerativeAIFetchError'
  }
}
export class GoogleGenerativeAIAbortError extends GoogleGenerativeAIError {
  constructor(message: string) {
    super(message)
    this.name = 'GoogleGenerativeAIAbortError'
  }
}

/**
 * A new-SDK failure, re-thrown the way the old SDK worded it:
 *   HTTP error → "Error fetching from <url>: [429 RESOURCE_EXHAUSTED] <message> <details>"
 *   timeout    → GoogleGenerativeAIAbortError "Request aborted when fetching <url>: …"
 * The API's status word (RESOURCE_EXHAUSTED, PERMISSION_DENIED…) stands
 * where the old SDK had the HTTP status text, and the details still carry
 * reasons such as API_KEY_INVALID — every classifier keeps matching.
 */
export function toLegacyError(err: unknown, model: string, method: string): Error {
  if (err instanceof GoogleGenerativeAIError) return err
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model.replace(/^models\//, '')}:${method}`
  const e = err instanceof Error ? err : new Error(String(err))
  if (e.name === 'AbortError') {
    const out = new GoogleGenerativeAIAbortError(`Request aborted when fetching ${url}: ${e.message}`)
    out.stack = e.stack
    return out
  }
  const status = (e as { status?: unknown }).status
  if (e.name === 'ApiError' && typeof status === 'number') {
    let message = e.message
    let statusWord = ''
    let details: unknown
    try {
      const body = JSON.parse(e.message) as { error?: { message?: string; status?: string; details?: unknown } }
      if (body?.error) {
        message = body.error.message ?? ''
        statusWord = body.error.status ?? ''
        if (body.error.details) {
          details = body.error.details
          message += ` ${JSON.stringify(details)}`
        }
      }
    } catch {
      // not JSON: keep the SDK's own message
    }
    const out = new GoogleGenerativeAIFetchError(
      `Error fetching from ${url}: [${status}${statusWord ? ` ${statusWord}` : ''}] ${message}`,
      status,
      statusWord,
      details,
    )
    out.stack = e.stack
    return out
  }
  return e
}

function hadBadFinishReason(c: Candidate | undefined): boolean {
  return !!c?.finishReason && ['RECITATION', 'SAFETY', 'LANGUAGE'].includes(c.finishReason)
}

function blockMessage(r: RawGenerateResponse): string {
  let message = ''
  if ((!r.candidates || r.candidates.length === 0) && r.promptFeedback) {
    message += 'Response was blocked'
    if (r.promptFeedback.blockReason) message += ` due to ${r.promptFeedback.blockReason}`
    if (r.promptFeedback.blockReasonMessage) message += `: ${r.promptFeedback.blockReasonMessage}`
  } else if (r.candidates?.[0] && hadBadFinishReason(r.candidates[0])) {
    message += `Candidate was blocked due to ${r.candidates[0].finishReason}`
    if (r.candidates[0].finishMessage) message += `: ${r.candidates[0].finishMessage}`
  }
  return message
}

/**
 * The raw response with the old SDK's text() and functionCalls(), same
 * rules: first candidate only; a candidate stopped for SAFETY, RECITATION
 * or LANGUAGE, or a blocked prompt, throws rather than answering "".
 */
export function legacyResponse(raw: RawGenerateResponse): EnhancedGenerateContentResponse {
  const parts = () => raw.candidates?.[0]?.content?.parts ?? []
  const guard = (what: string) => {
    if (raw.candidates && raw.candidates.length > 0) {
      if (hadBadFinishReason(raw.candidates[0])) throw new GoogleGenerativeAIResponseError(blockMessage(raw), raw)
      return true
    }
    if (raw.promptFeedback) throw new GoogleGenerativeAIResponseError(`${what} not available. ${blockMessage(raw)}`, raw)
    return false
  }
  return {
    candidates: raw.candidates,
    promptFeedback: raw.promptFeedback,
    usageMetadata: raw.usageMetadata,
    text() {
      // No candidates and no block: the SDK's own text (always '' from the
      // live API; kept so a stubbed response with only `text` still reads).
      if (!guard('Text')) return raw.text ?? ''
      const out: string[] = []
      for (const p of parts()) {
        if (p.text) out.push(p.text)
        if (p.executableCode) out.push('\n```' + p.executableCode.language + '\n' + p.executableCode.code + '\n```\n')
        if (p.codeExecutionResult) out.push('\n```\n' + p.codeExecutionResult.output + '\n```\n')
      }
      return out.join('')
    },
    functionCalls() {
      if (!guard('Function call')) return undefined
      const calls = parts().flatMap((p) => (p.functionCall ? [p.functionCall] : []))
      return calls.length ? calls : undefined
    },
  }
}

// ── The old SDK's shape, on the new SDK ─────────────────────────────
//
// Call sites written for @google/generative-ai —
//   new GoogleGenerativeAI(key).getGenerativeModel({ model, generationConfig,
//   systemInstruction }, { timeout }).generateContent(prompt)
//   → result.response.text(), result.response.usageMetadata
// — move by changing only their import to this file. Covers generation with
// a JSON schema, temperature, token limit and thinking level; function
// calling (tools, toolConfig, functionCalls(), candidates verbatim with
// thought signatures); safety settings; inline image/audio/PDF parts; a
// one-shot startChat().sendMessage(); and embedContent. Errors are reworded
// the old SDK's way (toLegacyError). No streaming: nothing here streams.

interface LegacyModelParams {
  model: string
  systemInstruction?: string
  tools?: Tool[]
  toolConfig?: ToolConfig
  safetySettings?: SafetySetting[]
  generationConfig?: {
    responseMimeType?: string
    responseSchema?: unknown
    temperature?: number
    maxOutputTokens?: number
    thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number }
  }
}

type LegacyRequest = string | Array<string | Part> | { contents: Content[]; toolConfig?: ToolConfig }

function isRequestObject(r: unknown): r is { contents: Content[]; toolConfig?: ToolConfig } {
  return !!r && typeof r === 'object' && !Array.isArray(r) && 'contents' in r
}

/** The old SDK's sendMessage input → parts (a string is one text part). */
function toParts(m: string | Array<string | Part>): Part[] {
  const list = Array.isArray(m) ? m : [m]
  return list.map((p) => (typeof p === 'string' ? { text: p } : p))
}

export class GoogleGenerativeAI {
  constructor(private readonly apiKey: string) {}

  getGenerativeModel(params: LegacyModelParams, requestOptions?: { timeout?: number }) {
    const { apiKey } = this
    const g = params.generationConfig ?? {}
    const call = async (contents: unknown, toolConfig?: ToolConfig) => {
      try {
        const raw = await geminiGenerateRaw({
          apiKey,
          model: params.model,
          contents,
          systemInstruction: params.systemInstruction,
          responseSchema: g.responseSchema,
          responseMimeType: g.responseMimeType,
          thinking: g.thinkingConfig ? { thinkingConfig: g.thinkingConfig } : null,
          temperature: g.temperature,
          maxOutputTokens: g.maxOutputTokens,
          timeoutMs: requestOptions?.timeout,
          tools: params.tools,
          toolConfig: toolConfig ?? params.toolConfig,
          safetySettings: params.safetySettings,
        })
        return { response: legacyResponse(raw) }
      } catch (err) {
        throw toLegacyError(err, params.model, 'generateContent')
      }
    }
    return {
      /** A prompt, an array of parts, or { contents, toolConfig? }. */
      async generateContent(request: LegacyRequest | unknown) {
        if (isRequestObject(request)) return call(request.contents, request.toolConfig)
        return call(request)
      },
      /** One-shot chat: history + this message, sent as one request
       *  (the old ChatSession did the same for a single sendMessage). */
      startChat(opts?: { history?: Content[] }) {
        const history = [...(opts?.history ?? [])]
        return {
          async sendMessage(message: string | Array<string | Part>) {
            const turn: Content = { role: 'user', parts: toParts(message) }
            const res = await call([...history, turn])
            const reply = res.response.candidates?.[0]?.content
            history.push(turn)
            if (reply) history.push({ role: 'model', parts: reply.parts ?? [] })
            return res
          },
        }
      },
      /** The old embedContent request shape → { embedding: { values } }. */
      async embedContent(req: { content: Content; taskType?: TaskType }) {
        const text = (req.content.parts ?? []).map((p) => p.text ?? '').join('')
        try {
          const values = await geminiEmbed({ apiKey, model: params.model, text, taskType: req.taskType, timeoutMs: requestOptions?.timeout })
          return { embedding: { values } }
        } catch (err) {
          throw toLegacyError(err, params.model, 'embedContent')
        }
      },
    }
  }
}
