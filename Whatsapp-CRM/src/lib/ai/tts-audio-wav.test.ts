import { describe, expect, it } from 'vitest'
import { decodeTtsAudio, encodeWav, joinWavFiles } from './tts-audio'

/**
 * Human-like AI plan, part 1 (2026-12-13): Instagram and Messenger take a
 * voice reply only as aac, m4a, wav or mp4 (Meta's messaging docs) — not
 * the OGG/Opus that WhatsApp uses. WAV is what both speech engines can
 * give without a new encoder, so it has to be written and joined here.
 */
describe('WAV for Instagram and Messenger voice replies', () => {
  it('writes 16-bit mono PCM as a WAV that reads back the same', () => {
    const pcm = Int16Array.from([100, -200, 300, -400])
    const wav = encodeWav(pcm, 24_000)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.length).toBe(44 + pcm.length * 2)
    const back = decodeTtsAudio(wav, 'audio/wav')
    expect(back.sampleRate).toBe(24_000)
    expect(Array.from(back.pcm)).toEqual([100, -200, 300, -400])
  })

  it('joins several spoken pieces into ONE playable file, not files stuck together', () => {
    const a = encodeWav(Int16Array.from([1, 2]), 24_000)
    const b = encodeWav(Int16Array.from([3, 4, 5]), 24_000)
    const joined = joinWavFiles([a, b])
    // One header: a second "RIFF" inside would be read as noise or cut the audio short.
    expect(joined.indexOf('RIFF', 4)).toBe(-1)
    expect(joined.length).toBe(44 + 5 * 2)
    expect(Array.from(decodeTtsAudio(joined, 'audio/wav').pcm)).toEqual([1, 2, 3, 4, 5])
  })

  it('a single piece comes back unchanged', () => {
    const a = encodeWav(Int16Array.from([7, 8]), 16_000)
    expect(joinWavFiles([a]).equals(a)).toBe(true)
  })
})
