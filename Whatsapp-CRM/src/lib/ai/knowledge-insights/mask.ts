/**
 * Personal data never leaves the CRM in a "draft a Q&A from this chat"
 * call. Everything below runs in code BEFORE the model sees a word, and
 * the model's answer is checked again afterwards.
 *
 * Masked: phone numbers (also several in a row, and written in Malayalam
 * or Devanagari digits), e-mail addresses, links, long id numbers (cards,
 * bank, Aadhaar), dates such as 12/01/1990, one-time codes next to words
 * like OTP / code / PIN, the customer's and the staff member's own names
 * (also with a Malayalam ending), names that follow a title or a
 * relation ("Dr. Rahul", "my son Rahul", "ശ്രീ ..."), and money amounts in
 * sentences that are about one person (their payment, balance, refund,
 * order). A price in a general sentence ("The course fee is 10,400")
 * stays, because that is the knowledge.
 *
 * This is written for any business, but it is strict on purpose: a
 * hospital's chats hold dates of birth and patients' names, and a draft
 * that loses a date costs far less than one that leaks it.
 */
import { maskSensitiveNumbers } from '@/lib/ai/image-reading'

/** Words that make a sentence about one person (English and Manglish). */
const PERSONAL_EN = /(?<![\p{L}\p{M}])(?:your|yours|you|u|ur|paid|payment|received|balance|due|owe|owed|pending|refund|refunded|invoice|order|booking|transaction|txn|ref|ningalude|ningalkku|ninte|adachu|adachath|baaki|baki)(?![\p{L}\p{M}])/iu
/** The same in Malayalam. No trailing boundary: Malayalam words carry endings. */
const PERSONAL_ML = /നിങ്ങളുടെ|നിങ്ങൾ|താങ്കളുടെ|താങ്കൾ|നിന്റെ|അടച്ച|അടയ്ക്ക|പണമടച്ച|പേയ്മെന്റ്|പേയ്‌മെന്റ്|ലഭിച്ച|ബാക്കി|കുടിശ്ശിക|കുടിശിക|റീഫണ്ട്|തിരികെ|ഇൻവോയ്സ്|ബിൽ|ഓർഡർ|ബുക്കിംഗ്|ബുക്കിങ്/u

const AMOUNT = /(?:₹|rs\.?|inr|\$|usd|eur|€|£|aed|sar)\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:rs|inr|rupees|usd|aed|sar|dollars?)\b|\d[\d,]*(?:\.\d+)?\s?രൂപ/gi

/** 12/01/1990, 3-4-90, 05.06.2027. Not part of a longer digit run. */
const DATE = /(?<!\d)\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}(?!\d)/g

/** A one-time code or PIN: 4 to 6 digits next to one of these words, either order. */
const CODE_WORDS = String.raw`(?:otp|one[\s-]?time|code|pin|passcode|password|cvv|verification|ഒടിപി|കോഡ്|പിൻ|പാസ്‌വേഡ്|പാസ്വേഡ്)`
const CODE_AFTER = new RegExp(String.raw`(${CODE_WORDS}[^\d\n]{0,25}?)(?<!\d)\d{4,6}(?!\d)`, 'giu')
const CODE_BEFORE = new RegExp(String.raw`(?<!\d)\d{4,6}(?!\d)([^\d\n]{0,25}?${CODE_WORDS})`, 'giu')

/** A name after a title or a relation word. The word itself stays, the name goes. */
const TITLE_WORDS = String.raw`(?:[Mm]r|[Mm]rs|[Mm]s|[Mm]iss|[Dd]r|[Ss]hri|[Ss]mt|[Ss]ri|[Pp]atient|[Ss]on|[Dd]aughter|[Ww]ife|[Hh]usband|[Mm]other|[Ff]ather|[Bb]rother|[Ss]ister|MR|MRS|DR|PATIENT)`
const TITLED_NAME_EN = new RegExp(
  String.raw`(?<![\p{L}\p{M}])(${TITLE_WORDS}\.?\s+(?:(?:of|named|name\s+is|is)\s+)?)\p{Lu}[\p{L}\p{M}]+(?:\s+\p{Lu}[\p{L}\p{M}]+){0,2}`,
  'gu',
)
/** Malayalam has no capital letters, so the one word after the title is taken. */
const TITLED_NAME_ML = /(?<![\p{L}\p{M}])(ശ്രീമതി|ശ്രീ|ഡോക്ടർ|ഡോ|മകൻ|മകൾ|ഭാര്യ|ഭർത്താവ്|രോഗി)\.?\s+[\p{L}\p{M}‌‍]+/gu
/** Title-case words glued to a [name] the lists already found ("Rahul" known, "Menon" not). */
const NAME_TAIL = /\[name\](?:\s+\p{Lu}[\p{L}\p{M}]+){1,2}/gu

