/**
 * Groups near-identical customer questions into topics. No model, no
 * network: normalised text first, then word overlap.
 *
 * "what is the fee?", "What's the fees" and "fee amount please" land in one
 * topic; "hostel timing" does not. Deliberately simple so the grouping can
 * be explained to the person reading it, and the same for every industry.
 */

export type QuestionOutcome = 'answered' | 'weak' | 'handover'

export interface QuestionEvent {
  text: string
  at: Date
  outcome: QuestionOutcome
  /** Handover reason (ai_handovers.reason), when outcome is 'handover'. */
  reason?: string | null
}

export interface QuestionCluster {
  /** One of the asked texts, the most common spelling. */
  label: string
  /** Up to three other ways it was asked. */
  examples: string[]
  total: number
  answered: number
  weak: number
  handovers: number
  last_asked: Date
  reasons: string[]
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'am', 'do', 'does', 'did', 'of', 'to', 'for', 'in', 'on', 'at',
  'and', 'or', 'it', 'its', 'this', 'that', 'what', 'whats', 'which', 'how', 'can', 'could', 'i', 'me', 'my', 'we', 'you',
  'your', 'please', 'pls', 'plz', 'tell', 'about', 'any', 'there', 'have', 'has', 'with', 'hi', 'hello', 'sir', 'madam',
  'kindly', 'want', 'know', 'need', 'get', 'give', 'share', 'send', 'much',
  // Manglish (Malayalam in Latin letters): question words and fillers that
  // carry no topic. "fee etra aanu" and "fee enthanu" are the same question.
  'etra', 'ethra', 'ethre', 'etre', 'enthanu', 'enthaanu', 'enthaan', 'enthan', 'entha', 'enthu', 'ethanu', 'ethaanu',
  'aano', 'aanu', 'aan', 'ano', 'anu', 'undo', 'undoo', 'unto', 'ondo', 'undu', 'ennu', 'enn', 'ente', 'njan', 'ningal',
  'ningalude', 'ninte', 'onnu', 'onn', 'parayamo', 'parayoo', 'parayu', 'paranju', 'tharamo', 'tharumo', 'ariyamo',
  'ariyanam', 'aanallo', 'evideya', 'cheyyam', 'vendi', 'pls', 'ok',
  // Malayalam script, same kind of word.
  'എത്ര', 'എന്താണ്', 'എന്ത്', 'ആണ്', 'ആണോ', 'ഉണ്ടോ', 'ഏതാണ്', 'ദയവായി', 'പറയാമോ', 'തരാമോ', 'എന്റെ', 'ഞാൻ',
])

/** Lower-case, letters and digits only (any script), single spaces. */
export function normaliseQuestion(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Light plural/possessive trim so "fee" and "fees" match. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

export function questionTokens(text: string): string[] {
  const out: string[] = []
  for (const w of normaliseQuestion(text).split(' ')) {
    if (!w || STOPWORDS.has(w)) continue
    if (w.length < 2 && !/\p{N}/u.test(w)) continue
    out.push(stem(w))
  }
  return out
}

/** Share of words two questions have in common (0..1). */
export function tokenOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  return tokenSetOverlap(new Set(a), new Set(b))
}

/** Same as tokenOverlap for sets built once by the caller (no copying per pair). */
export function tokenSetOverlap(sa: Set<string>, sb: Set<string>): number {
  if (sa.size === 0 || sb.size === 0) return 0
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa]
  let common = 0
  for (const t of small) if (large.has(t)) common++
  const union = sa.size + sb.size - common
  const jaccard = common / union
  // A short question wholly inside a longer one ("fee" in "fee for mba")
  // is the same topic...
  const containment = common / small.size
  // ...but only when the longer one adds next to nothing. "mba fee" inside
  // "mba fee last date" is NOT the same question: the extra words are a new topic.
  const extra = large.size - common
  const contained = sa.size >= 2 && sb.size >= 2 && containment >= CONTAINMENT_AT && extra <= MAX_EXTRA_WORDS
  return Math.max(jaccard, contained ? containment * 0.85 : 0)
}

