/**
 * Step 7d-2: the amount for a payment link Lead AI suggests. Never from the
 * model: only the business's own catalog price, or an amount written in its
 * customer-safe knowledge next to the thing the customer wants to pay for.
 * More than one possible amount, or none, means no link is suggested; staff
 * always see the source and may change the amount before sending.
 */
export interface AmountFound {
  amount: number
  /** The catalog product, or the knowledge entry, it was read from. */
  label: string
  source: 'catalog' | 'knowledge'
  /** Knowledge: the line the amount was read from, so staff can check it. */
  line?: string
}

/** Words that say nothing about WHICH thing is paid for. */
const GENERIC = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'my', 'your', 'our', 'with', 'per', 'is', 'it', 'this', 'that',
  'fee', 'fees', 'price', 'prices', 'cost', 'costs', 'amount', 'payment', 'pay', 'paying', 'charge', 'charges', 'total', 'rate', 'rates',
])

/** Lowercase words; Malayalam and other scripts keep their vowel signs (\p{M}). */
function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean)
}

/** The words of the item that identify it: every word that is not generic, short words and numbers included ("Class 10", "MA", "Plan B"). */
export function itemWords(item: string): string[] {
  const words = [...new Set(wordsOf(item).filter((w) => !GENERIC.has(w)))]
  // Every word is checked against the price list; an item too long to check whole is not used at all.
  return words.length > MAX_ITEM_WORDS ? [] : words
}
const MAX_ITEM_WORDS = 8

/** Every item word is a word of the text, or its plural ("course" / "courses"; never "ent" for "entrance"). */
const hasAll = (text: string, words: string[]) => {
  const t = new Set(wordsOf(text))
  return words.every((w) => t.has(w) || t.has(`${w}s`) || t.has(`${w}es`))
}

const MONEY = /(?:₹|\brs\.?|\binr)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:\/-|rupees\b|rs\b|inr\b|രൂപ)/gi
const MAX_AMOUNT = 10_000_000

/**
 * A line whose amount cannot be read as one plain price: lakh / crore / k, a range of money, a discount, a
 * starting price, or tax on top. Such a line makes the whole lookup unsure, never a guess.
 */
const CUR = String.raw`(?:₹|\brs\.?|\binr)`
const UNSURE = new RegExp([
  String.raw`\b(?:lakhs?|lacs?|crores?)\b`,
  String.raw`${CUR}\s*[\d,.]+\s*(?:k|l|cr)\b`,
  String.raw`${CUR}\s*[\d,.]+\s*(?:-|–|—|to)\s*${CUR}?\s*\d`,
  String.raw`\d[\d,.]*\s*(?:-|–|—|to)\s*[\d,.]+\s*(?:\/-|rupees\b|rs\b|inr\b|രൂപ)`,
  String.raw`\b(?:off|discount|discounted|cashback|save|onwards|starting|from|upto|up to|minimum|min|above|below|over|under|free|was|earlier|old|deposit|advance|refundable|fine|penalty)\b`,
  String.raw`\+\s*(?:gst|tax|taxes|extra)`,
  String.raw`\b(?:gst|excl|exclusive|plus tax)\b`,
].join('|'), 'i')

/** Rupee amounts written in a piece of text, in order. */
export function amountsIn(text: string): number[] {
  const out: number[] = []
  for (const m of text.matchAll(MONEY)) {
    const n = Number((m[1] ?? m[2] ?? '').replace(/,/g, ''))
    if (Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT) out.push(n)
  }
  return out
}

type CatalogProduct = { name: string; price: unknown; currency: string | null; availability: string | null }

/** The catalog has a product named like the item (priced or not, in stock or not). Then the catalog decides, never knowledge. */
export function catalogNamesItem(item: string, products: CatalogProduct[]): boolean {
  const words = itemWords(item)
  return words.length > 0 && products.some((p) => hasAll(p.name, words))
}

export function amountFromCatalog(item: string, products: CatalogProduct[]): AmountFound | null {
  const words = itemWords(item)
  if (words.length === 0) return null
  const named = products.filter((p) => hasAll(p.name, words))
  // Exactly one product of that name, and it can be sold now in rupees.
  if (named.length !== 1) return null
  const p = named[0]
  const price = Number(p.price)
  const usable = p.price !== null && p.price !== undefined && Number.isFinite(price) && price > 0 && price <= MAX_AMOUNT
    && (!p.currency || p.currency.toUpperCase() === 'INR')
    && (p.availability ?? 'in stock').toLowerCase() === 'in stock'
  return usable ? { amount: price, label: p.name.slice(0, 120), source: 'catalog' } : null
}

export function amountFromKnowledge(
  item: string,
  documents: Array<{ title: string; content: string }>,
  qaPairs: Array<{ question: string; answer: string }>,
): AmountFound | null {
  const words = itemWords(item)
  if (words.length === 0) return null
  const found = new Map<number, { label: string; line: string }>()
  let unsure = false
  const read = (matchText: string, amountText: string, label: string) => {
    if (!hasAll(matchText, words)) return
    const amounts = amountsIn(amountText)
    if (amounts.length > 0 && (UNSURE.test(amountText) || UNSURE.test(matchText))) unsure = true
    const line = amountText.replace(/\s+/g, ' ').trim().slice(0, 160)
    for (const n of amounts) if (!found.has(n)) found.set(n, { label, line })
  }
  for (const d of documents) {
    for (const line of d.content.split(/\r?\n/)) read(line, line, d.title)
  }
  for (const q of qaPairs) read(`${q.question} ${q.answer}`, q.answer, q.question)
  if (unsure || found.size !== 1) return null
  const [[amount, at]] = [...found.entries()]
  return { amount, label: at.label.slice(0, 120), source: 'knowledge', line: at.line }
}
