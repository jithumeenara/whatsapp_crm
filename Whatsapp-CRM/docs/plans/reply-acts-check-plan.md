# Reply acts check — plan (2026-12-28)

## Why

Twice the code tried to recognise, with word lists (regex), what an AI reply
*did*, and twice a new wording slipped through (SP Fort live test,
28 Dec 2026, on fc954cc8):

| Reply said | Should have | What happened |
|---|---|---|
| "…ഏത് ഡോക്ടറെയാണ് കാണേണ്ടത് എന്ന് വ്യക്തമാക്കിയാൽ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യാൻ സഹായിക്കാം." (two replies in a row, about the canteen) | counted as a booking offer, so the next reply is told not to offer again | `offers()` in turn-act.ts did not match: offered again |
| "കാന്റീൻ തുറക്കുന്ന കൃത്യമായ സമയം ടീമുമായി ഒത്തുനോക്കി അറിയിക്കാം." | counted as a promise: team alerted + a "Contact the customer" follow-up | `LATER_ANSWER` in promise-person.ts has no "ഒത്തുനോക്കി": no alert, no follow-up, promise not kept |

Fixes so far: 9f20e975 (repeat offer, check-team promise), a8b18333
(compound offers). Malayalam and Manglish have endless ways to say the same
thing; a third word list would fail the same way (three-tries rule,
study-before-fixing).

## What changes

Code stops guessing from words. After each AI reply is sent, one small
structured model call reads the reply and says what it did. The code keeps
the regex as a fallback only.

### 1. `src/lib/ai/reply-acts.ts` (new, same pattern as claim-check.ts)

- Model `gemini-3.5-flash-lite`, 3 s timeout, never throws; a failure means
  "not read" and today's regex decides.
- Input: the reply only (fenced as data; the customer's text is not sent,
  so it cannot steer the read).
- Output schema (all booleans come with the exact sentence):
  - `offers_next_step`: the reply invites them to book / order / visit /
    enrol / buy, or asks for what it needs to do that ("tell me the doctor
    and I can book").
  - `promises_followup`: the reply says someone will contact, call, reply,
    or check and let them know later.
  - `asks_call_time`: the reply asks when to call them.
- Code keeps a flag only when its sentence is found in the reply word for
  word (the model cannot invent one).
- Wording names no industry: works for hospital, training centre, shop,
  real estate, driving school, any business.

### 2. Stored with the reply

The reply's own meta is written first, as before (history needs it at
once); the acts are merged in after it:
`messages.ai_meta.acts = { offers, promises, asksTime, by: 'model' }`
(`jsonb ||`). `ai_meta` is already JSONB (migration 114): **no migration**.

### 3. Used in three places

- **Promise kept** (auto-reply.ts ~867, flows/engine.ts ~2234): promised =
  regex OR `acts.promises_followup` → the existing `alertHandover` +
  `keepContactPromise` (deduped as today).
- **When to call:** `asksTime` is stored only. The no_time_question check
  runs before sending, when the read does not exist yet.
- **No repeat offer** (turn-act `offeredRecently`): reads `acts.offers` of
  the last 2 AI replies; replies stored before this change fall back to
  the regex.

### 4. Speed and cost

- Runs after the reply is sent, in the background: **no extra wait** for
  the customer. The re-offer rule needs it only on the *next* message.
- One flash-lite call per AI reply (~600 input tokens), recorded in AI
  usage as `reply_acts`.

### 5. Rollout

- No new setting (keep-app-simple): runs wherever AI replies run.
- Used from day one for both the promise and the re-offer rule (owner,
  2026-12-28).
- The re-offer flag reaches the prompt through the turn plan, as the rule
  itself does: with the plan off there is no re-offer rule at all.

## Tests (red first)

1. The two live sentences above, with a stubbed model, give `offers` /
   `promises` true; red today through `offeredRecently` / `promisesPerson`.
2. Sentence not found in the reply: flag dropped.
3. Timeout or bad JSON: falls back to regex, nothing thrown.
4. Wiring: auto-reply and engine both use the combined promise check; old
   messages without `acts` use the regex.
5. Live: the same canteen chat on SP Fort after deploy.

## Not in this change

- The reply writer itself (customer-agent, prompt builder: WEBb owns
  caching order) is not touched.
- Hours, handover wording, Lead AI agent.

## Owner decisions (2026-12-28)

1. Use from day one: yes.
2. One extra flash-lite call per AI reply: yes.
