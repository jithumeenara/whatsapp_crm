import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): "When should we call you back?"
 * was sent straight through the WhatsApp API to contact.phone. On Instagram,
 * Messenger, Telegram and the website that "phone" is a placeholder
 * (ig:…, fb:…, tg:…, web:…), so the question silently failed and the
 * customer was never asked. It now goes out through the conversation's own
 * channel, with the same buttons.
 */
const h = vi.hoisted(() => ({
  channel: 'instagram',
  engineButtons: [] as Array<{ buttons: Array<{ id: string; title: string }> }>,
  engineTexts: [] as string[],
  metaCalls: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: {
      findFirst: async () => ({ id: 'conv', contact_id: 'c1', channel: h.channel, contact: { phone: 'ig:123', name: 'Anu' } }),
    },
    profile: {
      findMany: async () => [
        { working_hours: { timezone: 'Asia/Kolkata', days: { mon: [{ start: '09:00', end: '17:00' }], tue: [{ start: '09:00', end: '17:00' }], wed: [{ start: '09:00', end: '17:00' }], thu: [{ start: '09:00', end: '17:00' }], fri: [{ start: '09:00', end: '17:00' }], sat: [{ start: '09:00', end: '17:00' }], sun: [{ start: '09:00', end: '17:00' }] } } },
      ],
    },
    account: { findUnique: async () => ({ owner_user_id: 'owner' }) },
    followUp: { create: async () => ({ id: 'f1' }) },
    message: { create: async () => ({ id: 'm1' }) },
  },
}))
vi.mock('@/lib/ai/handover-alert-send', () => ({ alertHandover: async () => {} }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendInteractiveButtons: async (a: { buttons: Array<{ id: string; title: string }> }) => {
    h.engineButtons.push(a)
    return { whatsapp_message_id: 'x' }
  },
  engineSendText: async (a: { text: string }) => {
    h.engineTexts.push(a.text)
    return { whatsapp_message_id: 'y' }
  },
}))
vi.mock('@/lib/whatsapp/resolve-config', () => ({
  resolveWhatsAppConfig: async () => {
    h.metaCalls++
    return { phone_number_id: 'p', access_token: 't' }
  },
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendInteractiveButtons: async () => {
    h.metaCalls++
  },
  sendTextMessage: async () => {
    h.metaCalls++
  },
}))

const { askForCallbackTime } = await import('./ask-callback')

beforeEach(() => {
  h.engineButtons.length = 0
  h.engineTexts.length = 0
  h.metaCalls = 0
})

describe('askForCallbackTime on every channel', () => {
  for (const channel of ['instagram', 'facebook', 'telegram', 'website']) {
    it(`on ${channel} the times go out through that channel`, async () => {
      h.channel = channel
      const out = await askForCallbackTime({ accountId: 'acc', conversationId: 'conv', now: new Date('2026-12-14T04:00:00Z') })
      expect(out.asked).toBe(true)
      expect(h.metaCalls).toBe(0)
      expect(h.engineButtons.length + h.engineTexts.length).toBe(1)
      for (const b of h.engineButtons[0]?.buttons ?? []) expect(b.id).toMatch(/^cb_\d+_f1$/)
    })
  }
})
