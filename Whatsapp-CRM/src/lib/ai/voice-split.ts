/**
 * What a voice-note reply says out loud, and whether the written reply
 * follows it.
 *
 * Owner's request (Hospital, 2026-12-12): a voice question got a voice note
 * reading a whole doctor list with seven days of timings. Nobody can follow
 * that by ear, and speech is paid per character. So the voice note says the
 * opening — at most two sentences, never a list — and points to the message;
 * the whole reply goes as text. No second AI call. Pure, any language.
 */

const MAX_SENTENCES = 2

/** About two spoken lines. The account's "Speak replies up to" can lower it, never raise it. */
export const VOICE_SPOKEN_MAX = 220
export function voiceSpokenLimit(accountMax: number | null | undefined): number {
  const n = Number(accountMax)
  return Number.isFinite(n) && n > 0 ? Math.min(n, VOICE_SPOKEN_MAX) : VOICE_SPOKEN_MAX
}

/** A line that starts a list item: "- x", "* x", "• x", "1. x", "1) x". */
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)])\s+/

/** "The details are in the message", in the reply's own language. */
function pointerFor(text: string): string {
  if (/[ഀ-ൿ]/.test(text)) return 'വിവരങ്ങൾ മെസ്സേജായി അയച്ചിട്ടുണ്ട്.'
  if (/[ऀ-ॿ]/.test(text)) return 'पूरी जानकारी मैसेज में भेज दी है।'
  if (/[஀-௿]/.test(text)) return 'விவரங்களை மெசேஜாக அனுப்பியுள்ளேன்.'
  return "I've sent the details as a message."
}

/** Sentences, keeping their end marks. Handles . ! ? । and the Malayalam/Devanagari danda. */
function sentencesOf(text: string): string[] {
  // "Dr. N.P Sasikumar" is one name, not three sentences: hide the dots of
  // titles and initials while splitting, then put them back.
  const HIDDEN = '․'
  const masked = text
    .replace(/\b(Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|No|Mt|Smt|Sri)\./gi, `$1${HIDDEN}`)
    .replace(/\b([A-Z])\./g, `$1${HIDDEN}`)
    .replace(/\b(e\.g|i\.e)\./gi, `$1${HIDDEN}`)
  // A mark ends a sentence only when a space follows it: the dot inside
  // "ഒ.പി" (OP) or "3.5" is part of the word (SP Fort, 2026-12-27: the old
  // pattern dropped everything before it, so the note said "പി…"). A plain
  // split drops nothing and stays linear (review).
  return masked
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.replaceAll(HIDDEN, '.').trim())
    .filter(Boolean)
}

/** Cut at a word boundary, never mid-word. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const at = cut.lastIndexOf(' ')
  return `${(at > max / 2 ? cut.slice(0, at) : cut).trim()}…`
}

export function splitForVoice(reply: string, maxSpoken: number): { spoken: string; sendText: boolean } {
  const text = reply.replace(/\*/g, '').trim()
  const lines = text.split('\n')
  const hasList = lines.some((l) => LIST_LINE.test(l))

  // The opening: everything before the first list item or blank line.
  const opening: string[] = []
  for (const line of lines) {
    if (LIST_LINE.test(line) || (!line.trim() && opening.length > 0)) break
    if (line.trim()) opening.push(line.trim())
  }
  const sentences = sentencesOf(opening.join(' '))
  const allSentences = sentencesOf(lines.filter((l) => l.trim()).join(' '))

  // Short and plain: say it all, no text needed.
  if (!hasList && allSentences.length <= MAX_SENTENCES && text.length <= maxSpoken) {
    return { spoken: text, sendText: false }
  }

  const lead = clip(sentences.slice(0, MAX_SENTENCES).join(' '), maxSpoken)
  const pointer = pointerFor(text)
  return { spoken: lead ? `${lead} ${pointer}` : pointer, sendText: true }
}

/**
 * Runs a send, and once more after a short pause if it throws. For the
 * written copy after a voice note: the spoken part already told the customer
 * the details are in a message, so one passing Meta error must not lose them.
 */
export async function retryOnce<T>(send: () => Promise<T>, pauseMs = 1500): Promise<T> {
  try {
    return await send()
  } catch {
    if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs))
    return send()
  }
}
