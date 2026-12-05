import { createHash, createHmac } from 'node:crypto'

/**
 * The provably fair draw (server only: node:crypto). Pure — the proof
 * page, the routes and the tests run exactly this code. The algorithm is
 * described in giveaway-core.ts and, in plain words, in HOW_TO_CHECK.
 */


export const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/** The public, non-reversible id of one person in one giveaway. */
export const entryIdFor = (giveawayId: string, fromId: string) => sha256Hex(`${giveawayId}:${fromId}`)

export const seedHashOf = (seed: string) => sha256Hex(seed)

export function sortedUnique(ids: string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export const entriesHashOf = (ids: string[]) => sha256Hex(sortedUnique(ids).join('\n'))

export interface DrawResult {
  seedHash: string
  entriesHash: string
  /** Entry ids of the winners, rank 1 first. */
  winners: string[]
}

/** Re-computes a draw from the revealed seed and the published entry ids. */
export function verifyDraw(seed: string, entryIds: string[], winnersCount: number): DrawResult {
  const sorted = sortedUnique(entryIds)
  const entriesHash = sha256Hex(sorted.join('\n'))
  const scored = sorted.map((id, i) => ({
    id,
    i,
    score: createHmac('sha256', seed).update(`${entriesHash}:${i}`, 'utf8').digest('hex'),
  }))
  scored.sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : a.i - b.i))
  const n = Math.max(0, Math.min(Math.floor(winnersCount), sorted.length))
  return { seedHash: sha256Hex(seed), entriesHash, winners: scored.slice(0, n).map((s) => s.id) }
}

/** Plain-words algorithm for the proof page. */
export const HOW_TO_CHECK: string[] = [
  'Download the entry list. Each entry is sha256(giveaway id + ":" + the person’s Meta id), so no real ids are shown. The giveaway id is shown on this page; the business can tell any participant their own entry id.',
  'Sort the entry ids as plain text and join them with a new line. sha256 of that text must equal the entries hash published at close.',
  'sha256 of the revealed seed (the 64-character text) must equal the seed hash published at close, before anyone knew the winners.',
  'For each entry at position i (counting from 0) of the sorted list, compute HMAC-SHA256 with the seed text as the key and “entries hash:i” as the message.',
  'Order the entries by that value, lowest first. The first ones are the winners, in order.',
]

