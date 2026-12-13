import { prisma } from '@/lib/db'
import { onceSchemaPatch } from '@/lib/db/schema-patch'

/**
 * The columns migration 113 adds, applied once per process in case the
 * migration has not been run.
 *
 * Called at start-up from server.ts as well as from the routes that use
 * them: every `dataRecord` query names `source` now, so on a database
 * without it the whole Data Store — and the assistant's registrations —
 * would fail, not just the new screens. Nullable additions and indexes
 * only; nothing is rewritten.
 */
export function ensureDataStoreColumns(): Promise<void> {
  return onceSchemaPatch('data_store_tracking', async () => {
    await prisma.$executeRawUnsafe('ALTER TABLE data_records ADD COLUMN IF NOT EXISTS source TEXT')
    await prisma.$executeRawUnsafe('ALTER TABLE data_tables ADD COLUMN IF NOT EXISTS alert_config JSONB')
    await prisma.$executeRawUnsafe('ALTER TABLE data_tables ADD COLUMN IF NOT EXISTS form_config JSONB')
    await prisma.$executeRawUnsafe('ALTER TABLE data_tables ADD COLUMN IF NOT EXISTS form_token TEXT')
    // Migration 115: how the assistant searches the table.
    await prisma.$executeRawUnsafe('ALTER TABLE data_tables ADD COLUMN IF NOT EXISTS ai_search JSONB')
    await prisma.$executeRawUnsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS data_tables_form_token_key ON data_tables (form_token)',
    )
    await prisma.$executeRawUnsafe(
      'CREATE INDEX IF NOT EXISTS data_records_table_created_idx ON data_records (table_id, created_at DESC)',
    )
    await prisma.$executeRawUnsafe(
      'CREATE INDEX IF NOT EXISTS data_records_table_contact_idx ON data_records (table_id, contact_id)',
    )
    // Migration 149: several people in one form submission.
    await prisma.$executeRawUnsafe('ALTER TABLE data_records ADD COLUMN IF NOT EXISTS batch_id uuid')
    await prisma.$executeRawUnsafe('ALTER TABLE data_records ADD COLUMN IF NOT EXISTS batch_index smallint')
    await prisma.$executeRawUnsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS data_records_batch_key ON data_records (table_id, batch_id, batch_index) WHERE batch_id IS NOT NULL',
    )
    // Migration 151: the reference a person quotes for their submission.
    await prisma.$executeRawUnsafe('ALTER TABLE data_records ADD COLUMN IF NOT EXISTS public_ref text')
    await prisma.$executeRawUnsafe(
      'CREATE INDEX IF NOT EXISTS data_records_public_ref_idx ON data_records (table_id, public_ref) WHERE public_ref IS NOT NULL',
    )
    // Migration 223: the form language the person used.
    await prisma.$executeRawUnsafe('ALTER TABLE data_records ADD COLUMN IF NOT EXISTS form_lang varchar(8)')
  })
}
