/**
 * Does this reply promise the customer that a person will contact them?
 *
 * Owner rule: whenever the assistant tells a customer a colleague will be
 * in touch, the team is alerted — also when the model says it in an
 * ordinary reply without handing over (accuracy rules tell it to say "a
 * colleague will share the exact price", for example). auto-reply.ts and
 * the chatbot ai_reply node check every sent reply with this. Pure.
 *
 * English and Malayalam; deliberately broad, since a needless alert is
 * cheap (sent once per conversation per exchange) and a missed one is the
 * bug.
 */

// A named person/team: "will share / reply" is a promise too ("a colleague
// will share the exact price"). "help"/"assist" are not — "our team will
// help you choose" is the assistant talking, not a person coming.
const PERSON = String.raw`(?:colleague|team(?:\s+member)?|staff(?:\s+member)?|someone|somebody|executive|counsel+or|agent|representative|person)`
const WILL = String.raw`(?:will|'ll|shall|is going to|are going to)`
const ACT = String.raw`(?:contact|call|ring|reach\s*out|reach|get\s+back|get\s+in\s+touch|be\s+in\s+touch|follow\s*up|reply|respond|share|message|whatsapp)`
// "We" is how the assistant speaks for the business ("we'll share the
// brochure below"), so only an actual contact verb counts for it (review
// of the first version: ordinary replies paged the team).
const CONTACT_ACT = String.raw`(?:contact|call|ring|reach\s*out|get\s+back|get\s+in\s+touch|be\s+in\s+touch|follow\s*up)`

const PATTERNS: RegExp[] = [
  // "a colleague will contact you", "our team will call you back"
  new RegExp(String.raw`\b${PERSON}\b[^.!?\n]{0,40}?\b${WILL}\s+(?:\w+\s+){0,2}?${ACT}\b`, 'i'),
  // "we will call you back", "we'll get back to you"
  new RegExp(String.raw`\bwe\b\s*${WILL}\s+(?:\w+\s+){0,2}?${CONTACT_ACT}\b`, 'i'),
  // "let me connect you with a team member", "I'll pass this to our team"
  /\b(?:connect|transfer|pass|hand)(?:ing)?\s+(?:you|this|it|your\s+\w+)\s+(?:on\s+)?(?:with|to)\s+(?:a|our|the|one of our)?\s*(?:colleague|team|staff|someone|person|executive|agent)/i,
  // Malayalam: "ബന്ധപ്പെടും" (will contact), "തിരിച്ചു വിളിക്കും" / "വിളിക്കും" (will call)
  /ബന്ധപ്പെടും|വിളിക്കും|മറുപടി നൽകും/,
  // The formal future the model often writes: "ബന്ധപ്പെടുന്നതായിരിക്കും",
  // "വിളിക്കുന്നതാണ്" (Hospital reply, 2026-12-19). "ബന്ധപ്പെടാം" /
  // "വിളിക്കാവുന്നതാണ്" (you can contact us) are not promises.
  /(?:ബന്ധപ്പെടു|വിളിക്കു|മറുപടി നൽകു)ന്നതാ(?:യിരിക്കും|ണ്)/,
  // Details "passed to the team" (Hospital, 2026-12-19): "Team-ലേക്ക്
  // വിവരങ്ങൾ കൈമാറാം", "ടീമിന് കൈമാറിയിട്ടുണ്ട്", "ടീമിനെ അറിയിക്കാം",
  // "team-nu kaimaaram". The team now owes a follow-up.
  /(?:ടീ[മം]|team)[^.!?\n]{0,40}?(?:കൈമാറ(?:ാം|ും|ുന്നതാണ്|ിയിട്ടുണ്ട്|ി)|അറിയിക്ക(?:ാം|ും|ുന്നതാണ്)|kaimaa?r(?:aa?m|um|ittund)|ariyikk(?:aa?m|um))/i,
  // Manglish: "bandhappedum", "vilikkum", "contact cheyyum", "call cheyyum".
  /\b(?:bandhappedum|bandhapedum|vilikkum|(?:contact|call)\s+cheyyum)\b/i,
]

