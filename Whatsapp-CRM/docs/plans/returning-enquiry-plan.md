# Returning enquiry — plan (approved 2026-12-07, "Full build")

## The problem (seen live on ACSTI and the Hospital)

A contact whose leads are all **closed** (won, lost or closed) sends a new
question — "December next training?", "Monday ortho undo?". The AI answers,
but **no lead appears**. Only a call-back request or "talk to a person"
opens a new one. Repeat customers — the most valuable — go unseen.

Why, in code:
- `src/lib/leads/auto-create.ts` skips any contact that has any lead.
- `src/lib/leads/ai-detect.ts` reads the newest lead; if it is not `new`
  (closed counts) it stops with `skipped_existing_lead`.
- Same file: a contact once rejected ("not an enquiry") is never read again.
- Same file: a conversation with any assigned agent is never read again,
  even when that agent's lead was closed months ago.

## What changes (any business, any channel)

1. **Returning detection** (`ai-detect.ts`). When every lead of the contact
   is closed, the AI reads **only the messages after the newest close**. If
   it is a real enquiry, a new lead is written the usual way: suggest mode →
   Suggested tab, create mode → New pool. Its reason starts with
   "Returning customer — earlier Won / Lost / Closed (date)". The old lead
   is never reopened, so won/lost figures do not move.
2. **Grace period.** Messages within **3 days** of the close ("thanks",
   "ok, received") are not read for a new lead.
3. **Rejection expires.** A rejected suggestion blocks the contact for
   **30 days**, not forever.
4. **Stale assignment.** An assigned agent on the conversation no longer
   blocks detection when the contact's leads are all closed.
5. **"Returning" badge.** `/api/leads` marks a lead `returning` when the
   same contact has an earlier closed lead (computed, no new column — also
   true for leads that already exist). The Leads list shows a small
   "Returning" badge, with the earlier outcome in its tooltip.
6. **Call-back lead source bug** (`customer-tools.ts` schedule_callback):
   the new lead used `source: 'whatsapp'` on every channel and dropped the
   number and ad. It now uses the conversation's channel and `leadOrigin()`.

Not changed: auto lead creation stays "brand-new contact only" (a returning
contact goes through the AI, so a "thanks" never becomes a lead). Lead AI
agent (`src/lib/lead-agent/**`, peer session) is untouched; its "make it a
lead" covers contacts with no lead at all, this covers all-closed.

## Order (test first for each)

1. Pure helper `returningState(leads, now)` + tests (closed / open / grace).
2. Wire into `detectLead`: message window after close, min 1 customer
   message, 30-day rejection, assignment rule, reason prefix. Tests with
   mocked prisma.
3. Call-back source fix + test.
4. `/api/leads` `returning` flag + Leads list badge; browser check at 360px.
5. tsc, full suite, crm-ui-review on the changed screen, security review,
   push on the owner's word, deploy, live check with the Jithu chat.

No migration.
