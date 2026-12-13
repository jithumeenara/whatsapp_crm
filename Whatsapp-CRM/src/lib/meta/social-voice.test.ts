import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): the spoken reply goes to
 * Instagram / Messenger as an audio attachment, uploaded with the message
 * (multipart filedata, as the existing media send does) — no public link.
 * Meta takes aac, m4a, wav or mp4 for audio; anything else is refused
 * here so the caller sends the words instead of a failed upload.
 */
vi.mock('@/lib/db', () => ({ prisma: {} }))

const { socialSendVoice } = await import('./social-messaging')

const target = { channel: 'instagram' as const, token: 'TOKEN', url: 'https://graph.instagram.com/v99/123/messages', recipientId: 'IGSID' }

afterEach(() => vi.unstubAllGlobals())

describe('socialSendVoice', () => {
  it('uploads a WAV reply as an audio attachment', async () => {
    const calls: Array<{ url: string; body: FormData }> = []
    vi.stubGlobal('fetch', async (url: string, init: { body: FormData }) => {
      calls.push({ url, body: init.body })
      return new Response(JSON.stringify({ message_id: 'mid.1' }), { status: 200 })
    })
    const out = await socialSendVoice(target as never, Buffer.from('RIFF....WAVE'), 'audio/wav')
    expect(out.messageId).toBe('mid.1')
    expect(calls).toHaveLength(1)
    const form = calls[0].body
    expect(JSON.parse(String(form.get('recipient')))).toEqual({ id: 'IGSID' })
    expect(JSON.parse(String(form.get('message'))).attachment.type).toBe('audio')
    const file = form.get('filedata') as File
    expect(file.type).toBe('audio/wav')
    expect(file.name).toBe('reply.wav')
  })

  it('refuses OGG before calling Meta', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(socialSendVoice(target as never, Buffer.from('OggS'), 'audio/ogg')).rejects.toThrow(/wav|m4a|aac/i)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
