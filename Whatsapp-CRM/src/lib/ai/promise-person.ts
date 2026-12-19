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

export function promisesPerson(text: string): boolean {
  const t = text?.trim()
  if (!t) return false
  return PATTERNS.some((p) => p.test(t))
}
