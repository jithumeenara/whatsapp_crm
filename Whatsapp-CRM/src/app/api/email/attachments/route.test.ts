import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { NextResponse } from 'next/server'

/**
 * A picture attached to an email goes to a customer outside the app: its GPS
 * position and camera details must not go with it.
 */
const h = vi.hoisted(() => ({ saved: [] as Buffer[] }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ userId: `u-${Math.random()}`, accountId: 'acc-1', role: 'agent' }),
  toErrorResponse: (e: any) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('@/lib/files/account-files', async () => {
  const actual = await vi.importActual<typeof import('@/lib/files/account-files')>('@/lib/files/account-files')
  return {
    ...actual,
    saveAccountFile: (a: { name: string; mime: string; bytes: Buffer }) => {
      h.saved.push(a.bytes)
      return Promise.resolve({ id: 'f1', original_name: a.name, size: a.bytes.length, url: '/f/f1', mime_type: a.mime })
    },
  }
})

import { POST } from './route'

const MARK = 'zz-gps-marker-4417'
const send = (bytes: Buffer, name: string, type: string) => {
  const form = new FormData()
  form.append('file', new File([bytes as BlobPart], name, { type }))
  return POST(new Request('http://x/api/email/attachments', { method: 'POST', body: form }))
}

beforeEach(() => {
  h.saved = []
})

describe('POST /api/email/attachments', () => {
  it('strips EXIF from a JPEG before it is stored', async () => {
    const jpg = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#aa3333' } })
      .jpeg()
      .withExif({ IFD0: { Copyright: MARK } })
      .toBuffer()
    expect(jpg.includes(Buffer.from(MARK))).toBe(true)
    const res = await send(jpg, 'photo.jpg', 'image/jpeg')
    expect(res.status).toBe(200)
    expect(h.saved).toHaveLength(1)
    expect(h.saved[0].includes(Buffer.from(MARK))).toBe(false)
    expect((await sharp(h.saved[0]).metadata()).width).toBe(30)
  })

  it('leaves a PDF exactly as it was sent', async () => {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
    const res = await send(pdf, 'a.pdf', 'application/pdf')
    expect(res.status).toBe(200)
    expect(h.saved[0].equals(pdf)).toBe(true)
  })
})
