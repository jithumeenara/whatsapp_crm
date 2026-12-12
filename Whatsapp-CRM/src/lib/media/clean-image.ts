/**
 * Cleans a picture a person uploads before it is stored.
 *
 * Why: a photo carries more than its pixels. Phone cameras write the GPS
 * position, the device and the owner's name into it, and a file can be a
 * valid picture with something else (a script, an archive) appended after
 * its end. The type check on the first bytes (contentMatchesType) does not
 * see either. Pictures are then sent on to customers and shown to staff, so
 * they are re-encoded here: pixels in, pixels out, nothing else.
 *
 * Two layers:
 *  1. sharp (libvips) re-encodes JPEG, PNG and WebP, applies the camera's
 *     rotation first, and keeps only the colour profile. It ships with Next
 *     (listed in the lockfile with a prebuilt linux-x64 binary), is loaded
 *     only when a picture arrives, one at a time, with a pixel cap, so it
 *     cannot add to build memory or run away on a small server.
 *  2. Without sharp (binary missing), or for a picture too big for it, or an
 *     animated one, the file is rewritten without its metadata segments
 *     and without trailing bytes (pure JS below). Orientation is kept.
 *
 * GIFs pass through unchanged (only their size is checked).
 */

export class ImageRejected extends Error {
  /** 'unreadable': the bytes are not that kind of picture. 'too_large': absurd pixel size. */
  readonly kind: 'unreadable' | 'too_large'
  constructor(message: string, kind: 'unreadable' | 'too_large' = 'unreadable') {
    super(message)
    this.name = 'ImageRejected'
    this.kind = kind
  }
}

/** Above this many pixels a picture is refused: it expands to gigabytes when opened. */
export const MAX_IMAGE_PIXELS = 100_000_000
/** Above this, sharp is not asked (about 150 MB of working memory at 24 MP); metadata is stripped in JS. */
export const SHARP_MAX_PIXELS = 25_000_000

const UNREADABLE = 'This picture could not be read. Choose the original file.'

const u16be = (b: Buffer, i: number) => b.readUInt16BE(i)

// --- Size from the header -----------------------------------------------------

export function readImageSize(b: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === 'image/png') {
      if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    }
    if (mime === 'image/gif') {
      if (b.length < 10) return null
      return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
    }
    if (mime === 'image/jpeg') {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null
        const m = b[i + 1]
        if (m === 0xff) { i++; continue }
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { height: u16be(b, i + 5), width: u16be(b, i + 7) }
        }
        i += 2 + u16be(b, i + 2)
      }
      return null
    }
    if (mime === 'image/webp') {
      if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null
      const kind = b.toString('latin1', 12, 16)
      if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L') {
        const x = b.subarray(21, 25)
        return { width: 1 + (((x[1] & 0x3f) << 8) | x[0]), height: 1 + (((x[3] & 0x0f) << 10) | (x[2] << 2) | ((x[1] & 0xc0) >> 6)) }
      }
    }
  } catch {
    return null
  }
  return null
}

// --- Pure-JS metadata strip ---------------------------------------------------

/** The camera's rotation (EXIF tag 0x0112), 1 when there is none. */
function exifOrientation(seg: Buffer): number {
  // seg: the APP1 payload starting at "Exif\0\0".
  try {
    if (seg.toString('latin1', 0, 6) !== 'Exif\0\0') return 1
    const t = seg.subarray(6)
    const le = t.toString('latin1', 0, 2) === 'II'
    const r16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o))
    const r32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o))
    const ifd = r32(4)
    const n = r16(ifd)
    for (let k = 0; k < n && k < 64; k++) {
      const e = ifd + 2 + k * 12
      if (r16(e) === 0x0112) {
        const v = r16(e + 8)
        return v >= 1 && v <= 8 ? v : 1
      }
    }
  } catch {
    /* unreadable EXIF: no rotation */
  }
  return 1
}

/** An APP1 segment holding nothing but the rotation. */
function orientationOnlyExif(orientation: number): Buffer {
  const tiff = Buffer.alloc(26)
  tiff.write('MM', 0, 'latin1')
  tiff.writeUInt16BE(0x002a, 2)
  tiff.writeUInt32BE(8, 4)
  tiff.writeUInt16BE(1, 8) // one entry
  tiff.writeUInt16BE(0x0112, 10)
  tiff.writeUInt16BE(3, 12) // SHORT
  tiff.writeUInt32BE(1, 14)
  tiff.writeUInt16BE(orientation, 18)
  const head = Buffer.alloc(10)
  head[0] = 0xff
  head[1] = 0xe1
  head.writeUInt16BE(2 + 6 + tiff.length, 2)
  head.write('Exif\0\0', 4, 'latin1')
  return Buffer.concat([head, tiff])
}

