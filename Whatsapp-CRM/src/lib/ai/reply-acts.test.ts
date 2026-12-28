/**
 * SP Fort live test, 28 Dec 2026 (fc954cc8): word lists missed two replies.
 * - "…വ്യക്തമാക്കിയാൽ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യാൻ സഹായിക്കാം." was not
 *   seen as an offer, so the next reply offered the booking again.
 * - "…ടീമുമായി ഒത്തുനോക്കി അറിയിക്കാം." was not seen as a promise: no
 *   alert, no follow-up, the promise was never kept.
 * Now a small structured read of the reply decides; a sentence the model
 * names must be in the reply word for word.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const model = vi.hoisted(() => ({ text: '{}', throws: null as Error | null }))
vi.mock('@/lib/ai/genai', () => ({
  SchemaType: { OBJECT: 'object', ARRAY: 'array', STRING: 'string', BOOLEAN: 'boolean' },
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        generateContent: async () => {
          if (model.throws) throw model.throws
          return { response: { text: () => model.text, usageMetadata: {} } }
        },
      }
    }
  },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {}, tokensFromGemini: () => ({}) }))
const sql = vi.hoisted(() => ({ calls: [] as unknown[] }))
vi.mock('@/lib/db', () => ({ prisma: { $executeRaw: async (q: unknown) => { sql.calls.push(q); return 1 } } }))

import { actsFromMeta, readReplyActs, storeReplyActs } from './reply-acts'
import { historyTurns } from './history'
import { planPromptBlock } from './turn-act'
import type { StoredPlan } from './turn-practice'

const OFFER =
  'അതെ, കാന്റീനിൽ വെജിറ്റേറിയൻ ഭക്ഷണം ലഭ്യമാണ്.\n\nതാങ്കൾക്ക് ഏത് വിഭാഗത്തിലെ ഡോക്ടറെയാണ് കാണേണ്ടത് എന്ന് വ്യക്തമാക്കിയാൽ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യാൻ സഹായിക്കാം.'
const OFFER_SENTENCE = 'താങ്കൾക്ക് ഏത് വിഭാഗത്തിലെ ഡോക്ടറെയാണ് കാണേണ്ടത് എന്ന് വ്യക്തമാക്കിയാൽ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യാൻ സഹായിക്കാം.'
const PROMISE = 'അതെ, ഹോസ്പിറ്റലിൽ കാന്റീൻ സൗകര്യം ലഭ്യമാണ്.\n\nഎന്നാൽ കാന്റീൻ തുറക്കുന്ന കൃത്യമായ സമയം ടീമുമായി ഒത്തുനോക്കി അറിയിക്കാം.'
const PROMISE_SENTENCE = 'എന്നാൽ കാന്റീൻ തുറക്കുന്ന കൃത്യമായ സമയം ടീമുമായി ഒത്തുനോക്കി അറിയിക്കാം.'

const answer = (o: Record<string, unknown>) => JSON.stringify({ offers_next_step: '', promises_followup: '', asks_call_time: '', ...o })

beforeEach(() => {
  model.text = '{}'
  model.throws = null
})

describe('reading what a reply did', () => {
  it('sees the conditional booking offer', async () => {
    model.text = answer({ offers_next_step: OFFER_SENTENCE })
    const r = await readReplyActs({ accountId: 'a', apiKey: 'k', reply: OFFER })
    expect(r).toMatchObject({ offers: true, promises: false, asksTime: false, by: 'model' })
  })

  it('sees "check with the team and let you know" as a promise', async () => {
    model.text = answer({ promises_followup: PROMISE_SENTENCE })
    const r = await readReplyActs({ accountId: 'a', apiKey: 'k', reply: PROMISE })
    expect(r?.promises).toBe(true)
  })

  it('drops a sentence that is not in the reply', async () => {
    model.text = answer({ offers_next_step: 'Shall I book an appointment for you?' })
    const r = await readReplyActs({ accountId: 'a', apiKey: 'k', reply: PROMISE })
    expect(r?.offers).toBe(false)
  })

  it('a failure or bad JSON is "not read", never a throw', async () => {
    model.text = 'not json'
    expect(await readReplyActs({ accountId: 'a', apiKey: 'k', reply: OFFER })).toBeNull()
    model.throws = new Error('boom')
    expect(await readReplyActs({ accountId: 'a', apiKey: 'k', reply: OFFER })).toBeNull()
    expect(await readReplyActs({ accountId: 'a', apiKey: '', reply: OFFER })).toBeNull()
  })

  it('is merged into the sent reply\'s meta, and read back', async () => {
    sql.calls = []
    await storeReplyActs({ conversationId: 'c', providerMessageId: 'wamid.1', acts: { offers: true, promises: false, asksTime: false, by: 'model' } })
    expect(JSON.stringify(sql.calls[0])).toMatch(/COALESCE\(ai_meta/)
    await storeReplyActs({ conversationId: 'c', providerMessageId: 'wamid.1', acts: null })
    expect(sql.calls).toHaveLength(1)
    expect(actsFromMeta({ acts: { offers: true, promises: false, asksTime: false, by: 'model' } })).toEqual({ offers: true, promises: false, asksTime: false, by: 'model' })
    expect(actsFromMeta({ acts: { offers: 'yes' } })).toBeNull()
  })
})

describe('the next reply is told not to offer again', () => {
  const plan: StoredPlan = {
    mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null,
    intent: null, emotion: null, red_flag: false, wants_person: false, tables: [], want: '', ms: 0,
  }

  it('a stored offer marks the history turn, and the plan carries it', () => {
    const turns = historyTurns([
      { sender_type: 'customer', content_text: 'canteen ഉണ്ടോ?' },
      { sender_type: 'bot', content_text: OFFER, bot_source: 'ai_auto_reply', ai_meta: { acts: { offers: true, promises: false, asksTime: false, by: 'model' } } },
    ])
    expect(turns.at(-1)?.offered).toBe(true)
    const block = planPromptBlock({ ...plan, offeredBefore: true }, [OFFER])
    expect(block).toMatch(/already offered the next step/)
  })
})

describe('both AI paths keep a promise the words missed', () => {
  const src = (f: string) => require('node:fs').readFileSync(require('node:path').join(__dirname, f), 'utf8') as string
  it('auto-reply reads the sent reply and keeps its promise', () => {
    const s = src('auto-reply.ts')
    expect(s).toMatch(/providerMessageId, meta: replyMeta \}\)\s*\.then\(async \(\) => \{\s*const acts = await replyActs\(\)/)
    expect(s).toMatch(/else if \(!askedForPerson\) void replyActs\(\)\.then\(\(a\) => \{ if \(a\?\.promises\) keepPromise\(\) \}\)/)
  })
  it('the chatbot ai_reply step does too', () => {
    const s = src('../flows/engine.ts')
    expect(s).toMatch(/providerMessageId, meta: replyMeta \}\)\s*\.then\(async \(\) => \{\s*const acts = await replyActs\(\)/)
    expect(s).toMatch(/if \(!promisesPerson\(reply\) && !\(await replyActs\(\)\)\?\.promises\) return;/)
  })
})
