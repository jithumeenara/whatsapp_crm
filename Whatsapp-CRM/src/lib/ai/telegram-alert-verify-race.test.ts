import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Review finding (2026-12-12, low): the last step of linking — "Share my
 * number" — set verified_at by id alone. If the admin pressed "New link" in
 * the gap, the upsert had already cleared the Telegram ids, and the row was
 * still marked linked with no chat to send to; "New link" then only said
 * "already linked". The verify must only land on the same unverified row for
 * the same Telegram user, and must not say "Linked" when it did not land.
 */
const executed: string[] = []
let updated = 1

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async () => [{ id: 'n1', phone: '918590551176' }],
    $executeRaw: async (q: { strings?: string[]; sql?: string }) => {
      executed.push(q.sql ?? (q.strings ?? []).join('?'))
      return updated
    },
  },
}))

const { handleAlertEnrolment } = await import('./telegram-alert-numbers')
const args = {
  accountId: '00000000-0000-0000-0000-000000000001',
  fromId: '777',
  chatId: '777',
  startPayload: null,
  contact: { phone: '+918590551176', ownNumber: true },
}

beforeEach(() => {
  executed.length = 0
  updated = 1
})

describe('finishing a Telegram alert link', () => {
  it('the verify lands only on the same unverified row for the same Telegram user', async () => {
    await handleAlertEnrolment(args)
    const verify = executed.find((s) => /SET verified_at = now\(\)/i.test(s)) ?? ''
    expect(verify).toMatch(/verified_at IS NULL/i)
    expect(verify).toMatch(/telegram_user_id\s*=/i)
  })

  it('a verify that changed nothing does not say Linked', async () => {
    updated = 0
    const out = await handleAlertEnrolment(args)
    expect(out?.text).not.toMatch(/Linked/)
    expect(out?.text).toMatch(/new link/i)
  })
})
