/**
 * Everything the AI quality page's knowledge sections show, in one read.
 */
import { clusterQuestions, gapScore, topicHealth, type QuestionCluster, type TopicHealth } from './cluster'
import { findDisagreements, type Disagreement } from './contradictions'
import { expiringEntries, unusedEntries, UNUSED_DAYS, EXPIRING_DAYS } from './health'
import { countWrongAnswerFlags, loadCitedEntryIds, loadEntries, loadPieces, loadQuestionEvents, type EntryScope, type Window } from './loaders'
import { maskForDisplay } from './mask'

export interface KnowledgeInsights {
  gaps: QuestionCluster[]
  health: TopicHealth[]
  unused: Array<{ id: string; name: string; kind: string }>
  expiring: Array<{ id: string; name: string; effective_until: Date }>
  disagreements: Disagreement[]
  wrong_answer_flags: number
  unused_days: number
  expiring_days: number
}

const MAX_GAPS = 30
const MAX_LIST = 30

/**
 * A customer's words are shown on a page and used to pre-fill a Q&A, so
 * personal details in them are masked here, after the grouping (which
 * works on the raw words) and before anything leaves this function.
 */
export function maskClusters(clusters: QuestionCluster[]): QuestionCluster[] {
  return clusters.map((c) => ({
    ...c,
    label: maskForDisplay(c.label),
    examples: [...new Set(c.examples.map((e) => maskForDisplay(e)))].filter((e) => e && e !== maskForDisplay(c.label)),
  }))
}

/**
 * `scope` says which entries the lists may name: a supervisor is shown
 * only entries customers can be told ('customer', the default), an admin
 * or owner all of them ('all'). Entry names and text snippets of
 * staff-only entries never reach a supervisor.
 */
export async function buildKnowledgeInsights(w: Window, now: Date = new Date(), scope: EntryScope = 'customer'): Promise<KnowledgeInsights> {
  const [events, entries, cited, pieces, flags] = await Promise.all([
    loadQuestionEvents(w),
    loadEntries(w.accountId, scope),
    loadCitedEntryIds(w.accountId, UNUSED_DAYS),
    loadPieces(w.accountId, scope),
    countWrongAnswerFlags(w.accountId, w.from, w.to),
  ])
  const clusters = clusterQuestions(events)
  const gaps = maskClusters(clusters.filter((c) => gapScore(c) > 0).sort((a, b) => gapScore(b) - gapScore(a) || b.total - a.total).slice(0, MAX_GAPS))
  return {
    gaps,
    health: topicHealth(clusters).slice(0, MAX_GAPS).map((t) => ({ ...t, label: maskForDisplay(t.label) })),
    unused: unusedEntries(entries, cited, now).slice(0, MAX_LIST).map((e) => ({ id: e.id, name: e.name, kind: e.kind })),
    expiring: expiringEntries(entries, now).slice(0, MAX_LIST).map((e) => ({ id: e.id, name: e.name, effective_until: e.effective_until! })),
    disagreements: findDisagreements(pieces),
    wrong_answer_flags: flags,
    unused_days: UNUSED_DAYS,
    expiring_days: EXPIRING_DAYS,
  }
}
