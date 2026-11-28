/**
 * What happens to a brand-new comment after it is saved: the opt-in AI
 * read first (so rules can use its intent / sentiment), then the
 * moderation rules. Fire-and-forget from saveIncomingComment; never throws.
 *
 * Kept light on purpose: one small query decides whether there is anything
 * to do, and only then are the AI and rules modules loaded — a workspace
 * with neither switched on pays nothing on its webhook path.
 */
import { prisma } from '@/lib/db'

export async function afterNewComment(accountId: string, commentId: string): Promise<void> {
  try {
    const rows = await prisma.$queryRaw<Array<{ ai: boolean | null; rules: boolean | null }>>`
      SELECT (SELECT ai_read FROM comment_settings WHERE account_id = ${accountId}::uuid) AS ai,
             EXISTS (SELECT 1 FROM comment_rules WHERE account_id = ${accountId}::uuid AND enabled = true) AS rules`
    const want = rows[0]
    if (want?.ai !== true && want?.rules !== true) return
    if (want.ai === true) {
      const { readComment } = await import('@/lib/meta/comment-ai')
      await readComment(accountId, commentId)
    }
    if (want.rules === true) {
      const { runCommentRules } = await import('@/lib/meta/comment-rules')
      await runCommentRules(accountId, commentId)
    }
  } catch (err) {
    // No migration 184 yet, or a passing database error: nothing to do.
    console.warn('[comment-pipeline]', err instanceof Error ? err.message : err)
  }
}
