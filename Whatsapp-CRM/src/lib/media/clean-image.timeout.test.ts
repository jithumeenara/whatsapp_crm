import { describe, expect, it, vi } from 'vitest'

/**
 * One decode that never ends must not hold up the one-at-a-time queue:
 * sharp is given a 15 second limit, and when it trips the picture is cleaned
 * by the pure-JS strip instead.
 */
const h = vi.hoisted(() => ({ timeoutArgs: [] as unknown[] }))

vi.mock('sharp', () => {
  const chain: Record<string, unknown> = {}
  const self = () => chain
  chain.rotate = self
  chain.keepIccProfile = self
  chain.png = self
  chain.timeout = (a: unknown) => {
    h.timeoutArgs.push(a)
    return chain
  }
  chain.toBuffer = async () => {
    // Behave as libvips does when the time is up.
    if (h.timeoutArgs.length === 0) return Buffer.from('never-ends-without-timeout')
    throw new Error('vips: timeout: processing took too long')
  }
  const sharp = Object.assign(() => chain, { cache: () => undefined, concurrency: () => undefined })
  return { default: sharp }
})

import { cleanImage } from './clean-image'

function tinyPng(): Buffer {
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
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('cleanImage re-encode time limit', () => {
  it('asks sharp for a 15 second limit and falls back to the stripped file when it trips', async () => {
    const src = tinyPng()
    const out = await cleanImage(src, 'image/png')
    expect(h.timeoutArgs).toContainEqual({ seconds: 15 })
    expect(out.equals(src)).toBe(true) // the stripped file: nothing to strip in this one
  })
})
