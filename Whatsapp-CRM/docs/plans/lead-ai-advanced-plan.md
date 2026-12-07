# Lead AI — ലോകത്തെ എല്ലാവരെക്കാളും മുന്നിൽ: റിസർച്ചും പ്ലാനും

തീയതി: 2026-12-06 · നില: **റിസർച്ചും പ്ലാനും മാത്രം — build ചെയ്തിട്ടില്ല** · എല്ലാ industry-ക്കും

റിസർച്ച് ചെയ്തത് (2025–2026 sources): Salesforce Agentforce, HubSpot Breeze, Microsoft Dynamics 365,
Zoho Zia, Freshsales Freddy, Pipedrive, Close (Chloe), Attio, monday CRM, Kommo, LeadSquared, Kylas,
respond.io, Wati, SleekFlow, Intercom Fin, Trengo, Manychat, Gupshup, Haptik, Yellow.ai,
11x, Artisan, Qualified (Salesforce വാങ്ങി, 2026), Warmly, Common Room, RB2B, Retell, Vapi, Bland, Gong,
Lindy, Edesy (മലയാളം voice), Sarvam, MyOperator.
ശ്രദ്ധിക്കുക: മിക്ക കണക്കുകളും കമ്പനികളുടെ സ്വന്തം പരസ്യം — സ്വതന്ത്രമായി ഉറപ്പിച്ചതല്ല.

---

## 1. നമുക്ക് ഇപ്പോൾ ഉള്ളത് (56f2e0b)

| കാര്യം | നമ്മുടെ നില | ലോകത്ത് ആർക്കൊക്കെ |
|---|---|---|
| മോഡുകൾ: Off / Suggest / Assist / Autopilot | ✅ (`src/lib/lead-agent/modes.ts`) | Dynamics (Research/Engage), HubSpot (review-before-send) |
| Hot/Warm/Cold റേറ്റിംഗ് + കാരണം | ✅ ഒരു AI call, ദിവസം ഒന്ന് | എല്ലാവർക്കും |
| അടുത്ത നടപടി കാർഡ്, കുറിപ്പ്, രാവിലത്തെ brief | ✅ | Pipedrive, LeadSquared |
| Follow-up സമയം വയ്ക്കൽ, staff-നെ ഓർമ്മിപ്പിക്കൽ | ✅ push + Telegram | — |
| Draft → staff അംഗീകരിച്ച്/തിരുത്തി അയയ്ക്കൽ | ✅ | HubSpot, Salesforce |
| Autopilot follow-up (24 മണിക്കൂറിൽ 1, ആഴ്ചയിൽ 3, ദിവസ cap, working hours, opt-out, DND, template) | ✅ കോഡിൽ ഉറപ്പിച്ച പരിധികൾ | **ഇത്ര കർശനമായ പരിധി ആർക്കും കണ്ടില്ല** |
| Draft-ൽ തീയതി/പണം വന്നാൽ തടയൽ, accuracy rules | ✅ | ആർക്കും കണ്ടില്ല |
| എല്ലാ നടപടിയും ലോഗ് (audit) | ✅ | Close, Gong |
| ചുറ്റുമുള്ളവ: routing, pool claim, AI tags, ചാറ്റ് സംഗ്രഹം, ad attribution, comment→lead, handover consent, working hours, മലയാളം/Manglish | ✅ | ഇന്ത്യൻ ഭാഷ + call-centre pool ഒരുമിച്ച് **ആർക്കും ഇല്ല** |

## 2. കോഡിൽ കണ്ട കുറവുകൾ (ആദ്യം ശരിയാക്കേണ്ടവ)

