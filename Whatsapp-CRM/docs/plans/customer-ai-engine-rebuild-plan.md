# Customer AI engine rebuild — plan (draft, awaiting owner OK)

Date: 2026-12-20. Status: **phase 0 pushed (5b84a7fd); owner approved phase 1 on 2026-12-21 —
built and committed locally (bcd56b71), not pushed.** Phases 2–7 not started.

Research notes: `research_notes/Customer AI engine rebuild 2026/` (architecture, Gemini tools,
hospital front desk, human style, evaluation). Research notes and reports are never committed.

## First principle: one engine for every business

The engine contains **no industry knowledge at all**: no "hospital", "doctor", "course" or
"product" anywhere in its code or fixed prompt. It knows only general things: customers, needs,
look-ups, offers, bookings, people to hand over to, and urgency.

Everything specific to a business comes from that tenant's own settings:
- knowledge, tables and example chats;
- an **industry pack**, a starting template the owner can edit;
- custom rules.

SP Fort Hospital is the case that exposed the problems. It is not the target. Every phase below
is tested on at least five kinds of business (hospital/clinic, training centre, shop/e-commerce,
real estate, service business such as a salon or driving school), and a change is not done until
all of them pass.

## Second principle: fewer settings, not more (owner, 2026-12-20)

Any user must be able to set up the AI quickly. The rebuild **removes** settings; it never adds
them. What an owner sees:
1. **Kind of business**, picked once at setup. It brings the industry pack.
2. **Knowledge**, as today.
3. **Example chat**, one paste box.
4. **AI**: one switch, **Off / Practice / On**. Practice writes drafts in the Inbox and sends
   nothing; this is the Observe week.
5. **Working hours and an emergency or contact number.**

Conversation memory, lead temperature, next step and style checks become built-in parts of the
engine, with no separate switches. The detailed cards of today move under a closed **Advanced**
section. A screen is not done until a first-time user at 360px can finish setup without help.

## Why replace, not patch

SP Fort Hospital, 2026-12-20, one conversation:
- "I have a bad headache, what should I do?" was sent straight to Neurology. The customer
  felt cheated and phoned the hospital angry.
- "A representative will contact you" came on every reply.
- The model wrote its table search as text, and the customer received
  `default_api:search_records{filters:[…]}`.
- The owner's demo chat (gentle: General OP first, tests if needed, "shall I book?") was not
  followed.

Each of these has been patched before in some form. The cause is the shape of the engine:
- About 40 rule blocks are stacked into one big prompt.
- That prompt is built in two places that must be kept equal: `customer-pipeline.ts` and the
  chatbot AI step in `flows/engine.ts`.
- Research (IFScale, Context Rot) shows models start *dropping* instructions as the count grows.
  New rules push old ones out, which is exactly what we see.

Serious products all split the work instead: understand → decide → write → check. The business
rules live in config, and only the rules that apply to this turn are shown to the model.
Examples are Anthropic's guidance, Rasa CALM, Parlant, Decagon, Sierra and Intercom Fin.

## What stays

All of this is kept as it is today:
- knowledge, RAG and table search;
- conversation memory, temperature, next step and playbooks (S1–S9);
- accuracy rules;
- emergency detection;
- team hours, handover consent and callbacks;
- AI reply sources (`ai_meta`);
- every channel.

The rebuild changes how one reply is produced, not the features around it.

## Phases

### Phase 0 — Safety now (built locally, not pushed)
- A tool call written as text is sent back to the model once, then stripped. It never reaches a
  customer. Test `leaked-tool-call.test.ts`.
- On a Pending thread, "a colleague will be in touch" is said once, not on every reply. Test
  `awaiting-human-once.test.ts`.
- To add:
  - DONE 2026-12-21: flatten the `search_records.filters` argument (now filter1_*…filter3_*; test `flat-search-filters.test.ts`). The list-of-objects shape is the trigger
    shown in a Gemini 3.8 repro.
  - Treat `finishReason: MALFORMED_FUNCTION_CALL` as a failure, then retry or hand over.

