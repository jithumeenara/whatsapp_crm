import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The doorway to the new Gemini SDK: old-style schemas and thinking levels
 * are translated, a timeout is always set, and text and usage come back in
 * the shapes the rest of the app reads.
 */

const h = vi.hoisted(() => ({ ctor: null as unknown, req: null as unknown, res: null as unknown, fail: null as unknown, embedReq: null as unknown, embedRes: null as unknown }))
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async (req: unknown) => {
        h.req = req
        if (h.fail) throw h.fail
        if (h.res) return h.res
        return { text: '{"ok":true}', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 4 } }
      },
      embedContent: async (req: unknown) => {
        h.embedReq = req
        if (h.fail) throw h.fail
        return h.embedRes ?? { embeddings: [{ values: [0.1, 0.2] }] }
      },
    }
    constructor(opts: unknown) { h.ctor = opts }
  },
}))

import { geminiGenerate, normaliseSchema, normaliseThinking } from './genai'

beforeEach(() => { h.ctor = null; h.req = null; h.res = null; h.fail = null; h.embedReq = null; h.embedRes = null })

describe('normalising old-SDK shapes', () => {
  it('schema types are upper-cased all the way down, property names untouched', () => {
    const s = { type: 'object', properties: { type: { type: 'string' }, list: { type: 'array', items: { type: 'integer' } } }, required: ['type'] }
    expect(normaliseSchema(s)).toEqual({ type: 'OBJECT', properties: { type: { type: 'STRING' }, list: { type: 'ARRAY', items: { type: 'INTEGER' } } }, required: ['type'] })
  })
  it('thinking level becomes the enum the new SDK expects', () => {
    expect(normaliseThinking({ thinkingConfig: { thinkingLevel: 'minimal' } })).toEqual({ thinkingLevel: 'MINIMAL' })
    expect(normaliseThinking(undefined)).toBeUndefined()
  })
})

describe('the old-SDK shape on the new SDK', () => {
  it('getGenerativeModel().generateContent() sends the same request and answers like the old SDK', async () => {
    const { GoogleGenerativeAI } = await import('./genai')
    const model = new GoogleGenerativeAI('k').getGenerativeModel(
      { model: 'm', systemInstruction: 'sys', generationConfig: { responseMimeType: 'application/json', responseSchema: { type: 'object' }, temperature: 0, thinkingConfig: { thinkingLevel: 'low' } } },
      { timeout: 4000 },
    )
    const res = await model.generateContent('hello')
    // Google is given at least 10 s; our own 4 s is kept by an abort signal
    // (owner approved this change, 2026-12-06 — see 'short deadlines').
    expect(h.ctor).toEqual({ apiKey: 'k', httpOptions: { timeout: 10_000 } })
    expect(h.req).toEqual({
      model: 'm',
      contents: 'hello',
      config: { systemInstruction: 'sys', responseMimeType: 'application/json', responseSchema: { type: 'OBJECT' }, thinkingConfig: { thinkingLevel: 'LOW' }, temperature: 0, abortSignal: expect.any(AbortSignal) },
    })
    expect(res.response.text()).toBe('{"ok":true}')
    expect(res.response.usageMetadata).toMatchObject({ promptTokenCount: 10 })
  })
})

describe('geminiGenerate', () => {
  it('sends model, prompt and config, always with a timeout; returns text and usage', async () => {
    const r = await geminiGenerate({
      apiKey: 'k', model: 'gemini-3.5-flash-lite', contents: 'hi', systemInstruction: 'be brief',
      responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      thinking: { thinkingConfig: { thinkingLevel: 'minimal' } },
    })
    expect(h.ctor).toEqual({ apiKey: 'k', httpOptions: { timeout: 60_000 } })
    expect(h.req).toEqual({
      model: 'gemini-3.5-flash-lite',
      contents: 'hi',
      config: {
        systemInstruction: 'be brief',
        responseMimeType: 'application/json',
        responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      },
    })
    expect(r).toEqual({ text: '{"ok":true}', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 4 } })
  })
})