1. **WhatsApp മാത്രം** — `deps.ts` ചാറ്റ് വായിക്കുന്നത് `channel: 'whatsapp'` മാത്രം. Instagram, Messenger, website, email lead-കൾക്ക് AI സഹായമില്ല. (respond.io, Kommo, Fin എല്ലാ ചാനലിലും.)
2. **എപ്പോഴും round robin** — account-ന്റെ routing setting (least busy, sticky, ഭാഷ, ജില്ല) അവഗണിക്കുന്നു.
3. **ഫലത്തിൽ നിന്ന് പഠിക്കുന്നില്ല** — won/lost തിരികെ റേറ്റിംഗിലേക്ക് പോകുന്നില്ല; source-wise കൃത്യതയില്ല.
4. **Stage മാറ്റാനോ automation ഓടിക്കാനോ കഴിയില്ല** — നിശ്ചിത നടപടികൾ മാത്രം.
5. **Autopilot follow-up മാത്രം** — ചോദ്യത്തിന് ഉത്തരം, booking, consent-ഓടെ handover ഇല്ല.
6. **സ്കോർ സുതാര്യമല്ല** — ടീമിന് ക്രമീകരിക്കാവുന്ന നിയമ-സ്കോർ (signals + തൂക്കം) ഇല്ല.
7. **Brief/nudge in-app notification-ൽ/email-ൽ ഇല്ല.**
8. **ഗുണനിലവാരം അളക്കുന്നില്ല** — റേറ്റിംഗ് എത്ര ശരി, draft എത്ര അംഗീകരിച്ചു എന്ന് കാണിക്കുന്നില്ല.

---

## 3. ഘട്ടങ്ങൾ

### ഘട്ടം A — അടിത്തറ ശരിയാക്കൽ (ചെറുത്, 1–2 ആഴ്ച)
- A1. എല്ലാ ചാനലും: ചാറ്റ് വായന + draft/അയയ്ക്കൽ Instagram, Messenger, Telegram, website, email-ലും (ഓരോ ചാനലിന്റെയും window/നിയമം പാലിച്ച്).
- A2. Assign → account-ന്റെ routing രീതി + ഭാഷ/ജില്ല/presence/working hours.
- A3. സുതാര്യ സ്കോർ: "എന്തുകൊണ്ട് Hot" — ഘടകങ്ങൾ (മറുപടി വേഗം, വില ചോദിച്ചു, ad source, വീണ്ടും വന്നു) + മുകളിലോട്ട്/താഴോട്ട് അമ്പ്; admin-ന് + / − signals വയ്ക്കാം (Freshsales രീതി).
- A4. ഗുണനിലവാര പാനൽ: draft അംഗീകാര %, തിരുത്തൽ %, റേറ്റിംഗ് vs യഥാർത്ഥ ഫലം, AI മൂലം വന്ന വിൽപ്പന.
- A5. Brief + nudge in-app bell-ലും email-ലും.

### ഘട്ടം B — "AI SDR" (ഇടത്തരം)
- B1. **10 സെക്കൻഡിൽ ആദ്യ മറുപടി + qualification** — പുതിയ lead വന്നാൽ ബജറ്റ്/സമയം/ആവശ്യം/തീരുമാനിക്കുന്നയാൾ ചാറ്റിൽ നിന്ന് scorecard പൂരിപ്പിക്കും; ഇല്ലാത്തത് മാത്രം ചോദിക്കും (ഓരോ industry-ക്കും ചോദ്യങ്ങൾ admin വയ്ക്കും).
- B2. **Booking** — Google Calendar (ഉണ്ട്) വഴി visit/demo/consultation ബുക്ക്, മാറ്റൽ, reminder.
- B3. **പണം/quote** — Razorpay/PhonePe link, catalog item ചാറ്റിൽ; അടഞ്ഞാൽ lead "won" തനിയെ.
- B4. **Handover brief** — hot ആയാൽ ഏജന്റിന് 5 വരി സംഗ്രഹം + അടുത്ത നടപടി + ad source; consent ഉള്ളിടത്ത് മാത്രം.
- B5. **Stage + automation tools** — AI-ക്ക് stage മാറ്റാം, automation തുടങ്ങാം (Assist-ൽ staff അംഗീകാരത്തോടെ).
- B6. **മരിച്ച lead-കളെ ഉണർത്തൽ** — പഴയ സംഭാഷണം ഓർത്ത് സന്ദർഭമുള്ള ഒരു സന്ദേശം (template, opt-out, cap പാലിച്ച്).
- B7. **Objection/എതിരാളി tracker** — "വില കൂടുതൽ", "X-മായി താരതമ്യം" എന്ന് tag; owner-ന് എന്തുകൊണ്ട് നഷ്ടം എന്ന് റിപ്പോർട്ട്.