/** A short question counts as inside a longer one at this share of its words... */
export const CONTAINMENT_AT = 0.9
/** ...and when the longer one has at most this many words that the short one lacks. */
export const MAX_EXTRA_WORDS = 1

export const SAME_TOPIC_AT = 0.6

interface Working {
  tokens: string[]
  set: Set<string>
  spellings: Map<string, number>
  cluster: QuestionCluster
  reasons: Set<string>
}

/**
 * Greedy clustering: most-asked spellings first, each joins the first
 * topic it overlaps enough with, else starts one. Stable for equal input.
 */
export function clusterQuestions(events: QuestionEvent[], threshold = SAME_TOPIC_AT): QuestionCluster[] {
  // Count identical normalised spellings first, so the loop below works on
  // distinct phrases (cheap, and the label is the commonest one).
  const byNorm = new Map<string, { text: string; events: QuestionEvent[] }>()
  for (const e of events) {
    const text = e.text.trim()
    if (!text) continue
    const key = normaliseQuestion(text)
    if (!key) continue
    const hit = byNorm.get(key)
    if (hit) hit.events.push(e)
    else byNorm.set(key, { text, events: [e] })
  }
  const phrases = [...byNorm.entries()]
    .map(([key, v]) => { const tokens = questionTokens(v.text); return { key, ...v, tokens, set: new Set(tokens) } })
    .sort((a, b) => b.events.length - a.events.length || a.key.localeCompare(b.key))

  const groups: Working[] = []
  for (const p of phrases) {
    let target: Working | undefined
    for (const g of groups) {
      if (g.tokens.length === 0 || p.tokens.length === 0) continue
      if (tokenSetOverlap(g.set, p.set) >= threshold) { target = g; break }
    }
    if (!target) {
      target = {
        tokens: p.tokens,
        set: p.set,
        spellings: new Map(),
        reasons: new Set(),
        cluster: { label: p.text, examples: [], total: 0, answered: 0, weak: 0, handovers: 0, last_asked: p.events[0].at, reasons: [] },
      }
      groups.push(target)
    }
    target.spellings.set(p.text, (target.spellings.get(p.text) ?? 0) + p.events.length)
    for (const e of p.events) {
      const c = target.cluster
      c.total++
      if (e.outcome === 'answered') c.answered++
      else if (e.outcome === 'weak') c.weak++
      else c.handovers++
      if (e.reason) target.reasons.add(e.reason)
      if (e.at > c.last_asked) c.last_asked = e.at
    }
  }

  return groups
    .map((g) => {
      const ranked = [...g.spellings.entries()].sort((a, b) => b[1] - a[1])
      g.cluster.label = ranked[0]?.[0] ?? g.cluster.label
      g.cluster.examples = ranked.slice(1, 4).map(([t]) => t)
      g.cluster.reasons = [...g.reasons].sort()
      return g.cluster
    })
    .sort((a, b) => b.total - a.total || b.last_asked.getTime() - a.last_asked.getTime())
}

/** A topic is a content gap when anything in it went weak or to a person. */
export function gapScore(c: QuestionCluster): number {
  return c.weak + c.handovers
}

export interface TopicHealth {
  label: string
  total: number
  /** Share answered by the AI with support, 0..1. */
  resolution_rate: number
  /** Share that went to a person, 0..1. */
  handover_rate: number
}

export function topicHealth(clusters: QuestionCluster[], minTotal = 2): TopicHealth[] {
  return clusters
    .filter((c) => c.total >= minTotal)
    .map((c) => ({
      label: c.label,
      total: c.total,
      resolution_rate: c.answered / c.total,
      handover_rate: c.handovers / c.total,
    }))
}