function stripJpeg(b: Buffer): Buffer {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw new ImageRejected(UNREADABLE)
  const out: Buffer[] = [b.subarray(0, 2)]
  let orientation = 1
  let i = 2
  let sawImage = false
  while (i < b.length) {
    if (b[i] !== 0xff) throw new ImageRejected(UNREADABLE)
    const m = b[i + 1]
    if (m === 0xff) { i++; continue }
    if (m === 0xd9) { out.push(Buffer.from([0xff, 0xd9])); i = b.length; sawImage = true; break }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(b.subarray(i, i + 2)); i += 2; continue }
    if (i + 4 > b.length) throw new ImageRejected(UNREADABLE)
    const len = u16be(b, i + 2)
    const end = i + 2 + len
    if (len < 2 || end > b.length) throw new ImageRejected(UNREADABLE)
    const seg = b.subarray(i, end)
    const payload = b.subarray(i + 4, end)
    if (m === 0xe1 && orientation === 1 && payload.toString('latin1', 0, 6) === 'Exif\0\0') orientation = exifOrientation(payload)
    const keep =
      m === 0xe0
        ? payload.toString('latin1', 0, 5) === 'JFIF\0'
        : m === 0xe2
          ? payload.toString('latin1', 0, 12) === 'ICC_PROFILE\0'
          : m === 0xee
            ? // APP14 "Adobe" says how CMYK/YCCK is stored; without it the colours come out inverted.
              payload.toString('latin1', 0, 5) === 'Adobe'
            : !(m === 0xfe || (m >= 0xe1 && m <= 0xef))
    if (keep) out.push(seg)
    if (m === 0xda) {
      // The scan: entropy-coded bytes follow, up to the next real marker.
      let j = end
      while (j < b.length && !(b[j] === 0xff && b[j + 1] !== 0x00 && !(b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7))) j++
      out.push(b.subarray(end, j))
      sawImage = true
      i = j
      continue
    }
    i = end
  }
  if (!sawImage) throw new ImageRejected(UNREADABLE)
  const clean = Buffer.concat(out)
  if (orientation === 1) return clean
  // The rotation goes back in as the only EXIF tag, right after the start marker.
  return Buffer.concat([clean.subarray(0, 2), orientationOnlyExif(orientation), clean.subarray(2)])
}

const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'])

function stripPng(b: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (b.length < 33 || !b.subarray(0, 8).equals(sig)) throw new ImageRejected(UNREADABLE)
  const out: Buffer[] = [sig]
  let i = 8
  while (i + 12 <= b.length) {
    const len = b.readUInt32BE(i)
    const end = i + 12 + len
    if (end > b.length) throw new ImageRejected(UNREADABLE)
    const type = b.toString('latin1', i + 4, i + 8)
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end))
    i = end
    if (type === 'IEND') return Buffer.concat(out)
  }
  throw new ImageRejected(UNREADABLE)
}

function stripWebp(b: Buffer): Buffer {
  if (b.length < 20 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') throw new ImageRejected(UNREADABLE)
  const total = Math.min(b.length, 8 + b.readUInt32LE(4))
  const out: Buffer[] = []
  let i = 12
  while (i + 8 <= total) {
    const size = b.readUInt32LE(i + 4)
    const end = i + 8 + size + (size % 2)
    if (end > b.length + 1) throw new ImageRejected(UNREADABLE)
    const type = b.toString('latin1', i, i + 4)
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = Buffer.from(b.subarray(i, Math.min(end, b.length)))
      if (type === 'VP8X') chunk[8] &= ~0x0c // no EXIF / XMP flags
      out.push(chunk)
    }
    i = end
  }
  const body = Buffer.concat(out)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(4 + body.length, 4)
  head.write('WEBP', 8, 'latin1')
  return Buffer.concat([head, body])
}