### ഘട്ടം C — call-centre ശക്തി (ഇടത്തരം)
- C1. **Pool smart order** — claim പട്ടിക പഴക്കം മാത്രമല്ല: heat + ഏജന്റിന്റെ ഭാഷ/വിജയ നിരക്ക്.
- C2. **Call-prep കാർഡ്** — വിളിക്കും മുൻപ്: ചാറ്റ് ചരിത്രം, objections, offer, എന്ത് പറയണം.
- C3. **Voice note മനസ്സിലാക്കൽ** — മലയാളം voice note → എഴുത്ത് → സ്കോർ/സംഗ്രഹം.
- C4. **Call കഴിഞ്ഞ് സംഗ്രഹം** — recording ഉണ്ടെങ്കിൽ സംഗ്രഹം + outcome + അടുത്ത follow-up തനിയെ (ആദ്യം മലയാളം കൃത്യത ടെസ്റ്റ്).
- C5. **ഏജന്റ് coaching** — മറുപടി വേഗം, വിട്ടുപോയ ചോദ്യങ്ങൾ, tone; supervisor-ന് ആഴ്ച റിപ്പോർട്ട് (Gong-lite).

### ഘട്ടം D — പഠിക്കുന്ന AI (ഇടത്തരം–വലുത്)
- D1. **Won/lost-ൽ നിന്ന് പഠനം** — ഓരോ account-ന്റെയും ജയിച്ച lead-കളുടെ രീതി → propensity score (ആര് വാങ്ങും, എപ്പോൾ).
- D2. **Signal layer** — link click, catalog view, ad click, payment page തുറന്നു, website വീണ്ടും വന്നു → "ഇപ്പോൾ ചൂട്" alert (Warmly രീതി, നമ്മുടെ സ്വന്തം ഡാറ്റയിൽ).
- D3. **Ad → വിൽപ്പന സ്കോർ** — ഏത് ad/creative വാങ്ങുന്നവരെ കൊണ്ടുവരുന്നു; Meta-ക്ക് qualified/won lookalike (conversions outbox ഉണ്ട്).
- D4. **ഏറ്റവും നന്നായി വിറ്റ മറുപടികൾ** — draft-കൾ അവ മാതൃകയാക്കും; "AI ഈ ആഴ്ച പഠിച്ചത്" owner റിപ്പോർട്ട്.

### ഘട്ടം E — ഭാവി (വലുത്, ഓരോന്നും പ്രത്യേകം അനുമതിയോടെ)
- E1. **മലയാളം AI voice call-back** — working hours കഴിഞ്ഞ് വന്ന lead-നെ AI വിളിക്കും (AI Calling പ്ലാൻ: Plivo + Vapi + Gemini; DND/consent, pilot ആദ്യം).
- E2. **WhatsApp calling-ൽ AI** (Meta Business Calling) — Gupshup/Haptik ചെയ്യുന്നത്.
- E3. **Multi-agent ടീം** — qualifier AI → booking AI → മനുഷ്യൻ close; ഓരോന്നിനും സ്വന്തം പരിധി.
- E4. **Lead deal room** — ഒരു link-ൽ brochure, fee, timetable, book-a-visit, pay (ചെറുതായി ടെസ്റ്റ്).
- E5. **Owner co-pilot-മായി ചേർക്കൽ** — "ഇന്ന് ഏത് 10 lead വിളിക്കണം?" WhatsApp/Telegram-ൽ ചോദിക്കാം (AI Boss പ്ലാൻ).
- E6. **MCP / agent API** — മറ്റ് AI-കൾക്ക് സുരക്ഷിതമായി lead വായിക്കാൻ (Attio രീതി; role + account scope).

---

## 4. ഒരിക്കലും ചെയ്യാത്തത് (11x പാഠം)
- പരിധിയില്ലാത്ത "പൂർണ്ണ ഓട്ടോ" outbound — ഇല്ല. Autopilot-ന് എപ്പോഴും കോഡിലെ cap, opt-out, hours.
- AI വില/തീയതി/വാഗ്ദാനം സ്വയം ഉണ്ടാക്കൽ — ഇല്ല (knowledge-ൽ ഉള്ളത് മാത്രം, accuracy rules).
- Aadhaar/ബാങ്ക് പോലുള്ളവ AI-ക്ക് — ഇല്ല (never-knowledge നിയമം).
- Dev മെഷീനിൽ അയയ്ക്കൽ — ഇല്ല (send-guard).

