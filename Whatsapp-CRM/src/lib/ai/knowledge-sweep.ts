/**
 * Re-fetches knowledge entries that have a live source behind them, so a
 * page edited on the business's own site — or a row changed in a shared
 * Google Sheet — eventually reaches the bot without anyone clicking
 * Re-sync.
 *
 * Runs from the same in-process interval server.ts already uses for
 * scheduled messages and broadcasts (no external cron required), plus an
 * HTTP trigger for deployments that prefer to drive it that way.
 *
 * Deliberately conservative: a bounded number of entries per pass, and a
 * failure keeps the previously-fetched copy rather than blanking the
 * entry — a site being down today should not erase knowledge that
 * answered questions yesterday.
 *
 * Embeddings are NOT regenerated here. A re-fetch marks the entry
 * 'pending', and the account's next Train run re-embeds it. Doing an
 * unbounded number of embedding calls from a background timer, against
 * the account's own metered API key, is not something to start without
 * being asked.
 *
 * ── Why the three kinds are treated differently ─────────────────────
 *
 * A website entry is a page someone grabbed once; keeping it current is
 * a nice-to-have, and it is gated behind the account's own "Auto-sync
 * website" switch.
 *
 * A Google Sheet and a connected Data Store table are not that.
 * Connecting one *is* the request for it to stay current — that is the
 * entire reason to point at it instead of pasting its contents in — so
 * both sync without a separate switch, and on a shorter clock.
 *
 * The table case was missing entirely until a live transcript exposed
 * it: the account's Training table held one programme, the assistant
 * described several, and the knowledge entry behind it was a snapshot
 * taken on the day it was connected and never read again. Someone
 * editing the table in the CRM had no way to know the assistant was
 * still quoting the old version.
 */

import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { withJobAudit } from '@/lib/audit/actors'
import { fetchPageText } from './web-extract'
import { fetchSheetForAccount, serializeSheet } from './google-sheet'
import { serializeDataTable } from './data-store-source'
import { serializeChatbot } from './chatbot-source'
import { saveSheetSync, summarizeTextChange } from './sheet-rows'
import { invalidateKnowledge } from './knowledge-store'
import { geminiCredentials } from './providers/registry'
import { claimRetry, clearRetry, failedItemReady, failureMessage, loadRetryRows, nextAfterFailure, saveFailure } from './sync-retry'

const WEBSITE_RESYNC_AFTER_MS = 24 * 60 * 60 * 1000
/** Sheets are cheap to read and are edited far more often than a
 *  website. The sweep itself only runs hourly, so this effectively means
 *  "every pass". */
const SHEET_RESYNC_AFTER_MS = 55 * 60 * 1000
/** A connected Data Store table, same clock as a sheet: it is a live
 *  source in the same way, and re-reading it costs one local query. */
const TABLE_RESYNC_AFTER_MS = 55 * 60 * 1000
/** Entries re-read per hourly pass, all accounts together. */
const MAX_PER_PASS = 60
/** No one account may take more than this per pass, so a big backlog in
 *  one business never delays every other business's sheets. */
const MAX_PER_ACCOUNT = 10
/** Oldest-first candidates looked at before the per-account cap. */
const CANDIDATES = 400

/** Oldest first, at most `perKey` per key, at most `total` overall. */
export function fairPick<T>(rows: readonly T[], keyOf: (row: T) => string, perKey: number, total: number): T[] {
  const taken = new Map<string, number>()
  const out: T[] = []
  for (const row of rows) {
    if (out.length >= total) break
    const k = keyOf(row)
    const n = taken.get(k) ?? 0
    if (n >= perKey) continue
    taken.set(k, n + 1)
    out.push(row)
  }
  return out
}

export interface KnowledgeSweepResult {
  checked: number
  resynced: number
  failed: number
  unchanged: number
}

export async function sweepWebsiteKnowledge(): Promise<KnowledgeSweepResult> {
  // One audit summary per run that changed something; a failure if it threw.
  return withJobAudit('website-knowledge', () => sweepWebsiteKnowledgeRun(), (r) => r.resynced)
}