// Asking the customer when to call them is a promise too ("താങ്കളെ ഞങ്ങളുടെ
// പ്രതിനിധി ഫോണിൽ ബന്ധപ്പെട്ട്… സമയവും ഏതാണെന്ന് വ്യക്തമാക്കാമോ?", SP Fort,
// 2026-12-27). One question must ask for a time AND have the call aimed at
// the customer: "call you" in English; in Malayalam "you" (താങ്കളെ/നിങ്ങളെ)
// with വിളിക്ക/ബന്ധപ്പെ — not "…മായി ബന്ധപ്പെട്ട്" ("related to"), and not
// ഞങ്ങളെ (the customer calling us). "When you reach the hospital…?" and
// "Shall our team call you when…?" (an offer, no time asked) do not count.
const EN_ASK_TIME = /\b(?:what|which)\s+time\b|\b(?:good|best|convenient|suitable)\s+time\b|\bwhen\s+(?:is|are|would|will|can|could|should|shall|do)\b/i
const EN_CALL_YOU = /\b(?:call|ring|contact|reach)\s+you\b|\bgive\s+you\s+a\s+(?:call|ring)\b/i
const ML_ASK_TIME = /എപ്പോ|സമയ|\beppo|\bsamay/iu
const ML_CALL = /വിളിക്ക|(?<!മായി\s?)ബന്ധപ്പെ|vilikk|(?<!umaayi\s?)bandhap/iu
const ML_YOU = /താങ്കളെ|നിങ്ങളെ|\bningale\b|\bthankale\b/iu
const ML_US = /ഞങ്ങളെ|\bnjangale\b/iu
// The reply's length is capped by max tokens; the slice keeps a runaway one
// cheap, and keeps the end, where the question is.
const MAX_CHECKED = 4000

function asksWhenToCall(t: string): boolean {
  return t
    .slice(-MAX_CHECKED)
    .replace(/\b(Dr|Mr|Mrs|Ms|Prof|Smt|Sri)\./gi, '$1')
    .split(/(?<=[.!?])\s+|\n/)
    .filter((q) => q.trimEnd().endsWith('?'))
    .some(
      (q) =>
        (EN_ASK_TIME.test(q) && EN_CALL_YOU.test(q)) ||
        (ML_ASK_TIME.test(q) && ML_CALL.test(q) && ML_YOU.test(q) && !ML_US.test(q)),
    )
}

// "We'll ask the team and tell you" (SP Fort canteen, 2026-12-27):
// "ടീമുമായി ചോദിച്ച് വ്യക്തമാക്കിത്തരാം", "ടീമിനോട് ചോദിച്ച് അറിയിച്ചുതരാം",
// "I'll check with our team and let you know". The team owes an answer, so
// it is a promise (alert + follow-up), but not a call: no "when shall we
// call you?" is forced for it (promisesCall). A checking verb must come
// before തരാം — "ടീമിനെക്കുറിച്ച് ഞാൻ പറഞ്ഞുതരാം" is the assistant talking.
const LATER_ANSWER: RegExp[] = [
  /(?:ടീ[മം]|(?<![a-z])team\b|സ്റ്റാഫ്|\bstaff\b)[^.!?\n]{0,60}?(?:ചോദിച്ച്|ഉറപ്പിച്ച്|പരിശോധിച്ച്|അന്വേഷിച്ച്|തിരക്കി)\s*(?:വ്യക്തമാക്കി|അറിയിച്ചു?|പറഞ്ഞു?)(?:ത്)?തരാം/i,
  /\b(?:i'll|i will|we'll|we will|let me|let us|i can)\s+(?:check|confirm|ask|verify)\s+(?:this\s+|that\s+|it\s+)?with\s+(?:our|the|a)\s+(?:team|staff|colleagues?|doctor|manager)\b[^.!?\n]{0,40}?\b(?:let you know|get back|update you|tell you|inform you|revert)/i,
]

/** Someone will call or contact them (the reply should then ask when). */
export function promisesCall(text: string): boolean {
  const t = text?.trim()
  if (!t) return false
  return PATTERNS.some((p) => p.test(t)) || asksWhenToCall(t)
}

export function promisesPerson(text: string): boolean {
  const t = text?.trim()
  if (!t) return false
  return promisesCall(t) || LATER_ANSWER.some((p) => p.test(t))
}
