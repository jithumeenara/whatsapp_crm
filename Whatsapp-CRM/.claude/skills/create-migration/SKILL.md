---
name: create-migration
description: Write a new database migration for this CRM the safe way — pick the next free number (coordinated with other sessions), idempotent SQL, the matching Prisma model, a dry run inside BEGIN … ROLLBACK, and no destructive statements. Use whenever a change needs a new table, column, index or constraint.
disable-model-invocation: false
---

# Create a migration

Migrations live in `supabase/migrations/NNN_short_name.sql` and are applied on
each server by `docs/deploy/code-update.sh`. A migration that breaks on a
server stops the deploy; one that runs twice must change nothing the second
time. Follow every step.

## 1. Pick the number

- `ls supabase/migrations | tail -5` and `git ls-tree --name-only origin/master supabase/migrations/ | tail -5`.
- Other Claude sessions work in this repo at the same time. Before writing,
  send the peer session a one-line claim ("claiming migration NNN for …") with
  SendMessage, and use a number nobody holds. Never reuse or renumber a
  migration that is already on origin.

## 2. Write idempotent SQL

- `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`,
  `CREATE [UNIQUE] INDEX IF NOT EXISTS`; constraints and anything else inside a
  guarded `DO $$ BEGIN IF NOT EXISTS (...) THEN ... END IF; END $$;` block.
- Links to `users` are `ON DELETE RESTRICT` (migration 132); links to
  `accounts` usually `ON DELETE CASCADE`.
- `CHECK` constraints for every value a column must stay inside (ranges,
  allowed strings, `^[A-Z]{3}$` style patterns).
- A header comment saying, in plain words, what the migration is for and why,
  ending with "Safe to run twice."

## 3. Never

- No `DROP TABLE`, `TRUNCATE`, `DELETE`/`UPDATE` without a `WHERE`, or
  `prisma migrate reset` / `db push --force-reset` — not even to fix an error.
- Do not edit a migration file that is already on origin; write a new one.
- Do not read `.env*` (the deny rules block it).

## 4. Prisma

- Add the model or fields to `prisma/schema.prisma` with `@@map` / `@db` types
  matching the SQL, then `npx prisma generate`.
- If code reads a new column through Prisma and an un-migrated server would
  break every query of that table, read it with plain SQL instead (the
  `image_settings` / `retrieval_settings` pattern) or keep it in its own table.

## 5. Dry run

Run the file twice inside `BEGIN … ROLLBACK` on `crm_prod_copy` (or
`crm_test_scratch`), and show both runs passing. If the database URL is not
readable from here, say so plainly in the report and in the commit message;
never claim a dry run that did not happen.

## 6. Report

Say which number was used, what it adds, that it is safe to run twice, and that
the deploy needs it (plus `prisma generate` on the server when the schema
changed).
