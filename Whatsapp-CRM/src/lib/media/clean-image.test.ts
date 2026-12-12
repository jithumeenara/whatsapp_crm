import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { cleanImage, cleanUploadedImage, ImageRejected, readImageSize, stripImageMetadata } from './clean-image'

/**
 * An uploaded picture is stored and later sent to customers or shown to staff.
 * Its metadata (GPS position, camera, owner name, edit history) and anything
 * hidden after the picture's end (a script or archive appended to a valid
 * JPEG/PNG) must not travel with it.
 */

const MARK = 'zz-secret-marker-7431'
const TAIL = 'zz-payload-tail-9918'

async function jpegWithExif(orientation = 6): Promise<Buffer> {
  return sharp({ create: { width: 40, height: 20, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .jpeg()
    .withExif({ IFD0: { Copyright: MARK, Artist: MARK } })
    .withMetadata({ orientation })
    .toBuffer()
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  // The checksum is not read by these tests; a zero one keeps the helper small.
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
}

async function pngWithTextAndTail(): Promise<Buffer> {
  const base = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#33aa33' } }).png().toBuffer()
  // Put a tEXt chunk right after IHDR (8 signature + 25 IHDR bytes) and a tail after IEND.
  return Buffer.concat([base.subarray(0, 33), pngChunk('tEXt', Buffer.from(`Comment\0${MARK}`)), base.subarray(33), Buffer.from(TAIL)])
}

const has = (b: Buffer, s: string) => b.includes(Buffer.from(s))

describe('stripImageMetadata (no libvips needed)', () => {
  it('drops the EXIF block and comment from a JPEG but keeps the picture and its orientation', async () => {
    const withComment = await jpegWithExif(6)
    expect(has(withComment, MARK)).toBe(true)
    const out = stripImageMetadata(withComment, 'image/jpeg')
    expect(has(out, MARK)).toBe(false)
    const meta = await sharp(out).metadata()
    expect([meta.width, meta.height]).toEqual([40, 20])
    expect(meta.orientation).toBe(6) // a rotated photo must not turn sideways
    expect(out.length).toBeLessThanOrEqual(withComment.length)
  })

  it('cuts anything after the end of a JPEG', async () => {
    const src = Buffer.concat([await jpegWithExif(1), Buffer.from(TAIL)])
    const out = stripImageMetadata(src, 'image/jpeg')
    expect(has(out, TAIL)).toBe(false)
    expect((await sharp(out).metadata()).width).toBe(40)
  })

  it('drops text chunks and trailing data from a PNG', async () => {
    const src = await pngWithTextAndTail()
    expect(has(src, MARK) && has(src, TAIL)).toBe(true)
    const out = stripImageMetadata(src, 'image/png')
    expect(has(out, MARK)).toBe(false)
    expect(has(out, TAIL)).toBe(false)
    expect((await sharp(out).metadata()).width).toBe(16)
  })

  it('drops EXIF and XMP from a WebP', async () => {
    const src = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3333aa' } })
      .webp()
      .withExif({ IFD0: { Copyright: MARK } })
      .toBuffer()
    expect(has(src, MARK)).toBe(true)
    const out = stripImageMetadata(src, 'image/webp')
    expect(has(out, MARK)).toBe(false)
    expect((await sharp(out).metadata()).width).toBe(16)
  })

  it('refuses a file that is not a readable picture of its type', () => {
    expect(() => stripImageMetadata(Buffer.from('not an image at all'), 'image/jpeg')).toThrow(ImageRejected)
  })
})

describe('readImageSize', () => {
  it('reads the size of PNG, JPEG, WebP and GIF from their headers', async () => {
    const mk = (fmt: 'png' | 'jpeg' | 'webp' | 'gif') =>
      sharp({ create: { width: 37, height: 21, channels: 3, background: '#808080' } })[fmt]().toBuffer()
    expect(readImageSize(await mk('png'), 'image/png')).toEqual({ width: 37, height: 21 })
    expect(readImageSize(await mk('jpeg'), 'image/jpeg')).toEqual({ width: 37, height: 21 })
    expect(readImageSize(await mk('webp'), 'image/webp')).toEqual({ width: 37, height: 21 })
    expect(readImageSize(await mk('gif'), 'image/gif')).toEqual({ width: 37, height: 21 })
  })

  it('returns null for bytes that are not that kind of picture', () => {
    expect(readImageSize(Buffer.from('hello'), 'image/png')).toBeNull()
  })
})

describe('cleanImage', () => {
  it('re-encodes a JPEG: no EXIF, no tail, rotated upright', async () => {
    const src = Buffer.concat([await jpegWithExif(6), Buffer.from(TAIL)])
    const out = await cleanImage(src, 'image/jpeg')
    expect(has(out, MARK)).toBe(false)
    expect(has(out, TAIL)).toBe(false)
    const meta = await sharp(out).metadata()
    // 40x20 with orientation 6 is shown as 20x40, and the tag is gone.
    expect([meta.width, meta.height]).toEqual([20, 40])
    expect(meta.orientation ?? 1).toBe(1)
    expect(meta.exif).toBeUndefined()
  })

  it('re-encodes a PNG and a WebP without their metadata', async () => {
    const png = await cleanImage(await pngWithTextAndTail(), 'image/png')
    expect(has(png, MARK) || has(png, TAIL)).toBe(false)
    expect((await sharp(png).metadata()).format).toBe('png')
    const webpSrc = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#aa3333' } }).webp().withExif({ IFD0: { Copyright: MARK } }).toBuffer()
    const webp = await cleanImage(webpSrc, 'image/webp')
    expect(has(webp, MARK)).toBe(false)
    expect((await sharp(webp).metadata()).format).toBe('webp')
  })

  it('never makes a picture bigger (the WhatsApp 5 MB limit stays safe)', async () => {
    // A noisy, already compressed JPEG: re-encoding at a higher quality would grow it.
    const raw = Buffer.alloc(300 * 300 * 3)
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24
    const src = await sharp(raw, { raw: { width: 300, height: 300, channels: 3 } }).jpeg({ quality: 40 }).toBuffer()
    const out = await cleanImage(src, 'image/jpeg')
    expect(out.length).toBeLessThanOrEqual(src.length)
  })

  it('leaves a GIF as it is (checked for size only)', async () => {
    const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).gif().toBuffer()
    expect((await cleanImage(gif, 'image/gif')).equals(gif)).toBe(true)
  })

  it('refuses a picture whose header claims an enormous size (a decompression bomb)', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer()
    const bomb = Buffer.from(png)
    bomb.writeUInt32BE(60000, 16)
    bomb.writeUInt32BE(60000, 20)
    await expect(cleanImage(bomb, 'image/png')).rejects.toThrow(ImageRejected)
    await expect(cleanImage(bomb, 'image/png')).rejects.toThrow(/too large/i)
  })

  it('refuses bytes that are not a picture, with a plain message', async () => {
    await expect(cleanImage(Buffer.from('MZ not a picture'), 'image/jpeg')).rejects.toThrow(/could not be read/i)
  })
})

describe('cleanUploadedImage (what the upload routes call)', () => {
  it('cleans a real picture', async () => {
    const out = await cleanUploadedImage(await jpegWithExif(1), 'image/jpeg')
    expect(has(out, MARK)).toBe(false)
  })

  it('keeps accepting a file that only has the picture signature, as the routes did before', async () => {
    const sigOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect((await cleanUploadedImage(sigOnly, 'image/png')).equals(sigOnly)).toBe(true)
  })

  it('still refuses a decompression bomb', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer()
    png.writeUInt32BE(60000, 16)
    png.writeUInt32BE(60000, 20)
    await expect(cleanUploadedImage(png, 'image/png')).rejects.toMatchObject({ kind: 'too_large' })
  })
})
