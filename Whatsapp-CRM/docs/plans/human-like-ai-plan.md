# Human-like AI on every channel (owner request, 2026-12-12)

Start only after the current push is finished. Build the four parts in this order.
Every part works for any industry and any tenant.
Every channel is as important as WhatsApp: WhatsApp, Instagram, Messenger, Telegram and Website.

## 1. Every channel works like WhatsApp

Today these behaviours exist only on WhatsApp:

- **Typing and read.** The customer sees "typing…" and the message marked read while the AI works. Today this happens only in `auto-reply.ts` when the channel is WhatsApp. Add the same through each channel's own API wherever the channel offers it.
- **Voice notes and photos.**
  - Instagram and Messenger ignore a voice note or a photo. Only text reaches the AI.
  - Voice notes should be transcribed and answered. Photos should be read, with the same opt-in confirm step as WhatsApp.
  - Telegram transcribes voice already, but it never answers with a voice note and never reads photos.
- **Ask before handing over.** "Shall I connect you?" with Yes and No. Today this is WhatsApp only. Use each channel's quick replies; where a channel has none, fall back to typed yes or no.
- **Registration from a photo.** Today WhatsApp only. Extend it to the other channels.
- **A photo is understood with the chat before it (owner, 2026-12-13).** Any business. Done after registration from a photo, before the voice reply.
  - **The chat is part of the reading.** The photo reader is given the last few messages, from both the customer and the assistant, so it knows what the photo is for. For example: "the scar on my face I want removed", then a face photo; "my leg X-ray", then an X-ray; "my keyboard is cracked and I need Windows reinstalled", then the laptop. Today it sees only the caption and a few words used to pick the language.
  - **No "is this right?" for a photo that is not a document.** A face, an injury or a damaged product gets a direct reply that ties it to the chat and offers the next step, such as an appointment, a visit or a repair. Documents still get the Yes or No check: prescriptions, bills, reports, forms and IDs. A wrong number in a document matters.
  - **Never a diagnosis.** It never says there is a fracture or that surgery is needed. It points to the right doctor or expert from the business's own knowledge.
  - **Unclear photo.** It still says the photo cannot be read clearly and asks for a clearer one, or for the details typed out. This exists already and stays.
  - **Tests first:** the chat reaches the reader; a non-document photo skips the confirm; a document keeps it; no diagnosis words.
