# Pending build plan — everything decided and not yet built (owner 2026-12-12)

Owner: "implement every pending item except: AI Boss, Google Maps, App guide Excel, AI Reports & Skills, Calling (Plivo/Vapi), and the manual VPS tasks (FLOWS observe removal, repo private, PLATFORM_ADMIN_EMAILS, audit R2/Zoho/secrets, ACSTI handover consent + template, Messenger App Review)."
Owner also asked for these by name, which approves changing the old tests that pin the current behaviour (items 4 and 5).

Rules for every item: AGENTS.md, test-first, security (Opus) and accuracy reviews run in parallel, push only at 0 errors, VPS commands after each push. Every item must work for any industry.

## Phase 0 — in flight
1. Lead AI 1b + 1c + review fixes: final re-review, then push.
2. Peer session 73/ee push: callback cancel/reschedule tool, ai-detect lock, Returning badge, Telegram test message. Then switch on the notifyMember calls for callbacks.
3. RAG phase A (rag-upgrade-plan.md): A1–A4 committed, A5 ingestion retry in progress. Review, then push.

## Phase 1 — small, high-risk fixes
4. Lead PATCH status validated against the allowed statuses (route.ts:311). Owner approved changing patch-ownership.test.ts:96.
5. Dashboard aggregation moved into SQL for large accounts (oct-2026 audit). Owner approved changing the queries test. Browser check of the dashboard.
6. Remove `@google/generative-ai` from package.json (no src imports left).
7. Upload hardening: re-encode images (sharp, if the VPS build memory allows; otherwise a pure-JS fallback, decided by measuring) and a per-minute upload limit per user.
8. 1c leftovers: members list returns `telegram` status to admins only; alert cursor compared in SQL. Owner approved the test changes.
8b. Peer session 73's known gaps, in its own files: product_catalog uses word-start matching (the urology/neurology bug class); a closed lead's close time comes from status history, not updated_at; the Telegram "New link" race just after linking; autoCreateLead lock (needs an owner OK to change its test).
8c. Replace the loose `/^[0-9a-f-]{36}$/` id check with a real UUID check in the remaining 9 routes (admin-chat/actions/[id], contacts/[id]/channels, telegram/media/[messageId], …) — 404 not 500.
9. Lead AI owner reply gets two buttons, "Send" and "Send + save to knowledge". Save goes to the suggestions queue, never to usable knowledge directly.

## Phase 2 — alerts and forms
10. Every staff alert moves onto src/lib/alerts/format.ts: handover, new contact, Data Store, briefs, account warnings. Same content, better format, buttons only where needed.
11. Group form: admin can edit or filter a whole batch; WhatsApp confirmation sent in the submitter's language.
12. Registration: confirmation PDF made on the server, and lookup by reference number. Signed links, sheet-only, existing guards.

## Phase 3 — RAG phase B (rag-upgrade-plan.md)
13. Eval upgrade first: recall@k, MRR, faithfulness, ML/Manglish/EN cases, cross-tenant tests.
14. Conversation memory: rolling summary, plus per-contact preferences with expiry.
15. Vector index benchmark (halfvec HNSW or 1536 dims) and the Gemini Embedding 2 comparison.
16. Website crawl via sitemap; industry policy presets; reply length/tone/language settings.

## Phase 4 — WhatsApp coexistence
17. History and contacts sync, and message echoes from the Business App (embedded-signup / coexistence plan).

## Phase 5 — Lead AI steps 2–7 and the 1b extras (lead-ai-advanced-plan.md)
18. Explainable 0–100 score and going-cold warning.
19. Promise tracker.
20. Shadow mode.
21. "Money at risk" brief.
22. Learning: winner routing, timing, reply-time per customer.
23. Win-back, fake-lead filter, DPDP consent log, Malayalam voice notes, weekly "what I learned", booking + payment link.
24. 1b extras: duplicate merge, complaint ask, discount approval, big-lead call-now, holding message, decisions report, edit the draft inside the alert.

## Owner decisions still needed (ask when that phase starts)
- Reports §8: branch report, agent's own card download, whether to move Ads into Reports.
- Ads: Lead Ads scope and the CAPI dataset.

## Excluded by the owner (do not start)
AI Boss · Google Maps · App guide Excel · AI Reports & Skills · Calling (Plivo/Vapi) · manual VPS tasks listed above.
