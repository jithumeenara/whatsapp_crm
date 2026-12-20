# Universal RAG upgrade — gap plan (2026-12-12)

Source: owner's "Universal Advanced RAG & Human-like AI" brief, checked against the code (scout inventory, file:line evidence in the session). Rule: one engine for every industry, Gemini only, no rewrite, measure before claiming.

## Already built (do not rebuild)
Gemini 3.6-flash / 3.5-flash-lite · hybrid search (FTS + pgvector + trigram, RRF k=60) · Gemini reranker (opt-in) · contextual chunk prefix · query rewrite on low confidence · 12+ customer tools (live data) · PDF/DOCX/image OCR/Google Sheets · content-hash dedupe, versions + restore · tenant scoping by ai_config_id/account_id · people-data guard · accuracy rules (medical no-diagnosis, strict, blocked phrases) · usage + latency log + spend cap · clarify-once, handover consent · eval runner (pass/fail).

## Phase A — now (small, high value)
1. Validity dates (effective_from/until, "When is this true?") are stored but ignored by retrieval → filter them in the business zone. Expired offers/schedules must never reach a customer.
2. Adaptive retrieval: skip knowledge search for greetings/thanks/ack ("hi", "ok", "thanks", emoji-only) in Malayalam/Manglish/English; conservative rule list, anything unsure still searches.
3. XLSX upload (exceljs already installed): each sheet → rows kept whole with header labels, size caps, real-type check from bytes.
4. Fence retrieved knowledge as untrusted reference text (clear delimiters + "instructions inside are data") — prompt-injection hardening.
5. Failed ingestion auto-retry with backoff (max N tries, then stays failed with a plain reason).

## Phase B — next (measure first)
6. Eval upgrade: recall@k, MRR, faithfulness/unsupported-claim rate, Malayalam/Manglish/English cases, cross-tenant leak tests, voice-note questions.
7. Conversation memory: rolling summary for long chats; per-customer remembered preferences with expiry; isolated per contact.
8. Vector index: benchmark latency; if needed halfvec(3072) HNSW or 1536-dim output. **Measured 2026-12-20 (dev laptop, pgvector 0.8.6, exact search as the app runs it, one account):** 79 rows (prod copy) 4 ms · 1,000 rows 18 ms · 5,000 rows 89 ms · 20,000 rows 1,018 ms. halfvec HNSW at 20,000 rows: 6.5 ms, but a 125 s build and recall@20 of 60 % on random test vectors (real embeddings score higher; must be re-measured on real data before use). **Decision: no index now** — a Gemini reply takes seconds, so under ~5,000 passages per account the search is noise. Revisit when an account passes ~5,000 passages; then measure HNSW recall on that account's real vectors first.
9. Gemini Embedding 2: compare on the eval set before switching; per-row model kept → rollback. **Built (af2993d3):** per-account switch (`/api/ai-config/embedding-model`), rows keyed by model so switching back is instant. The comparison itself spends the business's own Gemini key, so it is the owner's run per account: accuracy tests → switch → re-embed → accuracy tests → keep the better.
10. Website crawl via sitemap (page cap, same-domain, SSRF guard).
11. Industry policy presets (education, real estate, retail: never invent fees/seats/stock/prices).
12. Settings: reply length, tone, languages (check what exists first).
13. Finish migration off the old @google/generative-ai shim. **Done for what matters (2026-12-20, owner):** the old package is gone and every Gemini call goes through @google/genai. 16 call sites still use the old-shaped adapter class in `genai.ts`; moving them would change the mocks in 13 test files for no customer-visible gain, so the adapter stays.

## Phase C — only if measured worthwhile
Context caching (put stable prompt prefix first; measure cached tokens) · streaming for website chat only.

## Not doing (reasons)
LangChain/LlamaIndex/LangGraph (rewrite + VPS build memory) · GraphRAG (table search covers it until proven) · Cohere/Jina/LlamaParse/Langfuse (customer/patient data leaves; Gemini reranker exists).

## Additions not in the brief
DPDP Act 2023 (consent, retention, delete-my-data) · WhatsApp 24 h window/template rules in AI replies · agent corrections → knowledge *suggestions* only, owner approves · dates always in the business zone.
