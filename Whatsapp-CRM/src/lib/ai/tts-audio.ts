/**
 * Turns what a Gemini TTS model returns into 16-bit mono samples.
 *
 * Two shapes arrive. The older voices (3.1 Flash TTS Preview and before)
 * send headerless 16-bit PCM and name the rate in the mime type
 * ("audio/L16;codec=pcm;rate=24000"). Gemini 3.8 TTS sends a WAV file
 * instead — "Gemini 3.8 TTS returns WAV audio (audio/wav) with a standard
 * RIFF header by default", per Google's speech-generation guide. Read as
 * raw PCM, a WAV's 44-byte header becomes a click at the start and its
 * rate is lost from the mime type, so it is parsed properly here.
 */

export interface DecodedAudio {
  pcm: Int16Array
  sampleRate: number
}

const DEFAULT_RATE = 24_000

export function decodeTtsAudio(bytes: Buffer, mimeType: string | undefined): DecodedAudio {
  if (isWav(bytes)) return decodeWav(bytes)
  return { pcm: toInt16(bytes), sampleRate: rateFromMime(mimeType) }
}

/** 16-bit mono PCM as a WAV file — the voice format Instagram and
 *  Messenger accept that both speech engines can give (Meta takes aac,
 *  m4a, wav or mp4 there, not OGG/Opus or MP3). */
export function encodeWav(pcm: Int16Array, sampleRate: number): Buffer {
  const dataBytes = pcm.length * 2
  const out = Buffer.alloc(44 + dataBytes)
  out.write('RIFF', 0, 'ascii')
  out.writeUInt32LE(36 + dataBytes, 4)
  out.write('WAVE', 8, 'ascii')
  out.write('fmt ', 12, 'ascii')
  out.writeUInt32LE(16, 16) // fmt chunk size
  out.writeUInt16LE(1, 20) // PCM
  out.writeUInt16LE(1, 22) // mono
  out.writeUInt32LE(sampleRate, 24)
  out.writeUInt32LE(sampleRate * 2, 28) // byte rate
  out.writeUInt16LE(2, 32) // block align
  out.writeUInt16LE(16, 34) // bits per sample
  out.write('data', 36, 'ascii')
  out.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i], 44 + i * 2)
  return out
}

/** Several WAV pieces (one per sentence from Cloud TTS) as ONE file.
 *  Gluing the files end to end would leave a second header inside the
 *  sound; players either click on it or stop at the first piece. */
export function joinWavFiles(files: Buffer[]): Buffer {
  if (files.length === 1) return files[0]
  const decoded = files.map((f) => decodeTtsAudio(f, 'audio/wav'))
  const rate = decoded[0]?.sampleRate ?? DEFAULT_RATE
  const total = decoded.reduce((n, d) => n + d.pcm.length, 0)
  const pcm = new Int16Array(total)
  let at = 0
  for (const d of decoded) {
    pcm.set(d.pcm, at)
    at += d.pcm.length
  }
  return encodeWav(pcm, rate)
}

function isWav(b: Buffer): boolean {
  return b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE'
}

function decodeWav(b: Buffer): DecodedAudio {
  let format: { audioFormat: number; channels: number; sampleRate: number; bits: number } | null = null
  let offset = 12
  while (offset + 8 <= b.length) {
    const id = b.toString('ascii', offset, offset + 4)
    const declared = b.readUInt32LE(offset + 4)
    const start = offset + 8
    // A streamed WAV may declare 0 or 0xFFFFFFFF for "unknown"; never
    // read past what actually arrived.
    const size = Math.min(declared === 0 || declared === 0xffffffff ? b.length - start : declared, b.length - start)

    if (id === 'fmt ' && size >= 16) {
      format = {
        audioFormat: b.readUInt16LE(start),
        channels: b.readUInt16LE(start + 2),
        sampleRate: b.readUInt32LE(start + 4),
        bits: b.readUInt16LE(start + 14),
      }
    } else if (id === 'data') {
      if (!format) throw new Error('The voice audio arrived without its format description.')
      if (format.audioFormat !== 1 || format.bits !== 16) {
        throw new Error(`The voice audio is in a format this app cannot play (format ${format.audioFormat}, ${format.bits}-bit).`)
      }
      if (format.channels < 1 || format.sampleRate < 8_000 || format.sampleRate > 96_000) {
        throw new Error('The voice audio describes itself impossibly.')
      }
      const samples = toInt16(b.subarray(start, start + size))
      return { pcm: format.channels === 1 ? samples : toMono(samples, format.channels), sampleRate: format.sampleRate }
    }
    // Chunks are padded to an even length.
    offset = start + size + (size % 2)
  }
  throw new Error('The voice audio had no sound in it.')
}

function toInt16(buf: Buffer): Int16Array {
  const samples = new Int16Array(Math.floor(buf.length / 2))
  for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(i * 2)
  return samples
}

function toMono(interleaved: Int16Array, channels: number): Int16Array {
  const frames = Math.floor(interleaved.length / channels)
  const mono = new Int16Array(frames)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) sum += interleaved[f * channels + c]
    mono[f] = Math.round(sum / channels)
  }
  return mono
}

/** The rate is declared in the mime type ("audio/L16; rate=24000"), not
 *  fixed by the API contract. Reading it rather than hardcoding 24000
 *  means a model that returns 16 kHz plays at the right pitch instead of
 *  sounding like a chipmunk. */
function rateFromMime(mimeType: string | undefined): number {
  const match = /rate=(\d+)/i.exec(mimeType ?? '')
  const rate = match ? Number(match[1]) : DEFAULT_RATE
  return rate >= 8_000 && rate <= 96_000 ? rate : DEFAULT_RATE
}