/** Manglish endings that follow a Latin-spelt name: Rahulinte, Ashayude, Anilodu. */
const LATIN_ENDINGS = '(?:yeyum|yodu|yude|inte|inu|ilum|ode|odu|ude|nte|ine|ye|ku|kku|nu|ne|il|um|yum)'
/** Letters of the Malayalam script (and the joiners inside its words), for an ending. */
const ML_ENDING = String.raw`[\p{Script=Malayalam}‌‍]*`

/** Malayalam chillu letters and the consonant they turn into before a vowel ending. */
const CHILLU: Record<string, string> = { 'ൽ': 'ല', 'ൾ': 'ള', 'ൻ': 'ന', 'ർ': 'ര', 'ൺ': 'ണ' }

const DIGIT_BLOCKS: Array<[number, number]> = [[0x0966, 0x096f], [0x0d66, 0x0d6f], [0x09e6, 0x09ef], [0x0be6, 0x0bef], [0x0c66, 0x0c6f], [0x0ce6, 0x0cef], [0x0ae6, 0x0aef], [0x0a66, 0x0a6f]]

/** Devanagari, Malayalam, Bengali, Tamil, Telugu, Kannada, Gujarati, Gurmukhi digits to 0-9. */
export function asciiDigits(s: string): string {
  return s.replace(/[०-९০-৯੦-੯૦-૯௦-௯౦-౯೦-೯൦-൯]/g, (c) => {
    const code = c.charCodeAt(0)
    for (const [from, to] of DIGIT_BLOCKS) if (code >= from && code <= to) return String(code - from)
    return c
  })
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Name words worth masking: 3+ letters, so "Al" does not eat words. */
export function nameWords(...names: Array<string | null | undefined>): string[] {
  const out = new Set<string>()
  for (const n of names) {
    for (const w of (n ?? '').split(/\s+/)) {
      const clean = w.replace(/[^\p{L}\p{M}]/gu, '')
      if (clean.length >= 3) out.add(clean)
    }
  }
  return [...out]
}

/** Starts a phone: an optional +, then a digit, then digits and the usual joiners. */
const PHONE_RUN = /(?<![\w.])\+?\d[\d\s().-]{6,}\d(?![\w])/g

/**
 * A run of digits and separators, split into the phone numbers inside it.
 * "98765 43210" is one number; "9876543210 9123456789" and
 * "+91 98765 43210 +91 91234 56789" are two. Returns the run with each
 * number replaced (or the run itself when there is none).
 */
function maskPhoneRun(run: string): string {
  const digits = run.replace(/\D/g, '').length
  if (digits >= 8 && digits <= 15) return '[phone]'
  if (digits < 8) return run
  // Too long to be one number: cut it at spaces; a "+" always starts a new one.
  const pieces = run.split(/(\s+)/) // words at even places, the spaces between them at odd places
  let out = ''
  let words: string[] = []
  let seps: string[] = []
  let count = 0
  const close = (after: string) => {
    if (words.length === 0) return
    let text = words[0]
    for (let i = 1; i < words.length; i++) text += seps[i - 1] + words[i]
    out += (count >= 8 ? '[phone]' : text) + after
    words = []
    seps = []
    count = 0
  }
  for (let i = 0; i < pieces.length; i += 2) {
    const word = pieces[i]
    const sep = pieces[i + 1] ?? ''
    if (word.startsWith('+') && words.length > 0) close(seps.pop() ?? ' ')
    words.push(word)
    count += word.replace(/\D/g, '').length
    if (count >= 10) close(sep)
    else seps.push(sep)
  }
  close('')
  return out
}

function maskPhones(text: string): string {
  return text.replace(PHONE_RUN, maskPhoneRun)
}

function nameRegexes(names: string[]): RegExp[] {
  const out: RegExp[] = []
  for (const w of names) {
    if (w.length < 3) continue
    // A longer name may carry an ending ("Rahulinte", "രാഹുലിന്റെ"); a short one never does,
    // and "Menonwood" is not "Menon".
    const ending = w.length >= 4 ? `(?:${LATIN_ENDINGS}|${ML_ENDING})` : ''
    // A name that ends in a chillu letter changes before an ending: രാഹുൽ becomes രാഹുലിന്റെ.
    const plain = CHILLU[w[w.length - 1]]
    const stem = plain && w.length >= 4 ? `(?:${escapeRegExp(w)}|${escapeRegExp(w.slice(0, -1) + plain)})` : escapeRegExp(w)
    out.push(new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${stem}${ending}(?![\\p{L}\\p{M}\\p{N}])`, 'giu'))
  }
  return out
}

export function maskPersonalData(input: string, names: string[] = []): string {
  let out = asciiDigits(input)
  // Links and e-mail first: they contain digits and dots the later rules would half-eat.
  out = out.replace(/https?:\/\/\S+|www\.\S+/gi, '[link]')
  out = out.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
  out = maskSensitiveNumbers(out)
  // Dates and codes before phones: "12-01-1990" is eight digits and would pass for a number.
  out = out.replace(DATE, '[date]')
  out = out.replace(CODE_AFTER, '$1[code]')
  out = out.replace(CODE_BEFORE, '[code]$1')
  out = maskPhones(out)
  // Money in sentences about one person.
  out = out.replace(/[^.!?\n]+[.!?]*/g, (s) => (PERSONAL_EN.test(s) || PERSONAL_ML.test(s) ? s.replace(AMOUNT, '[amount]') : s))
  // Names after a title or relation, then the names we know (this chat's customer and staff).
  out = out.replace(TITLED_NAME_EN, '$1[name]').replace(TITLED_NAME_ML, '$1 [name]')
  for (const re of nameRegexes(names)) out = out.replace(re, '[name]')
  out = out.replace(NAME_TAIL, '[name]')
  return out
}

const TOKEN = String.raw`\[(?:name|phone|email|amount|date|code)\]`
const PAIR = String.raw`\p{Lu}[\p{L}\p{M}]+\s+\p{Lu}[\p{L}\p{M}]+`
const PAIR_BY_TOKEN = new RegExp(String.raw`(?:${PAIR}[\s,:-]{1,3}${TOKEN}|${TOKEN}[\s,:-]{1,3}${PAIR})`, 'u')

/**
 * True when text still holds something that looks like personal data:
 * an e-mail or phone number, a placeholder the masking left behind, a name
 * after a title, two Title-case words next to a masked token, or (when the
 * chat's own names are passed) one of those names.
 */
export function looksPersonal(text: string, names: string[] = []): boolean {
  const plain = asciiDigits(text)
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(plain)) return true
  if (maskPhones(plain) !== plain) return true
  // The model was shown "[date]", so a real date in what it wrote did not come from the chat.
  if (/(?<!\d)\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}(?!\d)/.test(plain)) return true
  if (/\[(?:name|phone|email|amount|date|code)\]/.test(plain)) return true
  if (PAIR_BY_TOKEN.test(plain)) return true
  TITLED_NAME_EN.lastIndex = 0
  if (TITLED_NAME_EN.test(plain)) { TITLED_NAME_EN.lastIndex = 0; return true }
  TITLED_NAME_ML.lastIndex = 0
  if (TITLED_NAME_ML.test(plain)) { TITLED_NAME_ML.lastIndex = 0; return true }
  for (const re of nameRegexes(names)) {
    if (re.test(plain)) { re.lastIndex = 0; return true }
    re.lastIndex = 0
  }
  return false
}

/**
 * For text a person will read or that pre-fills a form (cluster labels,
 * example questions): everything the masking knows, and a length cap.
 */
export function maskForDisplay(text: string, max = 200): string {
  const masked = maskPersonalData(text).replace(/\s+/g, ' ').trim()
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked
}

/** The business's own phone numbers (digits only) and e-mail addresses (lower case): not personal data. */
export interface OwnContacts { phones: string[]; emails: string[] }

const MASK_TOKENS = /\[(?:name|phone|email|amount|date|code|link)\]/g
/**
 * An address as written in text: no leading punctuation ("us:info@x.com", "<info@x.com>"), no trailing dot,
 * and never the tail of a longer address (a symbol such as # or ! before it also means it is not the same address).
 */
const EMAIL_STRICT = /(?<![\p{L}\p{N}_%+\-!#$&'*/=?^`{|}~])[\p{L}\p{N}_%+-][\p{L}\p{N}._%+-]*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu
/**
 * Words that may sit right against a number ("call9876543210", "Ph.9876543210", "Mob No.9876543210").
 * "no", "number" and "num" count only after a phone word, so "Invoice No.12345678" is not a phone.
 */
const PHONE_WORD = /\b(?:call|ph|phn|phone|tel|mob|mobile|whatsapp|wa|contact|cell)[.:-]?\s?(?:(?:no|nmbr|number|num)[.:-]?\s?)?(?=\+?\d)/gi

/** The value 0-9 of any Unicode decimal digit (Arabic-Indic, full-width, Devanagari, ...): its place in its run of ten. */
function digitValue(c: string): string {
  let cp = c.codePointAt(0) as number
  let n = 0
  while (n < 100 && /\p{Nd}/u.test(String.fromCodePoint(cp - 1))) { cp--; n++ }
  return String(n % 10)
}

const NON_ASCII_DIGIT = /[^\u0000-\u007f]/

/** Phone-looking digit groups joined by , | : * · ("98765,43210") become "-" joined; amounts like 1,25,000 are left. */
function joinPhoneGroups(m: string): string {
  const groups = m.split(/[,|:*·]/)
  const digits = m.replace(/\D/g, '').length
  if (digits < 10 || digits > 13) return m
  if (groups.slice(1).every((g) => g.length === 3)) return m // 1,000,000,000 style amounts
  return groups.join('-')
}

/**
 * A text made ready for finding phone numbers and addresses: compatibility forms folded (full-width),
 * every digit script turned to 0-9, dashes made "-", invisible characters between digits removed,
 * "/" "_" and , | : * · made "-" where the digits together look like a phone, and a number glued to a
 * phone word ("call9876543210", "Mob No.9876543210") or followed by letters after 10 digits given a space.
 */
function prepareForContacts(text: string): string {
  let t = asciiDigits(text).normalize('NFKC')
  if (NON_ASCII_DIGIT.test(t)) t = t.replace(/\p{Nd}/gu, (c) => (c >= '0' && c <= '9' ? c : digitValue(c)))
  t = t.replace(/[‐-―−]/g, '-')
  t = t.replace(/(\d)[\p{Cf}­‎]+(?=\d)/gu, '$1')
  t = t.replace(/(?<![\d,|:*·])\d{3,5}(?:[,|:*·]\d{3,5})+(?!\d)/g, joinPhoneGroups)
  t = t.replace(/(?<!\d)\d+(?:[/_]\d+)+/g, (m) => (m.replace(/\D/g, '').length >= 10 ? m.replace(/[/_]/g, '-') : m))
  t = t.replace(PHONE_WORD, (m) => (m.endsWith(' ') ? m : m + ' '))
  return t.replace(/(?<=\d{10})(?=\p{L})/gu, ' ')
}

/** Every e-mail address in a text, lower case, without the punctuation around it. */
export function extractEmails(text: string): string[] {
  return (text.normalize('NFKC').match(EMAIL_STRICT) ?? []).map((e) => e.toLowerCase())
}

/** The phone numbers inside one run of digits and separators: a run holding two numbers is cut into two. */
function runPieces(run: string): string[] {
  const digits = run.replace(/\D/g, '').length
  if (digits >= 8 && digits <= 15) return [run]
  if (digits < 8) return []
  const out: string[] = []
  const pieces = run.split(/([\s().\-/]+)/)
  let words: string[] = []
  let seps: string[] = []
  let count = 0
  const close = () => {
    if (words.length === 0) return
    let text = words[0]
    for (let i = 1; i < words.length; i++) text += seps[i - 1] + words[i]
    if (count >= 8) out.push(text)
    words = []
    seps = []
    count = 0
  }
  for (let i = 0; i < pieces.length; i += 2) {
    const word = pieces[i]
    const sep = pieces[i + 1] ?? ''
    if (word.startsWith('+') && words.length > 0) close()
    words.push(word)
    count += word.replace(/\D/g, '').length
    if (count >= 10) close()
    else seps.push(sep)
  }
  close()
  return out
}

/** Phone numbers found in a text (one entry per number, as written). */
export function phoneNumbersIn(text: string): string[] {
  const plain = prepareForContacts(text)
  const out: string[] = []
  for (const run of plain.match(PHONE_RUN) ?? []) out.push(...runPieces(run))
  return out
}

const sameNumber = (a: string, b: string) => {
  const x = a.slice(-10)
  const y = b.slice(-10)
  return x.length >= 7 && x === y
}

function maskedPhone(run: string): string {
  const d = run.replace(/\D/g, '')
  return d.length <= 5 ? 'x'.repeat(d.length) : `${d.slice(0, 2)}${'x'.repeat(d.length - 5)}${d.slice(-3)}`
}
function maskedEmail(e: string): string {
  const at = e.lastIndexOf('@')
  return `${e.slice(0, 1)}***${e.slice(at)}`
}

/** A date with a plausible day, month and year: DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY or YYYY-MM-DD. */
const DATE_DMY = /(?<![\d./-])(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?![\d])/g
const DATE_ISO = /(?<![\d./-])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d])/g
const plausibleDate = (d: number, m: number, y: number) => d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 1900 && y <= 2100
/** A range such as 2019-2020, 0900-1700, 12.5-16.5, 150000-450000 (both parts six digits or fewer). */
const RANGE = /(?<![\d.+])(?<!\d\s)(?<!\d-)\d{1,6}(?:\.\d{1,3})?\s?-\s?\d{1,6}(?:\.\d{1,3})?(?!\d)(?!\s\d)(?!-\d)/g
/** Words that make a date a date of birth, within about three words before it. */
const BIRTH_WORDS = /\bdob\b|\bd\.o\.b|\bborn\b|\bbirth|ജനന/i
/** True when a birth word is within three words before `index`. */
export function birthWordBefore(text: string, index: number): boolean {
  const words = text.slice(Math.max(0, index - 60), index).split(/\s+/).filter(Boolean).slice(-4)
  return BIRTH_WORDS.test(words.join(' '))
}