describe('function calling, chat, embeddings and errors on the new SDK', () => {
  it('tools and toolConfig are sent; functionCalls() and the verbatim model turn come back', async () => {
    const { GoogleGenerativeAI } = await import('./genai')
    const modelTurn = { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'sig' }] }
    h.res = { candidates: [{ content: modelTurn, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 3 } }
    const model = new GoogleGenerativeAI('k').getGenerativeModel(
      {
        model: 'm',
        systemInstruction: 'sys',
        tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }],
        generationConfig: { maxOutputTokens: 100 },
      },
      { timeout: 20_000 },
    )
    const contents = [{ role: 'user', parts: [{ text: 'hi' }] }]
    const res = await model.generateContent({ contents, toolConfig: { functionCallingConfig: { mode: 'NONE' } } })
    expect(h.ctor).toEqual({ apiKey: 'k', httpOptions: { timeout: 20_000 } })
    expect(h.req).toEqual({
      model: 'm',
      contents,
      config: {
        systemInstruction: 'sys',
        maxOutputTokens: 100,
        tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'OBJECT', properties: { q: { type: 'STRING' } } } }] }],
        toolConfig: { functionCallingConfig: { mode: 'NONE' } },
      },
    })
    expect(res.response.functionCalls()).toEqual([{ name: 'lookup', args: { q: 'x' } }])
    expect(res.response.candidates?.[0]?.content).toBe(modelTurn)
    expect(res.response.text()).toBe('')
    expect(res.response.usageMetadata).toEqual({ promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 3 })
  })

  it("text() joins the first candidate's text parts and throws on a safety stop, like the old SDK", async () => {
    const { legacyResponse } = await import('./genai')
    const ok = legacyResponse({ candidates: [{ content: { role: 'model', parts: [{ text: 'a' }, { text: 'b' }] }, finishReason: 'MAX_TOKENS' }] })
    expect(ok.text()).toBe('ab')
    expect(ok.functionCalls()).toBeUndefined()
    const blocked = legacyResponse({ candidates: [{ finishReason: 'SAFETY' }] })
    expect(() => blocked.text()).toThrow('[GoogleGenerativeAI Error]: Candidate was blocked due to SAFETY')
    const prompt = legacyResponse({ promptFeedback: { blockReason: 'OTHER' } })
    expect(() => prompt.functionCalls()).toThrow('Function call not available. Response was blocked due to OTHER')
  })

  it('startChat().sendMessage() sends history plus the message, with safety settings', async () => {
    const { GoogleGenerativeAI } = await import('./genai')
    h.res = { candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] }
    const safety = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }]
    const chat = new GoogleGenerativeAI('k')
      .getGenerativeModel({ model: 'm', safetySettings: safety, generationConfig: { temperature: 0.4 } }, { timeout: 1000 })
      .startChat({ history: [{ role: 'user', parts: [{ text: 'q1' }] }, { role: 'model', parts: [{ text: 'a1' }] }] })
    const res = await chat.sendMessage([{ text: 'q2' }])
    expect(h.req).toEqual({
      model: 'm',
      contents: [
        { role: 'user', parts: [{ text: 'q1' }] },
        { role: 'model', parts: [{ text: 'a1' }] },
        { role: 'user', parts: [{ text: 'q2' }] },
      ],
      config: { temperature: 0.4, safetySettings: safety, abortSignal: expect.any(AbortSignal) },
    })
    expect(res.response.text()).toBe('hello')
  })

  it('embedContent sends the text and task type with a timeout and returns the vector', async () => {
    const { GoogleGenerativeAI, geminiEmbed } = await import('./genai')
    const model = new GoogleGenerativeAI('k').getGenerativeModel({ model: 'gemini-embedding-001' }, { timeout: 10_000 })
    const res = await model.embedContent({ content: { role: 'user', parts: [{ text: 'fees' }] }, taskType: 'RETRIEVAL_QUERY' })
    expect(h.ctor).toEqual({ apiKey: 'k', httpOptions: { timeout: 10_000 } })
    expect(h.embedReq).toEqual({ model: 'gemini-embedding-001', contents: [{ role: 'user', parts: [{ text: 'fees' }] }], config: { taskType: 'RETRIEVAL_QUERY' } })
    expect(res).toEqual({ embedding: { values: [0.1, 0.2] } })
    h.embedRes = { embeddings: [] }
    await expect(geminiEmbed({ apiKey: 'k', model: 'gemini-embedding-2', text: 't' })).rejects.toThrow('Gemini returned no embedding.')
    expect(h.embedReq).toEqual({ model: 'gemini-embedding-2', contents: [{ role: 'user', parts: [{ text: 't' }] }] })
  })

  it("an API error and a timeout are reworded the old SDK's way, keeping status and reasons", async () => {
    const { GoogleGenerativeAI } = await import('./genai')
    const model = new GoogleGenerativeAI('k').getGenerativeModel({ model: 'gemini-3.6-flash' })
    const body = { error: { code: 429, message: 'You exceeded your current quota', status: 'RESOURCE_EXHAUSTED', details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] } }
    h.fail = Object.assign(new Error(JSON.stringify(body)), { name: 'ApiError', status: 429 })
    const err = (await model.generateContent('hi').catch((e: unknown) => e)) as Error & { status?: number }
    expect(err.message).toBe(
      '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent: [429 RESOURCE_EXHAUSTED] You exceeded your current quota [{"reason":"RATE_LIMIT_EXCEEDED"}]',
    )
    expect(err.status).toBe(429)
    h.fail = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    const abort = (await model.generateContent('hi').catch((e: unknown) => e)) as Error
    expect(abort.name).toBe('GoogleGenerativeAIAbortError')
    expect(abort.message).toMatch(/Request aborted when fetching .*: This operation was aborted/)
  })
})

/**
 * Bug (Hospital log, 2026-12-06): every rerank failed with "400 Manually set
 * deadline 4s is too short. Minimum allowed deadline is 10s." The new SDK
 * sends httpOptions.timeout to Google as X-Server-Timeout, and Google refuses
 * anything under 10 s — so short-deadline calls (rerank 4 s, chunk context
 * 6 s) never ran. Google must be given at least 10 s; our own shorter
 * deadline is kept on the client side.
 */
describe('short deadlines', () => {
  it('never asks Google for a deadline under 10 s, but still stops waiting at our own', async () => {
    const { geminiGenerate } = await import('./genai')
    await geminiGenerate({ apiKey: 'k', model: 'm', contents: 'hi', timeoutMs: 4000 })
    expect((h.ctor as { httpOptions: { timeout: number } }).httpOptions.timeout).toBeGreaterThanOrEqual(10_000)
    expect((h.req as { config: { abortSignal?: unknown } }).config.abortSignal).toBeInstanceOf(AbortSignal)
  })
  it('the same for embeddings', async () => {
    const { geminiEmbed } = await import('./genai')
    await geminiEmbed({ apiKey: 'k', model: 'e', text: 't', timeoutMs: 2500 })
    expect((h.ctor as { httpOptions: { timeout: number } }).httpOptions.timeout).toBeGreaterThanOrEqual(10_000)
  })
})
