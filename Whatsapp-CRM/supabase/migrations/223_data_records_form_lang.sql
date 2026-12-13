-- 223: remember which form language a person used.
--
-- A public form can be read in up to four languages. The WhatsApp
-- confirmation is sent in the language the person used, so the row keeps its
-- code ("hi", "ta"…; the codes of src/lib/data-store/form-i18n.ts).
-- Null for every row that did not come from a public form, and for rows saved
-- before this. Nothing is rewritten. Safe to run twice.

ALTER TABLE data_records ADD COLUMN IF NOT EXISTS form_lang varchar(8);