- **Why no reply was sent.** Instagram and Messenger discard the reason today. Log it the way WhatsApp and Telegram do.
- **Voice reply on Instagram and Messenger (2026-12-13).** Meta takes audio there only as aac, m4a, wav or mp4 (25 MB), not WhatsApp's OGG. The spoken reply is made as WAV and uploaded with the message, so no public link is opened. If it fails, the words go as text. Whether Instagram shows it as a voice bubble or as an audio file is not in Meta's docs; check on a live chat after the deploy.
- **The AI steps in for a quiet agent on Instagram and Messenger too (owner, 2026-12-13).** When an agent answered and then went quiet for an hour, the AI answers (`staff-wait-sweep.ts`). That sweep looked only at WhatsApp, website and Telegram, and labelled every other chat "whatsapp". Include Instagram and Messenger (their 6-hour limit is inside Meta's 24-hour window) and pass each chat's real channel, so the handover question, call-back, voice format and logs follow that channel. Test first.

The owner confirmed that ACSTI and Hospital have all channels ticked in AI settings. So the gaps above are code gaps.

## 1b. A phone number for every lead: the three gaps (owner, 2026-12-13)

Already built and kept as it is (`reach-instruction.ts`, owner's decision 2026-11-29):
- On Instagram and Messenger the AI answers first. When the customer shows real interest, it asks once for their WhatsApp number and offers the business's WhatsApp link.
- On Website chat it asks for a name and number when something must be done for the customer.
- A typed number is saved as `alternate_phone`, so agents can call it on the lead, follow-up and task screens.
- A typed number never merges contacts.
- Telegram's "share my number" button is verified by Telegram and links at once.

Only these gaps are built:

1. **The WhatsApp link carries a one-time code.** The link offered in a DM today is a plain wa.me link, so a customer who follows it becomes a second contact and a second lead. Use the comment bridge (`wa-bridge.ts`, one-time code, 14 days, single use, scoped to the workspace) for DM links too. When they write from WhatsApp with the code, the two contacts become one with one history. A WhatsApp contact already tied to a different social account is never merged.
2. **Staff see "this may be the same person".** When a typed number matches an existing WhatsApp contact, the contact and lead screens show a hint naming that contact. After confirming, for example by phone, an agent can join the two with one button using the existing `mergeContacts`, behind the usual role check. Nothing joins on its own.
3. **Telegram asks too.** When a Telegram customer with no number shows real interest, the AI offers Telegram's "share my number" button once, under the same rules as Instagram and Messenger. If they decline, it does not ask again.

4. **"Was this you?" on WhatsApp (automatic and safe).** Owner, 2026-12-13. Switched off by default; each business turns it on in Settings.
   - **Both, in order (owner, 2026-12-13).** The coded link (gap 1) always goes first, in the same reply that thanks them for the number. If they have not written on WhatsApp with the code within 1 hour of giving the number, this message is sent. Once the contacts are joined, either way, the other step is cancelled.
   - **When it runs.** A typed number matches an existing WhatsApp contact. The business sends that WhatsApp number one message: "Was it you who spoke to us on Instagram (or Messenger, or our website)?" with Yes and No buttons.
   - **How it is sent.** Inside the 24-hour window it goes as a normal message. Outside it, it uses the business's own approved Utility template, chosen in Settings. Meta charges about 12–15 paise for each one. With no template chosen, nothing is sent, and gaps 1 and 2 still work.
   - **The answer.**
     - Yes, tapped from that WhatsApp number, joins the two contacts at once (`mergeContacts`).
     - No, or no answer within 24 hours, joins nothing. Staff see that the number was not confirmed.
     - The button carries a signed, single-use id tied to both contacts.
   - **Limits.**
     - Asked at most once for each pair of contacts.
     - The account's normal send limits apply.
     - Never sent when the WhatsApp contact is already tied to a different social account. That pair is never joined.
     - `APP_ENV=development` blocks the send as usual.
   - **Tests first.**
     - Yes joins the two.
     - No, a timeout, a second tap and a forged or old button id join nothing.
     - No template outside 24 hours means no send.
     - A contact already tied elsewhere is never asked.

5. **Trust first, then the number.** Owner, 2026-12-13.
   - **Not on the first reply.** The AI never asks for the number in its first reply in a conversation. It asks only after it has given good answers to at least two of the customer's questions, and only when the customer shows real interest.
   - **The exception.** When the customer asks to be called, to book, or for something to be done for them, the number is needed for that. The AI may ask at once, saying why.
   - **The wording gives a reason.** For example: "I can send you the details on WhatsApp. Could you share your WhatsApp number?" It is said in the customer's language.
   - **Enforced in code, not only by the prompt.** The "ask for the number" note (`reach-instruction.ts`) is added to the prompt only once the conversation already has two or more assistant answers, or the current message asks for a call, booking or action.
   - **Tests first.**
     - The first reply never carries the ask, even to "what are the fees?".
     - The third turn with interest does carry it.
     - "Please call me" on turn one carries it.
     - After a no, it is never asked again.

Tests first for each: the DM link holds a code and the code merges; an unknown, used or expired code does nothing; the hint appears only on a real match and merges only on a staff click; Telegram asks once and never again after a no.

Also: check live that the current ask works. If an Instagram chat with real interest shows no ask, or a number the customer gave is not saved, find the cause from that conversation and fix it first.

## 2. Greeting by time of day

- Today the AI is told the date and the weekday, never the time.
- Give it the current time in the business time zone (`businessTimezone`, never the server clock).
- Greet only in the first reply of the day or of a new conversation, never in every reply.
- Use the customer's language.
- Pick the greeting from the time: Good morning, Good afternoon or Good evening.
- "Good night" is a farewell. Use it only when closing a late-night chat, never as a greeting.

### 2b. Festival and national-day greetings (owner, 2026-12-12)

- **Which days.** Pick the festivals and national days for the business's own region.
  - In Kerala: Onam ("Happy Onam").
  - In North India: Holi ("Happy Holi").
  - In Tamil Nadu: Pongal.
  - In Karnataka: the Karnataka days.
  - All over India: Independence Day and Republic Day.
  - Any other country works the same way: its own national days.
- **Where the region comes from.** A new account setting holds the business's country and state, stored in the database with a Settings field. The address is never guessed.
- **Dates.** Many festivals move with the lunar calendar every year (Onam, Holi, Diwali, Eid, Vishu). So the dates come from a holiday table per region and per year.
  - It ships with the coming year filled in.
  - The owner can see it, edit it and switch any day off in Settings.
  - Dates are never computed from a formula.
- **How it is said.**
  - Only on that day.
  - Once per customer per day, in the first reply of the day.
  - In the customer's language.
  - Together with the time-of-day greeting, never instead of the answer.
- **Switch.** The owner can turn festival greetings off for the whole account. Some businesses will not want religious greetings.

## 3. An angry customer gets a calm reply and an agent

- However angry the customer is, the AI stays calm and polite. It never argues and never defends itself.
- It answers in one or two calm sentences, then offers to connect a staff member.
- The handover follows the existing settings:
  - Ask first.
  - Inside working hours, offer an agent.
  - Outside working hours, offer a call back.
- The customer's mood is detected in the same model call, at no extra cost, and recorded as the handover reason so staff can see it.
- Today there is no such behaviour. The only automatic handover is when the provider's safety filter blocks the message.

## 4. Voice sounds like a person

- **Language and accent.**
  - Today the voice language is picked from the script: Malayalam script gives ml-IN and Tamil script gives ta-IN.
  - Manglish (Malayalam written in English letters) is read with an English accent. Convert it to Malayalam script before speaking.
- **Tone.**
  - Today the voice is the same flat tone for every mood. Cloud Chirp3-HD offers no emotion control.
  - Use Gemini TTS style instructions instead, for example calm, warm and slower for an upset customer.
  - Measure the extra delay first, and tell the owner if it is noticeable.
- Keep the voice split as it is: one or two sentences spoken, the rest sent as text.

## 5. Handover promise is always kept (must, on every channel)

This applies whenever the AI tells a customer that a person will contact them, for example "Our agent will contact you shortly".

- **Alert the team, every time.**
  - Send the handover alert to every connected alert channel: Telegram alert numbers and WhatsApp alert numbers.
  - Also send it as an in-app and push notification to the agents. That means the assigned agent, or the team when nobody is assigned.
  - A promise with no alert must never happen. Test every path that promises a person, including the ones where the AI only says it in the reply text (`promised_contact`).
- **Inside working hours:** say an agent will contact them shortly.
- **Outside working hours:**
  - State the hours plainly, from the account's working hours in the business time zone. For example: "Our team works from 9 AM to 6 PM; we will call you then."
  - Then ask which time within those hours suits them.
  - Their answer becomes a call-back follow-up at that time (`schedule_callback`), assigned and alerted like any other.
- Reuse what exists: `alertHandover`, `team-hours` handover, `schedule_callback`, and the per-member alerts once WEBb's 1c lands. Check each one end to end before adding anything new.
- **At night:** no change from the outside-hours rule, as the owner confirmed.
  - State the working hours.
  - Ask which time within them suits the customer.
  - Save their answer as a follow-up.
  - Say "Good night" when the chat closes.

### Code check, 2026-12-12 (read-only, before the build)

Already in place:

- `alertHandover` (handover-alert-send.ts) does not depend on the channel. It is called from:
  - every auto-reply handover;
  - the reply check `promisesPerson` (auto-reply.ts:824 and flows/engine.ts:2479);
  - `ask-callback`;
  - flow handovers.
- So WhatsApp, Instagram, Messenger, Telegram and Website all reach it.
- Telegram alerts are sent first, and whatever the WhatsApp alert settings are.
- WhatsApp alert numbers get the alert when "handover alert" is switched on and at least one number is set.

Gaps to fix:

1. **No agent notification on an AI handover.** No in-app or push notification is sent from `alertHandover`. The only push is in one flow-engine path (engine.ts:1024). Add it for the assigned agent, or for the team when nobody is assigned. Use WEBb's per-member alerts (1c, `notifyMember`) once they are on master.
2. **The promise check misses some languages.** It reads English and Malayalam script only. It misses:
   - Manglish ("vilikkum", "contact cheyyum", "bandhappedum");
   - Hindi;
   - Tamil.
   A promise in those languages sends no alert. Add patterns and tests.
3. **Two senders never run the promise check:** comment replies (`meta/comment-concierge.ts`) and the customer agent (`customer-agent.ts`). A promise sent from either one alerts nobody. Run `promisesPerson` there too.
4. **Test every promise path end to end.** The test asserts that the alert is called, once per exchange.

## Rules for the build

- Write a test first for each behaviour.
- Check every channel.
- Run a live check only from the owner's own test chats.

## Left from the 2026-12-14 security review (later, not blocking)

- **L3:** Instagram/Messenger audio and images are fetched with `redirect: 'error'` (inbound-voice.ts). If Meta's lookaside link answers with a redirect, the voice note gets no transcript. Check one real IG voice note's log; if it fails, follow redirects by hand and allow only Meta CDN hosts on each hop.
- **L5:** the "may be the same person" lookup (same-person.ts) scans the workspace's contacts with a phone expression. Fine at today's sizes; add an expression index on the last 10 digits of phone / alternate_phone when a workspace passes ~50k contacts.
- Done in the same review: M1 (voice/photo from a blocked contact never fetched, 10 transcriptions per chat per 10 min, 16 MB cap), M2 (a chat-link code never joins two people — notes + hint only), L1, L2, L4.
- **L-a (owner to decide):** a chat-link code used from a forwarded phone puts that phone on the Instagram/Messenger contact as its other number (for the "same person" hint). The registration fill-in, book_appointment and calendar fall back to the other number, so a forwarded friend's number could be pre-filled for the first person. Options: skip a bridge-set other number in those three places, or keep the hint by note only.