/**
 * What in a text still looks personal, for a person who is about to approve
 * it. The placeholders the masking writes and the business's own phone
 * numbers and e-mail addresses are not personal data; dates and ranges are
 * not either, except a date of birth. Null when clean; otherwise a plain
 * sentence: it names (masked) the one thing found, or stays general when
 * there are several.
 */
export function personalProblem(text: string, names: string[] = [], own: OwnContacts = { phones: [], emails: [] }): string | null {
  let plain = prepareForContacts(text).replace(MASK_TOKENS, ' ')
  const folded = names.map((n) => n.normalize('NFKC'))
  let birth = false
  // Dates are not phone numbers; a date of birth is personal.
  const dateOf = (m: string, d: number, mo: number, y: number, offset: number, whole: string) => {
    if (!plausibleDate(d, mo, y)) return m
    if (birthWordBefore(whole, offset)) { birth = true; return ' ' }
    return ' '
  }
  plain = plain.replace(DATE_DMY, (m, d, _s, mo, y, offset: number, whole: string) => dateOf(m, +d, +mo, +y, offset, whole))
  plain = plain.replace(DATE_ISO, (m, y, mo, d, offset: number, whole: string) => dateOf(m, +d, +mo, +y, offset, whole))
  // A range of small numbers is not a phone (but 98765-43210 is: ten digits in two groups).
  plain = plain.replace(RANGE, (m) => {
    const total = m.replace(/\D/g, '').length
    return total === 10 || total === 11 ? m : ' '
  })
  const ownEmails = new Set(own.emails.map((e) => e.normalize('NFKC').toLowerCase()))
  const ownPhones = own.phones.map((p) => prepareForContacts(p).replace(/\D/g, ''))
  const emails: string[] = []
  plain = plain.replace(EMAIL_STRICT, (m) => {
    if (ownEmails.has(m.toLowerCase())) return ' '
    emails.push(m)
    return m
  })
  const phones: string[] = []
  // Each number is judged on its own: a customer number next to the business number is still reported.
  plain = plain.replace(PHONE_RUN, (run) => {
    const pieces = runPieces(run)
    if (pieces.length === 0) return run
    let kept = run
    for (const piece of pieces) {
      const pd = piece.replace(/\D/g, '')
      if (pd.length <= 13 && ownPhones.some((p) => sameNumber(pd, p))) kept = kept.replace(piece, ' ')
      else phones.push(piece)
    }
    return kept
  })
  const other = emails.length === 0 && phones.length === 0 && (birth || looksPersonal(plain, folded))
  const general = 'Remove names, phone numbers and e-mail addresses first.'
  if (other) return general
  if (emails.length + phones.length === 0) return null
  if (emails.length === 1 && phones.length === 0) return `Remove the e-mail address ${maskedEmail(emails[0])} first.`
  if (phones.length === 1 && emails.length === 0) return `Remove the phone number ${maskedPhone(phones[0])} first.`
  return general
}
