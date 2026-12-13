/**
 * Retrieval and faithfulness scores for the accuracy suite.
 *
 * Pure functions, no database and no model: a case names the knowledge
 * source its answer should come from (`expected_source`), the run records
 * which sources came back and in what order, and these turn that into
 *
 *   - rank       where the expected source appeared (1 = first), or null
 *   - recall@k   the share of cases whose expected source was in the top k
 *   - MRR        mean of 1/rank (a miss counts 0), so finding it first
 *                scores more than finding it fourth
 *   - faithfulness  the share of measured replies in which every claim was
 *                supported by the material given (the reply check that
 *                already runs on every turn, no extra model call)
 *
 * Nothing is stored in new columns: the rank is read from the stored
 * sources_used and the case's expected source, and the run totals are kept
 * in the run's settings_snapshot.
 */

import type { RetrievedItem } from '../retrieved-items'
import { normalizeMalayalam } from '../term-bridge'

export const RECALL_KS = [1, 3, 5] as const

/**
 * Words of a title: NFC, the app's Malayalam normal form (old and new
 * chillu spellings, joiners removed -- never turned into spaces), lower
 * case; anything that is not a letter, mark or digit separates words.
 */
function words(text: string): string[] {
  return normalizeMalayalam(text)
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
}

/** Same word, or the same word with a plain ending: "fee" / "fees", "address" / "addresses",
 *  and in other scripts a stem of at least 3 letters ("ഫീസ്" in "ഫീസിൽ"). Not a stemmer: "price" is not "surprise". */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (/^[a-z0-9]+$/.test(short)) return long === short + 's' || long === short + 'es'
  // The word's last sign (anusvara, virama, final chillu) gives way to an
  // ending, so the stem is compared without it: "സമയം" in "സമയത്തിൽ".
  const stem = short.replace(/[\u0D02\u0D4D\u0D7A-\u0D7F]$/u, '')
  return Array.from(stem).length >= 3 && long.startsWith(stem)
}

/** Whole words, in order: "price" is in "Price list 2026" and not in "Surprise". */
function sameSource(want: string[], title: string): boolean {
  const have = words(title)
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((w, j) => sameWord(w, have[i + j]))) return true
  }
  return false
}

/**
 * Position of the expected source (1 = first), or null when it did not come
 * back or the case names none. Takes titles (best first) or retrieved items,
 * which are matched by title or id and ranked within their own kind; the
 * best rank wins.
 */
export function rankOf(expectedSource: string | null | undefined, sources: ReadonlyArray<string | RetrievedItem>): number | null {
  const want = words(expectedSource ?? '')
  if (want.length === 0) return null
  let best: number | null = null
  sources.forEach((s, i) => {
    const title = typeof s === 'string' ? s : s.title
    const rank = typeof s === 'string' ? i + 1 : s.rank
    const byId = typeof s !== 'string' && s.id ? words(s.id).join(' ') === want.join(' ') : false
    if ((byId || sameSource(want, title)) && (best === null || rank < best)) best = rank
  })
  return best
}

export type RetrievalCase = {
  /** Whether the case names an expected source at all. */
  scored: boolean
  /** 1-based rank of the expected source, null when not found. */
  rank: number | null
}

export function retrievalCase(expectedSource: string | null | undefined, sourcesUsed: ReadonlyArray<string | RetrievedItem>): RetrievalCase {
  return { scored: words(expectedSource ?? '').length > 0, rank: rankOf(expectedSource, sourcesUsed) }
}

export type RetrievalSummary = {
  /** Cases that name an expected source. */
  scored: number
  /** Of those, how many came back at any rank. */
  found: number
  recall: Record<string, number | null>
  mrr: number | null
}

/** Totals over the cases that name a source; null when there are none. */
export function summarizeRetrieval(cases: readonly RetrievalCase[]): RetrievalSummary {
  const scored = cases.filter((c) => c.scored)
  const recall: Record<string, number | null> = {}
  for (const k of RECALL_KS) {
    recall[`at_${k}`] = scored.length ? scored.filter((c) => c.rank !== null && c.rank <= k).length / scored.length : null
  }
  const mrr = scored.length ? scored.reduce((sum, c) => sum + (c.rank ? 1 / c.rank : 0), 0) / scored.length : null
  return { scored: scored.length, found: scored.filter((c) => c.rank !== null).length, recall, mrr }
}

/**
 * Was this reply supported by what it was given? True / false from the
 * reply check's result, null when the check did not run (switched off), so
 * "not measured" is never counted as faithful.
 */
export function faithfulOf(validation: { ok: boolean } | null | undefined): boolean | null {
  if (!validation) return null
  return validation.ok
}

/**
 * Was every claim in the final reply (after any retry) supported by the
 * material given? Only the support check's own findings count: a blocked
 * phrase or a never-quote price is a rule, not an unsupported claim. Null
 * when the support check did not run (switched off), so it is never
 * counted as faithful or unfaithful.
 */
export function supportedReply(validation: { ok?: boolean; issues: ReadonlyArray<{ kind: string; [k: string]: unknown }> } | null | undefined, checkRan: boolean): boolean | null {
  if (!checkRan || !validation) return null
  return !(validation?.issues ?? []).some((i) => i.kind !== 'blocked_phrase' && i.kind !== 'price')
}

/**
 * One turn's faithfulness: measured only when the turn produced a reply and
 * the support check ran on it. A hand-off, safety stop or failed generation
 * has no reply and no check, so it is not counted as "fully backed".
 */
export function faithfulForTurn(turn: { reply: string | null; validation: Parameters<typeof supportedReply>[0] }, checkRan: boolean): boolean | null {
  if (!turn.reply || !turn.reply.trim()) return null
  return supportedReply(turn.validation, checkRan)
}

export function faithfulnessRate(flags: ReadonlyArray<boolean | null>): { measured: number; rate: number | null } {
  const measured = flags.filter((f): f is boolean => f !== null)
  return { measured: measured.length, rate: measured.length ? measured.filter(Boolean).length / measured.length : null }
}

export type CaseMetric = { case_id: string; rank: number | null; scored: boolean; faithful: boolean | null }

export type RunMetrics = {
  /** Cases in the run, scored or not. */
  cases: number
  retrieval: RetrievalSummary
  faithfulness: { measured: number; rate: number | null }
  per_case: CaseMetric[]
}

/** One case's metric. Scored comes from the expected source alone, so a case that failed to run is a miss, not a gap. */
export function caseMetricFor(caseId: string, expectedSource: string | null | undefined, retrieved: ReadonlyArray<string | RetrievedItem> | null, faithful: boolean | null): CaseMetric {
  const c = retrievalCase(expectedSource, retrieved ?? [])
  return { case_id: caseId, scored: c.scored, rank: c.rank, faithful }
}

export function buildRunMetrics(perCase: readonly CaseMetric[]): RunMetrics {
  return {
    cases: perCase.length,
    retrieval: summarizeRetrieval(perCase),
    faithfulness: faithfulnessRate(perCase.map((c) => c.faithful)),
    per_case: [...perCase],
  }
}
