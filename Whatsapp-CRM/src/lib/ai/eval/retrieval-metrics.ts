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

export const RECALL_KS = [1, 3, 5] as const

function norm(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * 1-based position of the expected source among the sources that came
 * back, matched loosely (case, spacing, as part of a title). Null when the
 * case names no source (not scored) -- see `isMiss` to tell a miss apart.
 */
export function rankOf(expectedSource: string | null | undefined, sourcesUsed: readonly string[]): number | null {
  const want = norm(expectedSource ?? '')
  if (!want) return null
  const at = sourcesUsed.findIndex((t) => norm(t).includes(want))
  return at === -1 ? null : at + 1
}

export type RetrievalCase = {
  /** Whether the case names an expected source at all. */
  scored: boolean
  /** 1-based rank of the expected source, null when not found. */
  rank: number | null
}

export function retrievalCase(expectedSource: string | null | undefined, sourcesUsed: readonly string[]): RetrievalCase {
  return { scored: norm(expectedSource ?? '') !== '', rank: rankOf(expectedSource, sourcesUsed) }
}

export type RetrievalSummary = {
  /** Cases that name an expected source. */
  scored: number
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
  return { scored: scored.length, recall, mrr }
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

export function faithfulnessRate(flags: ReadonlyArray<boolean | null>): { measured: number; rate: number | null } {
  const measured = flags.filter((f): f is boolean => f !== null)
  return { measured: measured.length, rate: measured.length ? measured.filter(Boolean).length / measured.length : null }
}

export type CaseMetric = { case_id: string; rank: number | null; scored: boolean; faithful: boolean | null }

export type RunMetrics = {
  retrieval: RetrievalSummary
  faithfulness: { measured: number; rate: number | null }
  per_case: CaseMetric[]
}

export function buildRunMetrics(perCase: readonly CaseMetric[]): RunMetrics {
  return {
    retrieval: summarizeRetrieval(perCase),
    faithfulness: faithfulnessRate(perCase.map((c) => c.faithful)),
    per_case: [...perCase],
  }
}
