/**
 * Is the knowledge base too weak to answer this customer question? Uses the
 * same retrieval the customer AI uses (retrieveForMessage in
 * customer-pipeline) and the account's own confidence line. Loaded lazily so
 * the sweep's start-up never pulls the whole AI pipeline in. No next/server
 * imports in that graph.
 */
import { prisma } from '@/lib/db'

/** Used when the account has no confidence line of its own. */
export const FALLBACK_CONFIDENCE_LINE = 0.5

/** true = weak, false = fine, null = cannot tell (no AI set up, or retrieval failed): the caller then asks nobody. */
export async function knowledgeIsWeak(accountId: string, question: string): Promise<boolean | null> {
  try {
    const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: accountId } })
    if (!aiConfig || !aiConfig.knowledge_base_enabled) return null
    const { retrieveForMessage } = await import('@/lib/ai/customer-pipeline')
    const found = await retrieveForMessage({ aiConfig, accountId, customerMessage: question })
    if (found.qaPairs.length === 0 && found.documentChunks.length === 0) return true
    const line = typeof aiConfig.confidence_threshold === 'number' && aiConfig.confidence_threshold > 0 ? aiConfig.confidence_threshold : FALLBACK_CONFIDENCE_LINE
    return found.confidence < line
  } catch (err) {
    console.error('[lead-decisions] could not check the knowledge base:', err instanceof Error ? err.message : err)
    return null
  }
}
