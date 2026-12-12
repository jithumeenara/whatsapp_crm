import { describe, expect, it, vi } from 'vitest'

// On a server where sharp's prebuilt binary did not install, uploads must keep working:
// the picture is cleaned by the pure-JS strip instead of being refused.
vi.mock('sharp', () => {
  throw new Error('Could not load the "sharp" module using the linux-x64 runtime')
})

import { cleanImage } from './clean-image'

const MARK = 'zz-secret-marker-5521'

function tinyPng(): Buffer {
  // 1x1 PNG with a tEXt chunk and a tail after IEND (checksums are not read by the strip).
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from(`Comment\0${MARK}`)),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
    Buffer.from(MARK),
  ])
}

describe('cleanImage without sharp', () => {
  it('still removes metadata and trailing bytes, and does not refuse the upload', async () => {
    const src = tinyPng()
    const out = await cleanImage(src, 'image/png')
    expect(out.includes(Buffer.from(MARK))).toBe(false)
    expect(out.toString('latin1', 12, 16)).toBe('IHDR')
    expect(out.length).toBeLessThan(src.length)
  })
})