/**
 * Only the entries whose source could not be read and whose retry time has
 * come (sync-retry.ts: 10 minutes, 1 hour, 6 hours, then stop). Runs every
 * ten minutes beside the training timer, because the hourly sweep alone
 * could not honour a ten-minute wait.
 */
export async function retryFailedKnowledge(): Promise<KnowledgeSweepResult> {
  return withJobAudit('website-knowledge-retry', () => sweepWebsiteKnowledgeRun({ onlyFailed: true }), (r) => r.resynced)
}

/** A failed entry is retried whatever its normal cadence; the readiness check decides when. */
const FAILED_RETRY_CLAUSE: Prisma.AiKnowledgeItemWhereInput = {
  status: 'failed',
  OR: [
    { kind: { in: ['sheet', 'chatbot', 'database'] } },
    { kind: 'website', ai_config: { auto_sync_website: true }, NOT: { source_url: { endsWith: '.pdf', mode: 'insensitive' as const } } },
  ],
}

async function sweepWebsiteKnowledgeRun(opts: { onlyFailed?: boolean } = {}): Promise<KnowledgeSweepResult> {
  const result: KnowledgeSweepResult = { checked: 0, resynced: 0, failed: 0, unchanged: 0 }

  const normallyDue: Prisma.AiKnowledgeItemWhereInput[] = [
        {
          kind: 'website',
          ai_config: { auto_sync_website: true },
          // A linked PDF is excluded from the scheduled re-sync, and
          // only from the scheduled one — Re-sync now still works on it.
          //
          // Two reasons, both about a scan. Reading one costs a real
          // Gemini call over every page, and doing that nightly to a
          // government Act that was last amended in 1969 is money spent
          // on nothing. And OCR is a reading rather than a copy, so two
          // runs can differ in a character or two — which would mark the
          // entry changed, send it back to Not trained and re-embed the
          // whole thing, every single night.
          NOT: { source_url: { endsWith: '.pdf', mode: 'insensitive' } },
          OR: [
            { last_synced_at: null },
            { last_synced_at: { lt: new Date(Date.now() - WEBSITE_RESYNC_AFTER_MS) } },
          ],
        },
        {
          kind: 'sheet',
          OR: [
            { last_synced_at: null },
            { last_synced_at: { lt: new Date(Date.now() - SHEET_RESYNC_AFTER_MS) } },
          ],
        },
        {
          // A connected chatbot, on the same cadence as a Data Store
          // table and for the same reason: somebody edits the location
          // bot in the builder and expects the assistant to start
          // saying the new address, not the one from the day it was
          // connected. Cheap — it reads rows this app already owns.
          kind: 'chatbot',
          OR: [
            { last_synced_at: null },
            { last_synced_at: { lt: new Date(Date.now() - TABLE_RESYNC_AFTER_MS) } },
          ],
        },
        {
          // A Data Store table connected as knowledge. These were being
          // re-read only when somebody clicked Re-sync, so a table
          // edited in the CRM kept answering from whatever it held on
          // the day it was connected. The account sees the new row in
          // the Data Store and the assistant quotes the old one, with
          // nothing anywhere explaining the difference.
          kind: 'database',
          OR: [
            { last_synced_at: null },
            { last_synced_at: { lt: new Date(Date.now() - TABLE_RESYNC_AFTER_MS) } },
          ],
        },
  ]

  const candidates = await prisma.aiKnowledgeItem.findMany({
    where: {
      status: { not: 'disabled' },
      OR: opts.onlyFailed ? [FAILED_RETRY_CLAUSE] : [...normallyDue, FAILED_RETRY_CLAUSE],
    },
    orderBy: { last_synced_at: { sort: 'asc', nulls: 'first' } },
    take: CANDIDATES,
    select: {
      id: true,
      status: true,
      last_synced_at: true,
      kind: true,
      source_url: true,
      source_ref: true,
      account_id: true,
      ai_config_id: true,
      content: true,
      description: true,
    },
  })

  // A failed entry is read again only when its retry time has come.
  const now = new Date()
  const failedIds = candidates.filter((c) => c.status === 'failed').map((c) => c.id)
  const retryRows = await loadRetryRows(failedIds)
  const due = candidates.filter((c) => c.status !== 'failed' || failedItemReady(c, retryRows.get(c.id), now))

  const picked = fairPick(due, (r) => r.account_id, MAX_PER_ACCOUNT, MAX_PER_PASS)
  result.checked = picked.length

  for (const item of picked) {
    // A failed entry may be on the other runner's list too (hourly sweep and ten-minute retry):
    // whoever claims it first fetches it, the other leaves it.
    if (item.status === 'failed' && !(await claimRetry(item, retryRows.get(item.id), now))) {
      result.checked--
      continue
    }
    try {
      let fresh: string
      /** What changed, for a sheet (rows) or a website (characters). */
      let summary: string | null = null
      if (item.kind === 'database') {
        if (!item.source_ref) continue
        // Re-serialised with whatever purpose the entry carries now, so
        // editing the purpose and waiting is the same as re-syncing.
        fresh = (await serializeDataTable(item.account_id, item.source_ref, item.description)).text
      } else if (item.kind === 'chatbot') {
        if (!item.source_ref) continue
        fresh = (await serializeChatbot(item.account_id, item.source_ref, item.description)).text
      } else if (item.kind === 'sheet') {
        if (!item.source_url) continue
        const sheet = await fetchSheetForAccount(item.source_url, item.account_id)
        fresh = serializeSheet(sheet, item.description)
        // Rows are kept for exact search and compared with the last read.
        // A server whose database has not run migration 215 yet still syncs
        // the text; only the stored rows and the change summary wait.
        summary = (
          await saveSheetSync({ accountId: item.account_id, itemId: item.id, sheet }).catch((err) => {
            console.warn('[knowledge-sweep] sheet rows not stored:', err instanceof Error ? err.message : err)
            return { summary: null }
          })
        ).summary
      } else {
        if (!item.source_url) continue
        const aiRow = await prisma.aiConfig.findUnique({
          where: { id: item.ai_config_id },
          select: { provider_keys: true },
        })
        const gemini = aiRow ? geminiCredentials(aiRow) : { apiKey: null, model: null }
        fresh = (
          await fetchPageText(item.source_url, {
            geminiApiKey: gemini.apiKey,
            model: gemini.model,
            accountId: item.account_id,
          })
        ).text
        summary = summarizeTextChange(item.content, fresh)
      }

      if (fresh === item.content) {
        // Nothing changed — record that it was checked and leave the
        // status alone, so an already-trained entry stays trained rather
        // than being needlessly re-embedded on the account's own key.
        // A failed entry whose source reads fine again goes back to
        // pending (the training run turns it green), not left on "failed"
        // with no error.
        await prisma.aiKnowledgeItem.update({
          where: { id: item.id },
          data: { last_synced_at: new Date(), last_error: null, ...(item.status === 'failed' ? { status: 'pending' } : {}) },
        })
        if (item.status === 'failed') await clearRetry(item.id)
        result.unchanged++
        continue
      }

      await prisma.aiKnowledgeItem.update({
        where: { id: item.id },
        data: {
          content: fresh,
          last_synced_at: new Date(),
          status: 'pending',
          last_error: null,
          ...(item.kind === 'sheet' || item.kind === 'website'
            ? { last_change: { at: new Date().toISOString(), summary: summary ?? 'Content changed.' } }
            : {}),
        },
      })
      if (item.status === 'failed') await clearRetry(item.id)
      // Content actually changed, so the copy the reply path is holding
      // is now wrong rather than merely old.
      invalidateKnowledge(item.ai_config_id)
      result.resynced++
    } catch (err) {
      // The previous content stays. A sheet that was un-shared, or a
      // site that is down, shows as failed on the Training tab with the
      // reason on the row — visible, and not destructive. It is tried
      // again on its own a few times (sync-retry.ts), then stays failed.
      const before = retryRows.get(item.id)
      const next = nextAfterFailure(item.status === 'failed' ? (before?.attempts ?? 0) : 0, new Date())
      await prisma.aiKnowledgeItem.update({
        where: { id: item.id },
        data: {
          status: 'failed',
          last_error: failureMessage(err instanceof Error ? err.message : 'Re-sync failed.', next.attempts, next.nextRetryAt === null),
          last_synced_at: new Date(),
        },
      })
      await saveFailure(item, next.attempts, next.nextRetryAt)
      result.failed++
    }
  }

  return result
}