/** The picture without metadata or trailing bytes. Throws ImageRejected for a file that is not that picture. */
export function stripImageMetadata(bytes: Buffer, mime: string): Buffer {
  if (mime === 'image/jpeg') return stripJpeg(bytes)
  if (mime === 'image/png') return stripPng(bytes)
  if (mime === 'image/webp') return stripWebp(bytes)
  return bytes
}

// --- Re-encoding with sharp ---------------------------------------------------

type Sharp = typeof import('sharp').default
let sharpLoad: Promise<Sharp | null> | null = null

function loadSharp(): Promise<Sharp | null> {
  sharpLoad ??= import('sharp')
    .then((m) => {
      const s = ((m as { default?: Sharp }).default ?? m) as unknown as Sharp
      s.cache(false)
      s.concurrency(1)
      return s
    })
    .catch((err) => {
      console.warn('[clean-image] sharp is not available; pictures are cleaned without re-encoding:', err instanceof Error ? err.message : err)
      return null
    })
  return sharpLoad
}

// One picture at a time: a burst of uploads must not hold several decoders in memory.
let queue: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job)
  queue = run.catch(() => undefined)
  return run
}

/** A real acTL chunk, found by walking the chunks: the letters inside a text chunk do not count. */
function pngHasAnimationChunk(b: Buffer): boolean {
  let i = 8
  while (i + 12 <= b.length) {
    const end = i + 12 + b.readUInt32BE(i)
    if (end > b.length) return false
    const type = b.toString('latin1', i + 4, i + 8)
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false // acTL must come before the picture data
    i = end
  }
  return false
}

function isAnimated(bytes: Buffer, mime: string): boolean {
  if (mime === 'image/png') return pngHasAnimationChunk(bytes)
  if (mime === 'image/webp') return bytes.length > 20 && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 0x02) !== 0
  return false
}

/**
 * The picture, cleaned: re-encoded when it can be, otherwise stripped. Never
 * larger than what came in. Throws ImageRejected (message is for the user)
 * for a file that is not a readable picture or is absurdly large.
 */
export async function cleanImage(bytes: Buffer, mime: string): Promise<Buffer<ArrayBuffer>> {
  // A copy: one plain-memory Buffer, whatever sharp or the strip handed back.
  return Buffer.from(await clean(bytes, mime))
}

async function clean(bytes: Buffer, mime: string): Promise<Buffer> {
  const size = readImageSize(bytes, mime)
  if (!size || size.width < 1 || size.height < 1) throw new ImageRejected(UNREADABLE)
  if (size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new ImageRejected(`This picture is too large (${size.width} × ${size.height} pixels). Choose a smaller one, under 100 megapixels.`, 'too_large')
  }
  if (mime === 'image/gif') return bytes

  const stripped = stripImageMetadata(bytes, mime)
  if (size.width * size.height > SHARP_MAX_PIXELS || isAnimated(bytes, mime)) return stripped
  const sharp = await loadSharp()
  if (!sharp) return stripped

  try {
    return await oneAtATime(async () => {
      const encode = (quality: number) => {
        const img = sharp(stripped, { limitInputPixels: SHARP_MAX_PIXELS, failOn: 'error' }).rotate().keepIccProfile().timeout({ seconds: 15 })
        if (mime === 'image/jpeg') return img.jpeg({ quality }).toBuffer()
        if (mime === 'image/webp') return img.webp({ quality }).toBuffer()
        return img.png().toBuffer()
      }
      let out = await encode(85)
      if (out.length > stripped.length && mime !== 'image/png') out = await encode(70)
      // A re-encode that grew (already well compressed): the stripped original is as clean and smaller.
      return out.length <= stripped.length ? out : stripped
    })
  } catch (err) {
    console.warn('[clean-image] re-encode failed; using the stripped file:', err instanceof Error ? err.message : err)
    return stripped
  }
}

/**
 * For upload routes: the cleaned picture, or the original when it cannot be
 * read as a picture at all (what the upload routes already accepted before
 * this existed: nothing is lost, and a readable picture is always cleaned).
 * An absurdly large picture is still refused (ImageRejected, kind 'too_large').
 */
export async function cleanUploadedImage(bytes: Buffer, mime: string): Promise<Buffer<ArrayBuffer>> {
  try {
    return await cleanImage(bytes, mime)
  } catch (err) {
    if (err instanceof ImageRejected && err.kind === 'unreadable') {
      console.warn('[clean-image] stored as sent, not readable as a picture:', mime)
      return Buffer.from(bytes)
    }
    throw err
  }
}