### Phase 1 — One engine for every path
A single `replyEngine` used by:
- WhatsApp/IG/FB/Telegram/website/email auto-reply;
- the chatbot AI step;
- Test AI;
- the eval suite.

This deletes the duplicated prompt assembly in `flows/engine.ts`, and the parity test then
becomes unnecessary.

**Done (bcd56b71).** Auto-reply, AI suggest, comment replies, Test AI and the eval suite already
used `runCustomerTurn`; the chatbot AI step was the only copy. It now calls `runCustomerTurn`
with its own settings (step instruction, token limit, history depth, customer record, the flow
run's audit identity) and keeps only sending, voice, logging, `save_response_to` and handover.
Inside a chatbot the AI is never offered `start_chatbot`. Changes owners may notice in a
chatbot's AI step, all the same as auto-reply already does: "ok"/"thanks" skip the knowledge
search; a Manglish question that finds little is rewritten and searched again; rerank when
switched on; a website/Instagram/Messenger contact with no number is asked for one before a
registration or booking. The parity test now fails if a second prompt copy comes back.

### Phase 2 — Understand → decide → write → check
1. **Understand** (small structured call: JSON schema, function mode ANY, no free text). It reads:
   - what they want;
   - facts given;
   - language/script;
   - emotion (calm / worried / angry);
   - red-flag signal;
   - the look-ups needed (table search, my_appointments, …).

   Look-ups run in code with validated arguments (table and column names checked against the
   account's own tables).
2. **Decide** (code, with the model's proposal as input). Exactly one action from a fixed list:
   - answer;
   - answer + one question;
   - offer booking;
   - offer callback / a person;
   - hand over now;
   - emergency.

   Code enforces the following:
   - Red flag → emergency.
   - Angry → calm acknowledgement plus an offer of a person.
   - Thread already handed over → no new offers, no repeated promise.
   - At most one question.
3. **Write** (second call, **no tools declared**, so it cannot leak a call). It gets a short prompt:
   - the persona;
   - only the rules for the chosen action;
   - the facts and look-up results;
   - the customer's notes;
   - 2–4 matching turns from the owner's example chats.
4. **Check** (code; one rewrite, then hand over):
   - no tool text;
   - no promise repeated from the last replies;
   - length and question count;
   - every figure grounded;
   - accuracy rules;
   - emergency wording.

Expected extra time is about 1–2 s per reply. Context caching, being designed by the other
session, offsets part of it.

### Phase 3 — Procedures as config, not prompt text (same shape for every industry)
One generic table, "**when the customer… → first step → go further when… → urgent if…**".
Each industry pack fills it with defaults, and the owner edits it in Settings. Examples of what
the packs ship with:

| industry | when the customer… | first step | go further when… | urgent if… |
|---|---|---|---|---|
| hospital / clinic | describes a common symptom | general consultation, offer booking | they ask for a specialist or were referred | red-flag symptoms → emergency number |
| training centre | asks about a course | short answer + next batch, offer counsellor call | they ask about fees/placement details | — |
| shop / e-commerce | asks a price or stock | catalogue answer, offer order link | bulk / custom order | complaint about a damaged order → person |
| real estate | asks about a property | key facts, offer site visit | budget/loan talk | — |
| service (salon, driving school…) | asks for a slot | free slots, offer booking | special request | — |

A tenant with no pack gets a neutral default: answer from knowledge, offer the business's main
next step, and offer a person when unsure.

Sector-specific safety lives inside its pack. For example, the health pack follows Indian rules
(Telemedicine Practice Guidelines 2020, NMC): it routes, informs and books, never diagnoses,
never names medicines, and never says "it's nothing". The engine itself only knows the generic
action "urgent → give the business's emergency contact and alert the team".

**How it is built (owner OK 2026-12-27; industries: hospital, training centre, shop, real
estate, driving school).** Code check first: the S4 "Industry playbook" (`src/lib/ai/playbook.ts`)
already has editable presets for all five (shop = electronics, grocery, clothing, furniture,
sports, beauty store), so phase 3 extends it instead of adding a second module or setting:
- `Playbook.first_steps`: at most 8 rows `{ when, first, further, urgent }`, stored in the same
  `ai_configs.playbook_settings` JSON (no migration). Presets ship defaults; other presets and
  a custom playbook start empty (the neutral default above).
- **Understand** gets the rows' "when" texts as a numbered list and returns `situation` (a
  number from that list, 0 = none) and `further` (the row's "go further when" is met). Code
  checks the number against the list. The rows' "urgent if" texts are added to what counts as
  a red flag.
- **Decide** (code) puts the row's first step on the plan when a row matched and `further` is
  false; it never overrides emergency, a waiting person, a request for a person, anger or a
  goodbye.
- **Write**: with "On", the plan block says "for this kind of request the business starts
  with …; point further only when they ask". In Practice it is only stored and shown in the
  Inbox Sources box, so the owner sees it for a week first.
- **Settings**: the playbook card shows and edits the rows. Turning the playbook on stays the
  owner's choice (existing switch); not switched on for existing tenants.
- Not in this step: a code check that the reply named the wrong first step (needs phase 6
  scenarios first).

### Phase 4 — The owner's example chats drive tone and flow
- Settings → AI → **Example conversations**: paste a demo chat (WhatsApp export or plain text).
- It is split into turns, and each turn is tagged by situation (first message, symptom,
  price, angry, booking…).
- Style figures are taken from it: reply length, questions per reply, formality, emoji.
- At write time, the 2–4 turns closest to the current situation are given as examples.
- The demo chat also becomes a test (Phase 6).

### Phase 5 — "Can't help" becomes an offer, not a promise
When the answer is not known or a person is needed, the reply offers instead of promising:
"Shall I arrange a call back from our team? What time suits you?"
- The customer's answer goes through the existing `schedule_callback` and handover-consent tools.
- Working hours are respected. Outside hours it says when the team is available.
- The team is alerted only once the customer agrees.

### Phase 6 — Tests before customers see it
- **Scenario suite for every industry pack** (the same number of scenarios each, not hospital-first):
  - a simulated customer with a persona, up to 6 turns, each scenario run 3 times;
  - it passes only if all 3 pass;
  - scenarios run locally only, never against the live servers.
- **Code checks**:
  - leaked tool text;
  - wrong first department;
  - promise repeated;
  - more than one question;
  - ungrounded figures.
- **Yes/no judges** for "angry customer handled calmly" and "follows the owner's example chat".
  Each judge is checked against hand-labelled samples.
- **Release gates**:
  - suite green;
  - then the new engine runs in **Observe** on one tenant: it drafts beside the old engine, the
    draft is shown in the Inbox and not sent;
  - then a per-tenant switch;
  - then the default for all tenants.

### Phase 7 — Clean-up
Once the new engine is the default everywhere for two weeks:
- remove the stacked rule blocks;
- remove the old prompt builders.

## Decisions for the owner

Owner answers (2026-12-20):
- 1. Observe week first: **yes**.
- 2. 1–2 s slower: **OK**.
- 3 and 4: still open.

1. **Rollout:** shadow (Observe) on SP Fort Hospital for ~1 week before it sends replies
   (recommended), or switch directly?
2. **Speed:** replies may take 1–2 s longer for better quality. OK?
3. **Industry pack defaults:** answered 2026-12-27: hospital, training centre, shop, real
   estate, driving school. The first version ships packs for hospital/clinic, training centre,
   shop, real estate and service businesses. Should any other kind of business be added? Each
   tenant's owner reviews their own pack, and the health pack is checked by the hospital's
   doctor.
4. **Demo chat:** please paste the original demo chat. It becomes the first example conversation
   and the first golden test.

## Not doing
- No LangChain/LlamaIndex/LangGraph; plain TypeScript.
- No medical advice, diagnosis or medicine names from the bot.
- No promptfoo hosted generation with customer data.
