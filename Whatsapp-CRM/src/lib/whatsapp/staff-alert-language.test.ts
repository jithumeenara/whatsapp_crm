import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  templates: [] as Array<Record<string, unknown>>,
  wheres: [] as Array<Record<string, unknown>>,
  sent: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    messageTemplate: {
      findFirst: (a: { where: { account_id: string; name: string; status: string; OR?: unknown } }) => {
        h.wheres.push(a.where as Record<string, unknown>)
        // Honour the language part of the query the way Postgres would.
        const or = a.where.OR as Array<{ language?: string | { equals?: string; startsWith?: string } }> | undefined
        const match = h.templates.filter((t) => t.name === a.where.name && t.status === a.where.status)
        if (!or) return Promise.resolve(match[0] ?? null)
        const hit = match.find((t) => or.some((c) => {
          const l = c.language
          if (typeof l === 'string') return t.language === l
          if (l?.equals !== undefined) return t.language === l.equals
          if (l?.startsWith !== undefined) return String(t.language).startsWith(l.startsWith)
          return false
        }))
        return Promise.resolve(hit ?? null)
      },
    },
  },
}))
vi.mock('@/lib/whatsapp/resolve-config', () => ({ resolveWhatsAppConfig: () => Promise.resolve({ phone_number_id: 'p', access_token: 'tok' }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (x: string) => x }))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: () => Promise.resolve(),
  sendTemplateMessage: (a: Record<string, unknown>) => { h.sent.push(a); return Promise.resolve() },
}))
vi.mock('@/lib/whatsapp/template-row-guard', () => ({ isMessageTemplate: () => true }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))

import { sendStaffAlert } from './staff-alert'

const row = (language: string) => ({ name: 'reg_confirm', language, status: 'APPROVED', body_text: 'Hi {{1}}' })
const base = { accountId: 'acc', numbers: ['919847012345'], template: 'reg_confirm', text: '', templateParams: ['x'], label: 't' }

beforeEach(() => {
  h.templates = []
  h.wheres = []
  h.sent = []
})

describe('which language of a template is sent', () => {
  it('prefers the one in the language asked for, even when another sorts first', async () => {
    h.templates = [row('en_US'), row('hi_IN')]
    await sendStaffAlert({ ...base, language: 'hi' })
    expect(h.sent[0].language).toBe('hi_IN')
  })

  it('takes an exact language code too', async () => {
    h.templates = [row('en_US'), row('hi')]
    await sendStaffAlert({ ...base, language: 'hi' })
    expect(h.sent[0].language).toBe('hi')
  })

  it('falls back to any approved language of that name when none matches', async () => {
    h.templates = [row('en_US')]
    const r = await sendStaffAlert({ ...base, language: 'ta' })
    expect(r.sent).toBe(1)
    expect(h.sent[0].language).toBe('en_US')
  })

  it('callers that give no language behave as before: one lookup by name', async () => {
    h.templates = [row('en_US')]
    await sendStaffAlert(base)
    expect(h.wheres).toHaveLength(1)
    expect(h.wheres[0]).toEqual({ account_id: 'acc', name: 'reg_confirm', status: 'APPROVED' })
  })
})

describe('a document header filled at send time (the confirmation PDF)', () => {
  const docRow = { ...row('en_US'), header_type: 'document' }
  const cred = { phoneNumberId: 'p', accessToken: 'tok' }

  it('asks the caller for the file only when the template has a document header, and sends its media id and name', async () => {
    h.templates = [docRow]
    const documentHeader = vi.fn().mockResolvedValue({ mediaId: 'm-1', filename: 'Confirmation-R.pdf' })
    await sendStaffAlert({ ...base, documentHeader })
    expect(documentHeader).toHaveBeenCalledWith(cred)
    expect((h.sent[0].messageParams as Record<string, unknown>)).toMatchObject({ headerMediaId: 'm-1', headerFilename: 'Confirmation-R.pdf' })
  })

  it('never builds the file for a template with a text header', async () => {
    h.templates = [{ ...row('en_US'), header_type: 'text' }]
    const documentHeader = vi.fn()
    await sendStaffAlert({ ...base, documentHeader })
    expect(documentHeader).not.toHaveBeenCalled()
    expect((h.sent[0].messageParams as Record<string, unknown>).headerMediaId).toBeUndefined()
  })

  it('does not send when the file could not be made: the template needs its header', async () => {
    h.templates = [docRow]
    const r = await sendStaffAlert({ ...base, documentHeader: () => Promise.reject(new Error('Confirmation PDF not attached: timeout')) })
    expect(h.sent).toHaveLength(0)
    expect(r.failed[0].error).toMatch(/not attached/)
  })
})
