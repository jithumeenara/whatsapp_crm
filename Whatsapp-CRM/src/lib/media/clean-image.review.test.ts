import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { cleanImage, stripImageMetadata } from './clean-image'

/** Final security review: three ways the cleaner could damage or skip a picture. */

async function rgb(b: Buffer): Promise<number[]> {
  const px = await sharp(b).removeAlpha().toColourspace('srgb').raw().toBuffer()
  return [px[0], px[1], px[2]]
}

describe('CMYK JPEG keeps its Adobe marker', () => {
  async function cmykJpeg(): Promise<Buffer> {
    return sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 30, b: 30 } } })
      .toColourspace('cmyk')
      .jpeg()
      .toBuffer()
  }

  it('the pure-JS strip keeps APP14 "Adobe", so the colours do not invert', async () => {
    const src = await cmykJpeg()
    expect(src.includes(Buffer.from('Adobe'))).toBe(true)
    const out = stripImageMetadata(src, 'image/jpeg')
    expect(out.includes(Buffer.from('Adobe'))).toBe(true)
    const [r, g, b] = await rgb(out)
    const [r0, g0, b0] = await rgb(src)
    expect([r, g, b]).toEqual([r0, g0, b0])
    expect(r).toBeGreaterThan(150) // still the red it was, not its inverse
  })

  it('cleanImage gives back the same colours', async () => {
    const src = await cmykJpeg()
    const out = await cleanImage(src, 'image/jpeg')
    const [r, g, b] = await rgb(out)
    const [r0, g0, b0] = await rgb(src)
    expect(Math.abs(r - r0)).toBeLessThan(12)
    expect(Math.abs(g - g0)).toBeLessThan(12)
    expect(Math.abs(b - b0)).toBeLessThan(12)
  })

  it('other APP14 / APPn segments are still dropped', () => {
    const seg = (m: number, text: string) => {
      const payload = Buffer.from(text, 'latin1')
      const head = Buffer.from([0xff, m, 0, 0])
      head.writeUInt16BE(payload.length + 2, 2)
      return Buffer.concat([head, payload])
    }
    // Not a decodable picture: only the segment walk matters, so build SOI + segments + scan + EOI.
    const sos = Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22])
    const src = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xee, 'NotAdobe-zz-marker'), seg(0xed, 'Photoshop zz'), sos, Buffer.from([0xff, 0xd9])])
    const out = stripImageMetadata(src, 'image/jpeg')
    expect(out.includes(Buffer.from('zz-marker'))).toBe(false)
    expect(out.includes(Buffer.from('Photoshop'))).toBe(false)
  })
})

describe('a PNG is animated only when it has a real acTL chunk', () => {
  function chunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }

  it('the word acTL inside a tEXt chunk does not skip the re-encode', async () => {
    // Stored uncompressed, so a real re-encode is visibly smaller than the stripped original.
    const noise = Buffer.alloc(64 * 64 * 3, 7)
    const base = await sharp(noise, { raw: { width: 64, height: 64, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
    const src = Buffer.concat([base.subarray(0, 33), chunk('tEXt', Buffer.from('Comment\0acTL')), base.subarray(33)])
    const stripped = stripImageMetadata(src, 'image/png')
    const out = await cleanImage(src, 'image/png')
    expect(out.length).toBeLessThan(stripped.length)
  })
})
