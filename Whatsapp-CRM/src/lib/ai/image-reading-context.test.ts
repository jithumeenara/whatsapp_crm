import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Owner, 2026-12-13 (human-like AI plan, part 1): a photo is sent because
 * of what was said before it — "the scar on my face I want removed" then a
 * face photo; "my leg X-ray" then an X-ray; "my keyboard cracked, Windows
 * needs reinstalling" then the laptop. The reader saw only the caption, so
 * it could only ask "is this a photo of a face?".
 *
 *  - The earlier chat goes to the reader, marked as data.
 *  - The reader says whether it is a document (prescription, bill, report,
 *    form, ID) or a photo of a person, body or thing.
 *  - Only a document gets "is this right?"; a photo gets a direct reply tied
 *    to the chat. An unreadable one still asks for a clearer photo.
 *  - Never a diagnosis.
 */
const h = vi.hoisted(() => ({
  system: '',
  parts: [] as Array<{ text?: string }>,
  modelJson: '{}',
}))

vi.mock('@/lib/ai/genai', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/genai')>()),
  GoogleGenerativeAI: class {
    getGenerativeModel(cfg: { systemInstruction: string }) {
      h.system = cfg.systemInstruction
      return {
        generateContent: async (parts: Array<{ text?: string }>) => {
          h.parts = parts
          return { response: { text: () => h.modelJson, usageMetadata: {} } }
        },
      }
    }
  },
}))

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))

const { readImage, assistantMessageForImage } = await import('./image-reading')
const { imageAutoReply } = await import('./channel-image')

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
const reading = (extra: Record<string, unknown>) =>
  JSON.stringify({ kind: 'photo', text: '', summary: 'A face with a scar on the left cheek.', intent: 'plastic surgery', confirm_question: 'Is this your face?', unreadable: false, ...extra })

beforeEach(() => {
  h.system = ''
  h.parts = []
})

describe('the photo is read with the chat before it', () => {
  it('the earlier chat reaches the reader, as data', async () => {
    h.modelJson = reading({ document: false })
    await readImage({
      apiKey: 'k', model: 'gemini-3.6-flash', image: JPEG, mimeType: 'image/jpeg',
      chat: 'Customer: I have a scar on my face, I want plastic surgery\nBusiness: Please send a photo',
    })
    const sent = h.parts.map((p) => p.text ?? '').join('\n')
    expect(sent).toMatch(/EARLIER CHAT/)
    expect(sent).toContain('scar on my face')
    expect(h.system).toMatch(/earlier chat/i)
  })

  it('it never diagnoses', async () => {
    h.modelJson = reading({ document: false })
    await readImage({ apiKey: 'k', model: 'm', image: JPEG, mimeType: 'image/jpeg' })
    expect(h.system).toMatch(/never say what is wrong medically/i)
  })

  it('it says whether the image is a document', async () => {
    h.modelJson = reading({ document: false })
    const photo = await readImage({ apiKey: 'k', model: 'm', image: JPEG, mimeType: 'image/jpeg' })
    expect(photo.document).toBe(false)
    h.modelJson = reading({ kind: 'prescription', document: true })
    const doc = await readImage({ apiKey: 'k', model: 'm', image: JPEG, mimeType: 'image/jpeg' })
    expect(doc.document).toBe(true)
  })
})

describe('only a document gets "is this right?"', () => {
  const base = { stored: 'A face.', languageSample: '', source: 'image' as const, filename: null, messageId: 'm1', confirm: true }
  const r = (document: boolean, unreadable = false) => ({
    kind: 'photo', text: '', summary: 'x', intent: 'x', confirmQuestion: 'Is this right?', unreadable, model: 'm', document,
  })

  it('a photo of a face, an injury or a damaged thing: answered directly', () => {
    expect(imageAutoReply({ ...base, reading: r(false) }).image.ask).toBeUndefined()
  })

  it('a document: asked', () => {
    expect(imageAutoReply({ ...base, reading: r(true) }).image.ask).toBeDefined()
  })

  it('unreadable: always asked for a clearer one', () => {
    expect(imageAutoReply({ ...base, reading: r(false, true) }).image.ask?.unreadable).toBe(true)
  })

  it('the assistant is told it is a photo tied to the chat, and not to diagnose', () => {
    const msg = assistantMessageForImage({ reading: 'A face with a scar.', confirmed: false, document: false })
    expect(msg).toMatch(/photo, not a document/i)
    expect(msg).toMatch(/earlier in the chat/i)
    expect(msg).toMatch(/do not diagnose/i)
  })
})
