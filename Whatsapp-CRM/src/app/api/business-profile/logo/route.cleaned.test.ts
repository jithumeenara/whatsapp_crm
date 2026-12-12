import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { NextResponse } from 'next/server'

/**
 * The picture is checked for the PDF writer BEFORE it is cleaned, and the
 * cleaned picture is what is stored: it must pass the same check again, or a
 * cleaner that returned something the PDF writer cannot read would be saved
 * and break every report later.
 */
const h = vi.hoisted(() => ({ saved: [] as Buffer[], cleaned: null as Buffer | null }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ userId: `u-${Math.random()}`, accountId: 'acc-1', role: 'admin' }),
  toErrorResponse: (e: any) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: () => Promise.resolve() }))
vi.mock('@/lib/files/account-files', async () => {
  const actual = await vi.importActual<typeof import('@/lib/files/account-files')>('@/lib/files/account-files')
  return {
    ...actual,
    saveAccountFile: (a: { bytes: Buffer }) => {
      h.saved.push(a.bytes)
      return Promise.resolve({ id: 'file-new' })
    },
  }
})
vi.mock('@/lib/media/clean-image', async () => {
  const actual = await vi.importActual<typeof import('@/lib/media/clean-image')>('@/lib/media/clean-image')
  return { ...actual, cleanUploadedImage: async (b: Buffer) => h.cleaned ?? b }
})
vi.mock('@/lib/db', () => ({ prisma: { accountReportProfile: { upsert: () => Promise.resolve({}) } } }))

import { POST } from './route'

const upload = async (bytes: Buffer) => {
  const form = new FormData()
  form.append('file', new File([bytes as BlobPart], 'logo.png', { type: 'image/png' }))
  return POST(new Request('http://x/api/business-profile/logo', { method: 'POST', body: form }))
}

beforeEach(() => {
  h.saved = []
  h.cleaned = null
})

describe('logo upload checks the cleaned picture too', () => {
  it('does not store a cleaned picture the PDF writer cannot read', async () => {
    const real = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#336699' } }).png().toBuffer()
    // A cleaner result that keeps a valid PNG header but is cut short.
    h.cleaned = real.subarray(0, 40)
    const res = await upload(real)
    expect(res.status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('stores a good cleaned picture', async () => {
    const real = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#336699' } }).png().toBuffer()
    expect((await upload(real)).status).toBe(200)
    expect(h.saved).toHaveLength(1)
  })
})
