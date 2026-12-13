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
- **Why no reply was sent.** Instagram and Messenger discard the reason today. Log it the way WhatsApp and Telegram do.

The owner confirmed that ACSTI and Hospital have all channels ticked in AI settings. So the gaps above are code gaps.

## 1b. A phone number for every lead (owner, 2026-12-13)

Instagram, Messenger, Website chat and Telegram give us no phone number, so an agent cannot call the lead. The AI gets one.

- **Ask for it.** On a lead from these four channels with no phone number, the AI asks once for their mobile / WhatsApp number. It asks at a natural moment: when they show interest, ask for a call or a booking, or before a handover. It does not ask on the first message, and it never asks twice in one conversation if they decline.
- **Check it and save it.** The number is checked (a real mobile number, country code from the business's country) and saved on the contact, so an agent can call it. It is marked "given by the customer, not verified".
- **Link to WhatsApp, safely.** When a WhatsApp contact with that number already exists, the two are not joined on the typed number alone. Anyone could type someone else's number and see their history. Instead the AI sends the existing "Continue on WhatsApp" link with a one-time code (wa-bridge.ts). When the person writes from that WhatsApp number with the code, the two contacts become one, with one history. Telegram's "share my number" button is already verified, so it links at once (as today).
- **Staff see it.** The lead shows the number and where it came from. Agents can call it at once, even before the link is made.
- **Any business, every channel.** The wording follows the customer's language. The owner can switch the ask off, and can choose "before handover only".
- **Tests first:** ask once, no repeat after a no, bad number refused, typed number never merges on its own, code merges, a WhatsApp contact already tied to another social account is never merged.

Website chat is already one of the five channels in this plan (see the line at the top). It gets every part of part 1 too: typing, photos, the handover Yes/No, and this phone ask.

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
