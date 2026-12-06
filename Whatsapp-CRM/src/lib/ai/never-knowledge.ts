/**
 * Which columns must never become knowledge text for the customer assistant:
 * identity documents and one-time secrets, found by the column's name. Kept
 * in its own file, with no database import, so the sheet reader
 * (google-sheet.ts) and the Data Store reader (data-store-source.ts) apply
 * exactly the same rule.
 */

const NEVER_KNOWLEDGE_TYPES = new Set(['password', 'hidden', 'signature'])
/** Identity documents and secrets. Deliberately narrower than the alert
 *  masking: a fee table's bank account and IFSC are published on purpose
 *  and are exactly what a customer asks for. */
const IDENTITY_OR_SECRET =
  /aadh?aa?r|\bpan\b|pan[\s_-]*(no|num|number|card)|passport|password|passcode|\botp\b|\bm?pin\b(?!\s*code)|cvv|voter[\s_-]*id/i

export function isNeverKnowledge(field: { field_key: string; label: string; field_type: string }): boolean {
  if (NEVER_KNOWLEDGE_TYPES.has(field.field_type)) return true
  return IDENTITY_OR_SECRET.test(`${field.label} ${field.field_key.replace(/[_-]+/g, ' ')}`)
}
