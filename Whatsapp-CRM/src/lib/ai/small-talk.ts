/**
 * Is this message only small talk — a greeting, thanks, "ok", a goodbye?
 *
 * Such a message has nothing in the knowledge base to find, so searching it
 * costs a round trip to the embedding model for no gain. The rule is
 * deliberately narrow, and anything unsure still searches:
 *
 *   - the whole message (after trimming punctuation and emoji) must be made
 *     of known small-talk phrases, four words at most;
 *   - any question mark, any digit, any other emoji, or any other word and
 *     the message is not small talk ("hi, what is the fee?" searches);
 *   - an acknowledgement ("ok", "sheri", 👍) that answers a question the
 *     assistant just asked is not small talk — it carries the subject, and
 *     the search folds in what came before it.
 *
 * English, Manglish and Malayalam script. Pure; tested in small-talk.test.ts.
 */

type Kind = 'greeting' | 'thanks' | 'ack' | 'bye'

const PHRASES: Array<[string, Kind]> = [
  // Greetings
  ['hi', 'greeting'], ['hii', 'greeting'], ['hiii', 'greeting'], ['hai', 'greeting'], ['hello', 'greeting'],
  ['helo', 'greeting'], ['hlo', 'greeting'], ['hey', 'greeting'], ['heyy', 'greeting'], ['namaste', 'greeting'],
  ['namaskaram', 'greeting'], ['namaskar', 'greeting'], ['vanakkam', 'greeting'], ['salam', 'greeting'],
  ['assalamu alaikum', 'greeting'], ['good morning', 'greeting'], ['good afternoon', 'greeting'],
  ['good evening', 'greeting'], ['good night', 'greeting'], ['gm', 'greeting'],
  ['നമസ്കാരം', 'greeting'], ['നമസ്തേ', 'greeting'], ['ഹായ്', 'greeting'], ['ഹലോ', 'greeting'], ['ഹെലോ', 'greeting'],
  // Thanks
  ['thanks', 'thanks'], ['thank you', 'thanks'], ['thankyou', 'thanks'], ['thank u', 'thanks'], ['thx', 'thanks'],
  ['ty', 'thanks'], ['thanks a lot', 'thanks'], ['thanks so much', 'thanks'], ['thank you so much', 'thanks'],
  ['thank you very much', 'thanks'], ['many thanks', 'thanks'], ['nanni', 'thanks'], ['nandi', 'thanks'],
  ['നന്ദി', 'thanks'], ['താങ്ക്സ്', 'thanks'], ['താങ്ക് യു', 'thanks'],
  // Acknowledgements
  ['ok', 'ack'], ['okk', 'ack'], ['okay', 'ack'], ['oky', 'ack'], ['k', 'ack'], ['kk', 'ack'], ['fine', 'ack'],
  ['alright', 'ack'], ['noted', 'ack'], ['got it', 'ack'], ['cool', 'ack'], ['great', 'ack'], ['sheri', 'ack'],
  ['shari', 'ack'], ['sari', 'ack'], ['seri', 'ack'], ['ശരി', 'ack'], ['ശെരി', 'ack'], ['ഓകെ', 'ack'], ['ഓക്കേ', 'ack'],
  // Goodbyes
  ['bye', 'bye'], ['bye bye', 'bye'], ['byee', 'bye'], ['goodbye', 'bye'], ['good bye', 'bye'], ['take care', 'bye'],
  ['see you', 'bye'], ['tc', 'bye'], ['ബൈ', 'bye'],
]

/** Words of address that may sit beside a small-talk phrase ("hello sir"). */
const ADDRESS = new Set(['sir', 'madam', 'mam', 'maam', 'team', 'bro', 'anna', 'chetta', 'chechi', 'ചേട്ടാ', 'ചേച്ചി'])

/** The only emoji that count as small talk (a thumb, folded hands, a smile). */
const SMALL_TALK_EMOJI = /[👍🙏😊🙂😀😃😄❤👌🙌👋✅🤝]/gu

const MAX_WORDS = 4

const BY_FIRST = new Map<string, Array<{ words: string[]; kind: Kind }>>()
for (const [text, kind] of PHRASES) {
  const words = text.split(' ')
  const list = BY_FIRST.get(words[0]) ?? []
  list.push({ words, kind })
  BY_FIRST.set(words[0], list)
}

/** Can words[from..] be read as small-talk phrases (and address words)? Returns the kinds used, or null. */
function readPhrases(words: string[], from: number): Kind[] | null {
  if (from >= words.length) return []
  if (ADDRESS.has(words[from])) return readPhrases(words, from + 1)
  for (const p of BY_FIRST.get(words[from]) ?? []) {
    if (p.words.every((w, i) => words[from + i] === w)) {
      const rest = readPhrases(words, from + p.words.length)
      if (rest) return [p.kind, ...rest]
    }
  }
  return null
}

export function isSmallTalk(message: string, opts: { assistantAskedQuestion?: boolean } = {}): boolean {
  let text = (message ?? '').normalize('NFC').toLowerCase().replace(/[‌‍️]/g, '').trim()
  if (!text) return false
  if (/[?？]/.test(text)) return false
  if (/\p{N}/u.test(text)) return false

  const hadEmoji = SMALL_TALK_EMOJI.test(text)
  SMALL_TALK_EMOJI.lastIndex = 0
  text = text.replace(SMALL_TALK_EMOJI, ' ')
  // Any other picture (an angry face, a flag) is not something to skip on.
  if (/\p{Extended_Pictographic}/u.test(text)) return false

  const words = text
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)

  if (words.length === 0) {
    // Only punctuation: nothing. Only the small-talk emoji: an acknowledgement.
    return hadEmoji && !opts.assistantAskedQuestion
  }
  if (words.length > MAX_WORDS) return false

  const kinds = readPhrases(words, 0)
  if (!kinds || kinds.length === 0) return false
  if (opts.assistantAskedQuestion && kinds.includes('ack')) return false
  return true
}

/**
 * Should this customer turn skip the knowledge search? Only a plain text
 * message of small talk: not a submitted form, not an image, and not an
 * "ok" that answers a question the assistant just asked.
 */
export function shouldSkipRetrieval(args: {
  customerMessage: string
  history?: ReadonlyArray<{ role: 'user' | 'model'; text: string }>
  formSubmission?: boolean
  hasImage?: boolean
}): boolean {
  if (args.formSubmission || args.hasImage) return false
  // The history already ends with the message being answered, so what we
  // said last is the model turn before the customer's trailing turn(s).
  const last = lastAssistantTurn(args.history)
  const assistantAskedQuestion = !!last && /[?？]/.test(last.text)
  return isSmallTalk(args.customerMessage, { assistantAskedQuestion })
}

type Turn = { role: 'user' | 'model'; text: string }

/**
 * The last thing we said before the customer's message(s) now being
 * answered. The history handed to the pipeline already ends with the
 * current message (it is saved before the reply runs), so the trailing
 * customer turns are skipped first.
 */
export function lastAssistantTurn(history: ReadonlyArray<Turn> | undefined): Turn | null {
  if (!history) return null
  let i = history.length - 1
  while (i >= 0 && history[i].role === 'user') i--
  return i >= 0 ? history[i] : null
}

/** This message is a reply to something we said (anything), not an opening message. */
export function isReplyToAssistant(history: ReadonlyArray<Turn> | undefined): boolean {
  return lastAssistantTurn(history) !== null
}
