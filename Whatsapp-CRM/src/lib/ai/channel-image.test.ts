import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): a photo a customer sends on
 * Instagram, Messenger or Telegram was never read — only WhatsApp read
 * images, so the assistant had nothing to answer. One shared path now
 * reads any channel's photo under the account's own switch and rate limit,
 * builds the same "is this right?" turn WhatsApp gives, and catches the
 * customer's Yes / No however it arrives (a tapped button or typed).
 */
const h = vi.hoisted(() => ({
  settings: { read_images: true, read_files: false, confirm: true },
  allowed: true,
  updates: [] as Array<Record<string, unknown>>,
  answers: [] as Array<Record<string, unknown>>,
  readFails: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg' }) },
    message: {
      update: async (q: Record<string, unknown>) => {
        h.updates.push(q)
        return { id: 'm1' }
      },
      findMany: async () => [{ content_text: 'ithu entha' }],
    },
  },
}))
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({ gemini: { api_key: 'k', model: 'gemini-3.6-flash' } }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/ai/registration', () => ({ listRegistrationForms: async () => [] }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/ai/image-settings', () => ({ imageSettingsFor: async () => h.settings }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: h.allowed }) }))
vi.mock('@/lib/ai/image-reading', async (orig) => ({
  ...(await orig<typeof import('./image-reading')>()),
  readImage: async () => {
    if (h.readFails) throw new Error('model down')
    return {
      kind: 'prescription',
      summary: 'A prescription for Dr. Anil.',
      intent: 'book a visit',
      text: 'Dr. Anil',
      unreadable: false,
      confirmQuestion: 'Is this a prescription for Dr. Anil?',
      model: 'gemini-3.6-flash',
      usage: {},
    }
  },
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: async () => ({ whatsapp_message_id: 'x' }),
  engineSendInteractiveButtons: async () => ({ whatsapp_message_id: 'y' }),
}))
vi.mock('./image-confirm', async (orig) => ({
  ...(await orig<typeof import('./image-confirm')>()),
  answerImageConfirmation: async (a: Record<string, unknown>) => {
    h.answers.push(a)
    return true
  },
}))

const { readImageOnChannel, imageAutoReply, answerImageOnChannel } = await import('./channel-image')
const photo = async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimeType: 'image/jpeg' })
const base = { accountId: 'acc', conversationId: 'conv-1', messageId: 'm1', caption: null, source: 'image' as const, filename: null }

beforeEach(() => {
  h.settings = { read_images: true, read_files: false, confirm: true }
  h.allowed = true
  h.updates.length = 0
  h.answers.length = 0
  h.readFails = false
})

describe('readImageOnChannel', () => {
  it('reads the photo, stores what was read, and says to confirm', async () => {
    const read = await readImageOnChannel({ ...base, getMedia: photo })
    expect(read?.stored).toContain('A prescription for Dr. Anil.')
    expect(read?.confirm).toBe(true)
    expect(read?.messageId).toBe('m1')
    expect(h.updates[0]).toMatchObject({ where: { id: 'm1' } })
  })

  it('images switched off: nothing fetched, null', async () => {
    h.settings = { read_images: false, read_files: false, confirm: true }
    let fetched = false
    const read = await readImageOnChannel({ ...base, getMedia: async () => { fetched = true; return photo() } })
    expect(read).toBeNull()
    expect(fetched).toBe(false)
  })

  it('over the per-conversation limit: null', async () => {
    h.allowed = false
    expect(await readImageOnChannel({ ...base, getMedia: photo })).toBeNull()
  })

  it('a failed download or model call returns null, never throws', async () => {
    await expect(readImageOnChannel({ ...base, getMedia: async () => { throw new Error('404') } })).resolves.toBeNull()
    h.readFails = true
    await expect(readImageOnChannel({ ...base, getMedia: photo })).resolves.toBeNull()
  })
})

describe('imageAutoReply', () => {
  it('asks "is this right?" when the account confirms', async () => {
    const read = await readImageOnChannel({ ...base, getMedia: photo })
    const out = imageAutoReply(read!)
    expect(out.message).toContain('A prescription for Dr. Anil.')
    expect(out.image.ask).toEqual({ imageMessageId: 'm1', question: 'Is this a prescription for Dr. Anil?', unreadable: false })
  })

  it('answers straight away when confirming is off', async () => {
    h.settings = { read_images: true, read_files: false, confirm: false }
    const read = await readImageOnChannel({ ...base, getMedia: photo })
    expect(imageAutoReply(read!).image.ask).toBeUndefined()
  })
})

describe('answerImageOnChannel', () => {
  const who = { accountId: 'acc', userId: 'u', conversationId: 'conv-1', contactId: 'c' }

  it('a tapped Yes button answers its own question', async () => {
    const at = Date.now() - 5_000
    expect(await answerImageOnChannel({ ...who, replyId: `img_yes_${at}`, text: null })).toBe(true)
    expect(h.answers[0]).toMatchObject({ answer: 'yes', askedAt: at })
  })

  it('a typed "no" counts too', async () => {
    expect(await answerImageOnChannel({ ...who, replyId: null, text: 'no' })).toBe(true)
    expect(h.answers[0]).toMatchObject({ answer: 'no' })
  })

  it('anything else is left for the usual handling', async () => {
    expect(await answerImageOnChannel({ ...who, replyId: 'menu_1', text: null })).toBe(false)
    expect(await answerImageOnChannel({ ...who, replyId: null, text: 'what are the fees?' })).toBe(false)
    expect(h.answers).toHaveLength(0)
  })
})
