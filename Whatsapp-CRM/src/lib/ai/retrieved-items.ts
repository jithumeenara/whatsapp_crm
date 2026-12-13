import type { SelectedContext } from './knowledge'

/**
 * What a search brought back, in the order it brought it, for the accuracy
 * tests. A Q&A is named by its question and a document by its title.
 * `rank` is the position in the order the model is given them: Q&As first,
 * then documents (the search keeps two lists and no shared score), and a
 * document counts once however many of its passages came back.
 */
export type RetrievedItem = { kind: 'qa' | 'doc'; title: string; rank: number; id?: string }

export function retrievedItems(selected: Pick<SelectedContext, 'qaPairs' | 'documentChunks'> & { confidence?: number }): RetrievedItem[] {
  const out: RetrievedItem[] = selected.qaPairs.map((q, i) => ({ kind: 'qa' as const, title: q.question, rank: i + 1, ...(q.id ? { id: q.id } : {}) }))
  const seen = new Set<string>()
  for (const d of selected.documentChunks) {
    const key = d.sourceId ?? d.title
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: 'doc', title: d.title, rank: selected.qaPairs.length + seen.size, ...(d.sourceId ? { id: d.sourceId } : {}) })
  }
  return out
}