## 5. തീരുമാനം വേണ്ടത് (owner)
1. ഘട്ടം A ആദ്യം തുടങ്ങാമോ? (ശുപാർശ: അതെ — ബാക്കി എല്ലാം ഇതിന് മുകളിൽ.)
2. B1 qualification ചോദ്യങ്ങൾ: ഓരോ business-ഉം സ്വയം വയ്ക്കണോ, അതോ industry template (education, hospital, real estate…) വേണോ?
3. B3: AI പണം link അയയ്ക്കാമോ, അതോ staff അംഗീകാരം നിർബന്ധമോ?
4. C3/C4: voice note/call recording AI-ക്ക് അയയ്ക്കാൻ customer-നോട് അറിയിപ്പ് വേണോ?
5. E1 voice: AI Calling പ്ലാൻ ഇപ്പോഴും മാറ്റിവച്ചതായി തുടരണോ?

---

## 6. അംഗീകരിച്ച build ക്രമം (2026-12-06, owner: "വേൾഡിലെ നമ്പർ 1")

ഓരോ business-നും ഏജന്റിനെ പഠിപ്പിക്കാൻ **മൂന്ന് പാളി**: (1) പൂട്ടിയ അടിത്തറ — പരിധി, opt-out,
hours, വില/തീയതി കണ്ടുപിടിക്കരുത്, never-knowledge — കോഡിൽ, മാറ്റാനാകില്ല; (2) business നിർദ്ദേശങ്ങൾ —
tone, ഭാഷ, qualification ചോദ്യങ്ങൾ, Hot നിയമങ്ങൾ, focus ഉൽപ്പന്നങ്ങൾ, "ഒരിക്കലും പറയരുത്",
സ്വതന്ത്ര എഴുത്ത് (≤3000), industry template, പതിപ്പ് ചരിത്രം, സേവിന് മുൻപ് പഴയ lead-കളിൽ preview,
പൂട്ടിയ നിയമങ്ങൾക്ക് എതിരായത് മുന്നറിയിപ്പ്; owner/admin മാത്രം; എല്ലാ AI ഏജന്റുകൾക്കും പൊതു;
(3) Knowledge Base.

1. മൂന്ന് പാളി സംവിധാനം (mig 217) + എല്ലാ ചാനലിലും ഏജന്റ് + account routing അനുസരിക്കൽ
2. കാരണങ്ങൾ കാണിക്കുന്ന 0–100 സ്കോർ (Hot നിയമങ്ങൾ + signals + അമ്പ്) + തണുക്കും മുൻപേ അറിയിപ്പ്
3. വാക്ക് tracker (customer + staff വാക്കുകൾ → follow-up / ഓർമ്മപ്പെടുത്തൽ)
4. Shadow mode (30 ദിവസം റിഹേഴ്സൽ, ഒന്നും അയയ്ക്കാതെ)
5. "അപകടത്തിലുള്ള പണം" brief + in-app bell + owner WhatsApp ചോദ്യങ്ങൾ
6. പഠിക്കുന്ന AI: ജയിച്ച lead-കളിൽ നിന്ന് സ്കോർ, ജയിക്കുന്നയാൾക്ക് routing, മികച്ച ശൈലിയിൽ draft,
   ഗൾഫ്/ഉത്സവ സമയം, ഓരോരുത്തരുടെ മറുപടി സമയം
7. തീരുമാന കാർഡ്, നഷ്ട കാരണം → offer വരുമ്പോൾ തിരിച്ചുപിടിക്കൽ, വ്യാജ lead, സമ്മത രേഖ (DPDP),
   voice note, ആഴ്ച "ഞാൻ പഠിച്ചത്" റിപ്പോർട്ട്, booking + പണം link

