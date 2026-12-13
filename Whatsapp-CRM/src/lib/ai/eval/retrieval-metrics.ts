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

export const RECALL_KS = [1, 3, 5] as const

/** Case, spacing and punctuation ignored; letters of any script kept. */
function norm(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
}

/** Whole words only: "price" is in "Price list 2026" and not in "Surprise". */
function sameSource(want: string, title: string): boolean {
  return ` ${norm(title)} `.includes(` ${want} `)
}

/**
 * Position of the expected source (1 = first), or null when it did not come
 * back or the case names none. Takes titles (best first) or retrieved items,
 * which are matched by title or id and ranked within their own kind; the
 * best rank wins.
 */
export function rankOf(expectedSource: string | null | undefined, sources: ReadonlyArray<string | RetrievedItem>): number | null {
  const want = norm(expectedSource ?? '')
  if (!want) return null
  let best: number | null = null
  sources.forEach((s, i) => {
    const title = typeof s === 'string' ? s : s.title
    const rank = typeof s === 'string' ? i + 1 : s.rank
    const byId = typeof s !== 'string' && s.id ? norm(s.id) === want : false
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
  return { scored: norm(expectedSource ?? '') !== '', rank: rankOf(expectedSource, sourcesUsed) }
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
  if (!checkRan) return null
  return !(validation?.issues ?? []).some((i) => i.kind !== 'blocked_phrase' && i.kind !== 'price')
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
