/**
 * A small built-in sample for measuring search: a few invented knowledge
 * entries and questions about them in Malayalam script, Manglish (Malayalam
 * in English letters) and English.
 *
 * Industry-neutral on purpose: a shop, clinic or school can read it and see
 * the point, and nothing in it names a real business. It runs with no model
 * and no network (word search only), so it is free and can run in the test
 * suite; the account's own cases with an "expected source" measure the live
 * search by meaning the same way.
 */

import { selectRelevantContext, type KnowledgeDocument } from '../knowledge'
import { retrievalCase, summarizeRetrieval, type RetrievalSummary } from './retrieval-metrics'

export type SampleLanguage = 'malayalam' | 'manglish' | 'english'

export const SAMPLE_KNOWLEDGE: KnowledgeDocument[] = [
  { id: 'price', title: 'Price list', content: 'The standard package costs 1500 rupees. The premium package costs 2500 rupees. Prices include tax.' },
  { id: 'hours', title: 'Opening hours', content: 'We are open Monday to Saturday from 9 am to 6 pm. We are closed on Sunday.' },
  { id: 'location', title: 'Location', content: 'Our office is on Main Road near the bus stand. Parking is available behind the building.' },
  { id: 'refund', title: 'Refund policy', content: 'A cancelled order is refunded within 7 working days to the original payment method.' },
  { id: 'ml-fee', title: 'ഫീസ് വിവരങ്ങൾ', content: 'അടിസ്ഥാന പാക്കേജിന്റെ ഫീസ് 1500 രൂപയാണ്. പ്രീമിയം പാക്കേജിന്റെ ഫീസ് 2500 രൂപയാണ്.' },
  { id: 'ml-time', title: 'പ്രവർത്തന സമയം', content: 'തിങ്കൾ മുതൽ ശനി വരെ രാവിലെ 9 മുതൽ വൈകിട്ട് 6 വരെ ഞങ്ങൾ തുറന്നിരിക്കും. ഞായറാഴ്ച അവധിയാണ്.' },
]

/** `voice`: the question arrived as a voice note, so it is the transcript -- lower case, no punctuation, fillers. Same text path, no extra call. */
export type SampleCase = { question: string; expected_source: string; language: SampleLanguage; voice?: boolean }

export const SAMPLE_CASES: SampleCase[] = [
  { question: 'What does the premium package cost?', expected_source: 'Price list', language: 'english' },
  { question: 'When are you open on Saturday?', expected_source: 'Opening hours', language: 'english' },
  { question: 'Where is your office, is there parking?', expected_source: 'Location', language: 'english' },
  { question: 'How long does a refund take after I cancel?', expected_source: 'Refund policy', language: 'english' },
  { question: 'premium package fees ethra aanu?', expected_source: 'Price list', language: 'manglish' },
  { question: 'sunday office thurakkumo? opening time enthaanu', expected_source: 'Opening hours', language: 'manglish' },
  { question: 'parking undo, office evideya?', expected_source: 'Location', language: 'manglish' },
  { question: 'പ്രീമിയം പാക്കേജിന്റെ ഫീസ് എത്രയാണ്?', expected_source: 'ഫീസ് വിവരങ്ങൾ', language: 'malayalam' },
  { question: 'ഞായറാഴ്ച തുറന്നിരിക്കുമോ? പ്രവർത്തന സമയം എപ്പോഴാണ്?', expected_source: 'പ്രവർത്തന സമയം', language: 'malayalam' },
  { question: 'hi um what is the price of the premium package', expected_source: 'Price list', language: 'english', voice: true },
  { question: 'ayyo sunday office thurakkumo opening time ariyaan aanu', expected_source: 'Opening hours', language: 'manglish', voice: true },
  { question: 'അതേ പ്രീമിയം പാക്കേജിന്റെ ഫീസ് എത്രയാണ് ഒന്ന് പറയാമോ', expected_source: 'ഫീസ് വിവരങ്ങൾ', language: 'malayalam', voice: true },
]

/** Titles in the order the search returned them -- what a run records as sources used. */
async function searchTitles(question: string): Promise<string[]> {
  const ctx = await selectRelevantContext(question, [], SAMPLE_KNOWLEDGE, { maxDocChunks: 5, cacheKey: 'eval-sample' })
  return [...new Set(ctx.documentChunks.map((d) => d.title))]
}

export async function runRetrievalSample(): Promise<{
  total: RetrievalSummary
  byLanguage: Record<SampleLanguage, RetrievalSummary>
  voice: RetrievalSummary
}> {
  const rows = await Promise.all(
    SAMPLE_CASES.map(async (c) => ({ language: c.language, voice: Boolean(c.voice), ...retrievalCase(c.expected_source, await searchTitles(c.question)) })),
  )
  const by = (lang: SampleLanguage) => summarizeRetrieval(rows.filter((r) => r.language === lang))
  return {
    total: summarizeRetrieval(rows),
    voice: summarizeRetrieval(rows.filter((r) => r.voice)),
    byLanguage: { malayalam: by('malayalam'), manglish: by('manglish'), english: by('english') },
  }
}