### 1b. സ്റ്റക്ക് ആകുമ്പോൾ മാത്രം ചോദിക്കൽ (owner അംഗീകരിച്ചു 2026-12-06)
- "ഇത് lead ആക്കണോ?" — ഉറപ്പില്ലാത്തപ്പോൾ മാത്രം; ബട്ടൺ: Lead ആക്കുക / വേണ്ട / മറുപടി എഴുതുക (അയയ്ക്കും മുൻപ് സ്ഥിരീകരണം).
- "ആർക്ക് കൈമാറണം?" — routing വ്യക്തമല്ലാത്തപ്പോൾ; ലൈവ് ഏജന്റുമാർ (presence) + കയ്യിലുള്ള lead എണ്ണം + ഭാഷ; Pool-ൽ ഇടുക.
- Telegram inline ബട്ടൺ, WhatsApp 24h-നുള്ളിൽ reply buttons/list, app-ൽ draft പട്ടിക.
- സുരക്ഷ: ലിങ്ക് ചെയ്ത active owner/admin മാത്രം, ഒപ്പിട്ട ഒറ്റത്തവണ ടോക്കൺ, കാലാവധി (2 മ.) കഴിഞ്ഞാൽ സുരക്ഷിത default, conditional updateMany, timeline + audit.
- **എല്ലാ AI ഏജന്റിനും** Settings → AI Agents-ൽ ഒരേ ഘടന: Mode & limits · Train your agent · Alerts · Decisions when stuck.

#### 1b-യിൽ കൂടി (owner 2026-12-07): ഇപ്പോൾ build
- അറിയാത്ത ചോദ്യം → owner-നോട് (ടൈപ്പ്/voice) → customer-ന് മറുപടി + Knowledge Base-ൽ Q&A ആയി സേവ്
- AI ശുപാർശ ബട്ടണിൽ (⭐ കാരണത്തോടെ)
- Snooze (30 മി / 1 മ) + ഉത്തരമില്ലെങ്കിൽ supervisor-ലേക്ക്, പിന്നെ സുരക്ഷിത default
- കൈമാറുമ്പോൾ ഏജന്റിന് 5 വരി സംഗ്രഹം + customer-ന് അവരുടെ ഭാഷയിൽ "X സഹായിക്കും"
- അടിയന്തിരമല്ലാത്തവ ഒരു ഒന്നിച്ചുള്ള സന്ദേശത്തിൽ
പിന്നീട്: പഴയ lead ലയനം, ദേഷ്യം/പരാതി, discount അനുമതി, വലിയ lead വിളി, ഏജന്റ് വിശദ വിവരം,
customer-നെ കാത്തുനിർത്തൽ, തീരുമാനങ്ങൾ പഠിക്കൽ (ഘട്ടം 6-നു ശേഷം), draft തിരുത്തി അയയ്ക്കൽ, തീരുമാന റിപ്പോർട്ട്.

### 1c. ഓരോ സ്റ്റാഫിനും സ്വന്തം അലർട്ടുകൾ (owner 2026-12-07)
- Settings → Members: ഓരോ member-ഉം സ്വന്തം Telegram (ഒറ്റത്തവണ link) / വേണമെങ്കിൽ WhatsApp ബന്ധിപ്പിക്കും; admin-ന് ആര് ബന്ധിപ്പിച്ചു എന്ന് കാണാം.
- സ്വന്തം lead-ന്റെ അലർട്ടുകൾ (callback ചോദിച്ചു/ക്യാൻസൽ/മാറ്റി, ആളെ വേണം, lead കിട്ടി, തീരുമാനങ്ങൾ) ആ ഏജന്റിന് — Telegram ആദ്യം.
- Telegram ഇല്ലെങ്കിൽ ഡാഷ്ബോർഡ്: സൂക്ഷിക്കുന്ന അറിയിപ്പ് പട്ടിക (mig 219) + bell-ൽ വായിച്ചത്/വായിക്കാത്തത് + push.
- notifyMember({accountId,userId,...}) പൊതു helper — customer AI-യുടെ callback cancel ടൂൾ (57 ചേർക്കുന്നു) ഇത് വിളിക്കും.
- (owner 2026-12-07, തിരുത്ത്) എല്ലാ ഏജന്റും (എല്ലാ member-ഉം) Telegram ബന്ധിപ്പിക്കണം — Members പേജിൽ ബന്ധിപ്പിക്കാത്തവരെ വ്യക്തമായി കാണിക്കും, അവർക്ക് ഡാഷ്ബോർഡിൽ "Telegram ബന്ധിപ്പിക്കൂ" ഓർമ്മപ്പെടുത്തൽ. ഓരോ അലർട്ടും എപ്പോഴും ഡാഷ്ബോർഡിൽ സൂക്ഷിക്കും, ബന്ധിപ്പിച്ചവർക്ക് Telegram-ലും ഒപ്പം പോകും (fallback മാത്രമല്ല, രണ്ടിലും).
