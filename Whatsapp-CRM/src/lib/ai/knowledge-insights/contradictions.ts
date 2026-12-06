/**
 * "Check these: they disagree."
 *
 * Two pieces of knowledge that are about the same thing but carry
 * different numbers, prices or dates. Found with word overlap and a
 * comparison of the numbers: no model, no cost. It is a prompt to look,
 * not a verdict, so it only reports pairs and what differs.
 *
 * Left out on purpose: pairs whose "valid from / until" windows do not
 * overlap (last term's fee list and this term's are supposed to differ),
 * and entries inside the same source.
 */
import { questionTokens, tokenSetOverlap } from './cluster'

export interface KnowledgePiece {
  /** The knowledge entry id. */
  entryId: string
  entryName: string
  /** 'qa' for a Q&A pair, otherwise a chunk of a longer text. */
  kind: string
  /** The question for a Q&A; the chunk text otherwise. Matched on words. */
  subject: string
  /** What is compared for numbers: the answer, or the chunk text. */
  body: string
  effectiveFrom?: Date | null
  effectiveUntil?: Date | null
}

export interface Disagreement {
  a: { entryId: string; entryName: string; snippet: string }
  b: { entryId: string; entryName: string; snippet: string }
  /** Numbers only one side has, e.g. ['10,400', '12,000']. */
  differing: string[]
  /** How alike the two are in words, 0..1. */
  similarity: number
}

const NUMBER = /\d[\d,]*(?:\.\d+)?/g
export const MAX_PIECES = 1500
export const SIMILAR_AT = 0.7
/** Two word sets whose sizes differ by more than this ratio cannot reach SIMILAR_AT. */
const MIN_SIZE_RATIO = 0.6
/** Upper bound on word-set comparisons per run, so a large knowledge base cannot stall the page. */
export const MAX_COMPARISONS = 400_000
/** Pairs kept before sorting; a page shows a handful, so a flood of matches is cut off early. */
const MAX_FOUND = 2000
const MIN_KEY_WORDS = 3

/** Numbers as plain strings, commas removed; single digits (list numbers) ignored. */
export function numbersIn(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.match(NUMBER) ?? []) {
    const n = m.replace(/,/g, '').replace(/\.$/, '')
    if (n.replace(/\D/g, '').length >= 2) out.add(n)
  }
  return [...out]
}

/** Words of a sentence with the numbers taken out, so "fee 10,400" and "fee 12,000" overlap fully. */
function keyWords(text: string): string[] {
  return questionTokens(text.replace(NUMBER, ' '))
}

function windowsOverlap(a: KnowledgePiece, b: KnowledgePiece): boolean {
  const aFrom = a.effectiveFrom?.getTime() ?? -Infinity
  const aTo = a.effectiveUntil?.getTime() ?? Infinity
  const bFrom = b.effectiveFrom?.getTime() ?? -Infinity
  const bTo = b.effectiveUntil?.getTime() ?? Infinity
  return aFrom <= bTo && bFrom <= aTo
}

const snip = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > 160 ? `${s.slice(0, 157)}...` : s
}

export function findDisagreements(pieces: KnowledgePiece[], limit = 20): Disagreement[] {
  const list = pieces.slice(0, MAX_PIECES).map((p) => {
    const words = keyWords(p.subject)
    return {
      p,
      words,
      // Built once per piece, not once per pair.
      set: new Set(words),
      // For a Q&A, numbers in the question (a year, a course code) are part of
      // WHAT is asked, so they are matched in the words too.
      qnums: p.kind === 'qa' ? numbersIn(p.subject) : [],
      nums: numbersIn(p.body),
    }
  })

  // Which pieces share a word: found once through an index, so most pairs are
  // never looked at (and the answer is the same as comparing every pair).
  const index = new Map<string, number[]>()
  list.forEach((x, i) => {
    for (const w of x.set) {
      const postings = index.get(w)
      if (postings) postings.push(i)
      else index.set(w, [i])
    }
  })

  const found: Disagreement[] = []
  let budget = MAX_COMPARISONS
  outer: for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (a.words.length < MIN_KEY_WORDS - (a.p.kind === 'qa' ? 1 : 0) || a.nums.length === 0) continue
    const shared = new Map<number, number>()
    for (const w of a.set) {
      for (const j of index.get(w) ?? []) if (j > i) shared.set(j, (shared.get(j) ?? 0) + 1)
    }
    for (const j of [...shared.keys()].sort((x, y) => x - y)) {
      const b = list[j]
      // 70% alike needs at least 70% of the shorter one's words in common.
      if ((shared.get(j) ?? 0) * 10 < 7 * Math.min(a.set.size, b.set.size)) continue
      if (a.p.entryId === b.p.entryId) continue
      if (b.nums.length === 0 || b.words.length < MIN_KEY_WORDS - (b.p.kind === 'qa' ? 1 : 0)) continue
      if (!windowsOverlap(a.p, b.p)) continue
      // Questions that name different numbers are different questions.
      if (a.qnums.length && b.qnums.length && a.qnums.join() !== b.qnums.join()) continue
      // Sets of very different size cannot be 70% alike.
      const small = Math.min(a.set.size, b.set.size)
      const large = Math.max(a.set.size, b.set.size)
      if (small / large < MIN_SIZE_RATIO) continue
      if (--budget < 0) break outer
      const sim = tokenSetOverlap(a.set, b.set)
      if (sim < SIMILAR_AT) continue
      const onlyA = a.nums.filter((n) => !b.nums.includes(n))
      const onlyB = b.nums.filter((n) => !a.nums.includes(n))
      if (onlyA.length === 0 && onlyB.length === 0) continue
      // One side's numbers being a subset ("fee 10,400" vs "fee 10,400 and
      // hostel 5,000") is a longer answer, not a disagreement.
      if (onlyA.length === 0 || onlyB.length === 0) continue
      found.push({
        a: { entryId: a.p.entryId, entryName: a.p.entryName, snippet: snip(a.p.kind === 'qa' ? `${a.p.subject} ${a.p.body}` : a.p.body) },
        b: { entryId: b.p.entryId, entryName: b.p.entryName, snippet: snip(b.p.kind === 'qa' ? `${b.p.subject} ${b.p.body}` : b.p.body) },
        differing: [...onlyA, ...onlyB].slice(0, 6),
        similarity: sim,
      })
      if (found.length >= MAX_FOUND) break outer
    }
  }

  // One row per pair of entries, the most alike first.
  const seen = new Set<string>()
  return found
    .sort((x, y) => y.similarity - x.similarity)
    .filter((d) => {
      const key = [d.a.entryId, d.b.entryId].sort().join('|')
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, limit)
}
