// A model sometimes adds a bracketed aside to itself, on its own line:
// "(Note: ACSTI provides training for personnel…)" (ACSTI live 2026-12-29).
// Nobody wrote it for the customer — it is the model explaining its own
// answer, often in another language — so the whole line is taken out.
//
// Only a line that is one bracketed "(Note…)", "(NB…)" or "(Translation…)",
// maybe in italics (never "(Disclaimer…)": a business may ask for one): a note inside a sentence, a plain
// "Note:" line, a line with more after the bracket and other bracketed
// lines stay. An aside the business wrote itself (in its instructions,
// knowledge or a look-up) stays too. A reply is never emptied.
const ASIDE_LINE = /^[*_]?\((?:(?:note|nb|translation)\b|n\.b\.)[^()\n]*\)[.!]?[*_]?[.!]?$/i

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

export function dropAsideNotes(text: string, material = ''): string {
  const lines = text.split(/\r?\n/)
  let known: string | null = null
  const isAside = (line: string) => {
    // Spaces trimmed first: no regex runs over a long run of them.
    const bare = line.trim()
    if (!ASIDE_LINE.test(bare)) return false
    const inner = squash(bare.replace(/^[*_]?\(/, '').replace(/\)[.!]?[*_]?[.!]?$/, ''))
    known ??= squash(material)
    return !(inner && known.includes(inner))
  }
  const kept = lines.filter((line) => !isAside(line))
  if (kept.length === lines.length) return text
  const out = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out ? out : text
}
