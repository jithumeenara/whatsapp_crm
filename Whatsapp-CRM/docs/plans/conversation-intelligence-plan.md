# Conversation intelligence plan (draft for owner review, 2026-12-19)

Source: the owner's "Universal AI Conversation Intelligence & Lead Conversion Engine" brief, checked against the code (audit below) and against research on 2025–2026 practice (report: `E:/Whatsapp/Whatsapp-CRM/reports/AI sales assistant best practice.md`, notes beside it — not in git).

**Nothing in this plan is built yet. No code changes until the owner approves.**

## The one rule the research gives

Top models lose about 39% of their quality between a single question and a long chat (Laban et al., ICLR 2026), and every leading product (Intercom Fin, Salesforce Agentforce, Zendesk, Kore.ai) works the same way: **the model proposes, code decides**. Memory, permissions, timing, consent and the hot/cold ruling live in code and the database. The prompt only shapes the wording. No vendor has independent proof that AI raises conversion, so we measure our own: repeated-question rate, handoff completeness and enquiry-to-booking.

No LangChain, LlamaIndex or LangGraph. Plain TypeScript, PostgreSQL and the existing Gemini/multi-provider code.

## Audit: what already exists (built) vs what is missing (gap)

| Brief phase | Built today | Gap |
|---|---|---|
| 2 One engine for all businesses | One customer pipeline for every channel (`customer-pipeline.ts`, `auto-reply.ts`); company profile with category picker | The chatbot's AI step (`flows/engine.ts` ai_reply) builds its **own** prompt and drifts: the long-list rule was missing there (live Hospital bug 2026-12-14, fixed locally 5a692fa5) |
| 4 Business context | Company profile (category, about, services, hours, languages, policies, not offered, service area), Knowledge Base, accuracy rules, team hours, handover settings, catalog, Data Store tables | No per-industry playbook: what to find out, buying signals, conversion goal |
| 5 Industry playbooks | Nothing per industry; any business works through its own knowledge | Playbooks as data with ready presets for the 15 categories |
| 6 Conversation state | Only small states: name capture, registration draft, clarify tag, handover consent | No record of what the customer wants, what is known, what was asked, what was offered |
| 7 Memory | `customer-context.ts` (contact, tags, custom fields, lead, follow-ups, ad, other channels) + last N messages; lead summary for **staff** | AI has no facts list and no summary of older chat, so it can ask again or forget after N messages |
| 8 Lead qualification | Auto lead creation, AI tags by meaning, AI judgement (enquiry/topic/urgency; off → observe → act), lead score hot/warm/cold set by staff + decay | AI does not set temperature; no evidence quotes for "why hot" |
| 9 Next best action | 15 customer tools validated in code (book, callback, catalog, search records, my registrations…); Lead AI on the staff side | No explicit "next action" proposal per turn; no suggest-only mode |
| 10 RAG | Hybrid search, rerank, table search, grounding checks, validity dates, people-data guard, sources per reply | Fine; RAG phase B is WEBb's (items 14–16) |
| 11 Natural style | Small-talk handling, one clarifying question, long lists brief, voice replies, language rule | No answer-first + one-question rule; greeting not tied to a new session; no Manglish/Malayalam script tests |
| 12 Follow-ups | Broadcast follow-ups with STOP + caps, lead follow-ups, staff-wait sweep, idle close, CSAT | No AI follow-up tied to the last topic for unconverted enquiries (overlaps Lead AI phase 5) |
| 13 Handoff | Ask-first consent, hours, call-back, alerts on Telegram/WhatsApp/agents, promise detection, handoff note, budget handover, safety guard | Handoff note lacks a structured "requirement / known facts / next step"; no hard emergency rule for health tenants (check) |
| 14 Dashboard | Lead summary, AI Sources, Reports → AI & Automation, quality/CSAT | No intent / temperature / next action / "why" on the lead page |
| 15 Tests | AI eval (recall@k, MRR, faithfulness, ML/Manglish/EN sample, tenant scope) | No multi-turn scenario tests; no repeated-question rate |

Security/tenant isolation: every AI read is account-scoped today (customer-context rule 1, knowledge fence, people-data guard, safety guard). New tables follow the same rule and get the attack tests.

## Build stages (each: test first, every industry, ships OFF or "observe", reviews + attack tests before push)

**S1 — One prompt for both paths.** The chatbot's AI step uses the same rule blocks as the main assistant (grounding, long lists, accuracy, team hours, already-handed-over), so a fix in one place reaches both. Also find why the Hospital reply promised "a representative will contact you" unasked (needs the handover note from that chat).

**S2 — Conversation memory (highest impact).** New per-conversation record (account-scoped table, migration 229): what they want, facts they gave (each with the customer's own words as evidence, checked in code against the chat), questions already asked, items already shown, objections, open action. Updated after each turn by the cheap model with a fixed JSON shape, validated in code. The prompt gets an "already known — never ask again" block plus a short summary of older messages. After a draft, code checks whether it asks for something already known and regenerates once.

**S3 — Natural style.** Answer the question first, then at most one question. Greet only on a new session (hours since last message, business time zone; merges human-like plan part 2). Reply in the customer's script and register (Malayalam / Manglish / English). Test set built from real chats with numbers masked.

**S4 — Industry playbooks as settings.** Per-tenant JSON: goal, things to find out (order, skip if known), buying signals, conversion action (booking, visit, quotation, admission, order), tone, escalation, glossary. Ready presets for the 15 categories, editable in Settings → AI. One engine reads it; a new industry is a new preset, not new code.

**S5 — Qualification and temperature.** Enquiry / interested / qualified / hot / converted / not interested, each with the customer's words as evidence. Code sets a floor and ceiling (an FAQ-only chat is never hot). Runs in "observe" first (shown to staff, nothing changed), then may set the lead's score; every change logged. Lead page shows "why".

**S6 — Next best action.** The model proposes `{action, reason, evidence}` from the tenant's allowed list; code checks it is enabled, within hours and the 24-hour window, has the facts it needs, and is not a duplicate. Suggest-only first (staff see it), then act.

**S7 — Better handoff.** Handoff note gets the requirement, known facts, what was offered and the suggested next step. Health tenants: hard-coded emergency words (chest pain, breathing, bleeding, unconscious…) always escalate and give the emergency line, never collect lead details first.

**S8 — Follow-ups (with Lead AI phase 5).** Free in-window message tied to the last topic; outside it at most 1–2 spaced templates; stop on opt-out, block, Meta error 131049 or "not interested"; consent logged (DPDP duties start ~13 May 2027).

**S9 — Measure.** Multi-turn scenario suite per industry (Malayalam, Manglish, English, returning customer, changed requirement, two tenants side by side), repeated-question rate, handoff completeness, enquiry-to-booking in Reports.

## Overlap with plans already approved

- Human-like AI plan parts 2 (greetings) and 3 (calm reply, agent offer) fold into S3/S7; part 4 (voice) and part 5 (promise alerts) stay as they are.
- Lead AI phase 5 (items 18–24) overlaps S5/S8 — build once.
- WEBb owns RAG phase B and the Next.js upgrade; this plan does not touch package files until that lands.

## Dates found by the research (not code)

- Indian WhatsApp accounts must bill in INR by **31 Dec 2026**; non-INR accounts stop delivering after 1 Jan 2027. Check ACSTI and Hospital in Meta Business settings.
- Marketing sent through the plain Cloud API ends **13 Oct 2027** (Marketing Messages API instead).
- Meta bars general-purpose AI chatbots on WhatsApp since 15 Jan 2026; business-specific sales/support bots like ours are allowed.
