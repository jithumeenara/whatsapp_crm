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

## 2. Greeting by time of day

- Today the AI is told the date and the weekday, never the time.
- Give it the current time in the business time zone (`businessTimezone`, never the server clock).
- Greet only in the first reply of the day or of a new conversation, never in every reply.
- Use the customer's language.
- Pick the greeting from the time: Good morning, Good afternoon or Good evening.
- "Good night" is a farewell. Use it only when closing a late-night chat, never as a greeting.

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
- **Night-time wording:** waiting for the owner to finish this part.

## Rules for the build

- Write a test first for each behaviour.
- Check every channel.
- Run a live check only from the owner's own test chats.
