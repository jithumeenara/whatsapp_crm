# Automation: what we have, what we lack, and a plan no one else has

Written 2026-11-29 from (a) a read of our code and (b) a web survey of ManyChat, Chatfuel, Inrō, LinkDM, CreatorFlow, InstantDM, SuperProfile, Wati, Interakt, AiSensy, Gallabox, DoubleTick, respond.io, Gupshup, Kommo, Trengo, SleekFlow, Tidio, Intercom Fin and HubSpot. Competitor claims come from their own marketing pages and are not independently verified. Nothing here is built yet.

## 1. The "comment a word on a reel → follow check → send the link" flow

**Possible with Meta's official API, with one hard rule: a comment alone never tells us whether the person follows.** Meta returns `is_user_follow_business` only after the person interacts in DM (types a message, or taps a button/ice-breaker/menu). Every tool therefore does:

1. Comment webhook → keyword or AI intent matches.
2. One private reply (one per comment, within 7 days): a card with a button — "Send me the link".
3. Tap → `GET graph.instagram.com/<IGSID>?fields=is_user_follow_business` (now allowed, the conversation is open for 24 h and each tap renews it).
4. Follows → send the file/link. Not yet → "Follow us, then tap ✅ I followed" with a re-check button (Instagram can lag a few seconds).

Limits: needs Advanced Access for `instagram_business_manage_comments` + `instagram_business_manage_messages` (App Review + Business Verification); **750 private replies per hour per account** (viral reels queue); never possible: reading a follower list, DMing someone who never interacted, more than one private reply per comment, DM after a Live ends. "New follower → DM" exists only as a Meta beta for some ManyChat accounts.

Sources: developers.facebook.com/docs/instagram-platform/private-replies · …/instagram-api-with-instagram-login/messaging-api/user-profile · …/messenger-platform/overview/rate-limiting

**Our state:** comment keyword → private DM exists (`comment_keyword_match`, `automatedPrivateReply`), gated by Meta App Review on Instagram. `is_user_follow_business` is read only for a "Follows you" badge — no automation can branch on it. **Missing pieces:** button card in the private reply, a "follows us?" condition, a re-check loop, a "send file" step on Instagram, optional per-post targeting (`media_id` is accepted but not enforced today).

## 2. Have / don't have

| Area | Competitors | Us today |
|---|---|---|
| Comment keyword → DM (posts, reels, ads) | ManyChat, Inrō, Wati, Interakt, Gallabox… | ✅ (IG needs App Review) |
| AI intent on comments (not just keywords) | Gallabox, ManyChat AI Comments | ✅ AI read (price/registration/complaint…) + rules |
| Public reply variants | ManyChat, Inrō | ✅ 1–3 variants |
| Comment → lead in CRM | Kommo, respond.io | ✅ rules "lead" action (observe first) |
| **Follow gate with re-check** | ManyChat, Inrō, InstantDM, LinkDM | ❌ |
| Per-post / per-reel trigger | ManyChat, Inrō | ⚠️ accepted, not enforced |
| Story mention / reply → DM | ManyChat, Chatfuel, Inrō | ⚠️ saved, public reply only; DM gated |
| Live comment → DM | ManyChat, Inrō | ❌ |
| Giveaway / contest picker | none native found | ❌ (opportunity) |
| Email / phone capture in DM | ManyChat, Chatfuel | ✅ IG/FB ask once for WhatsApp number |
| Sequences / drips | ManyChat, Kommo, Wati | ⚠️ wait steps + broadcast follow-ups, no sequence builder |
| A/B split (randomizer) | ManyChat | ❌ |
| Ref links / QR / widget growth tools | most | ⚠️ website widget, no per-campaign ref links/QR |
| Broadcasts with segments | Wati, AiSensy, Interakt… | ✅ tags, lists, tables, outcome groups, follow-ups |
| Catalog / cart / payments | Interakt, AiSensy, Gallabox | ✅ catalog, orders, PhonePe/Razorpay, UPI (gated) |
| Appointment booking | Kommo, Gallabox | ✅ AI + Google Calendar |
| WhatsApp Flows | Wati, AiSensy, Interakt | ✅ |
| Meta CAPI / ad attribution | ManyChat, AiSensy, Wati | ✅ all channels, outbox |
| AI agent + knowledge base | everyone | ✅ multi-provider, semantic search, sources, accuracy rules |
| AI that takes actions | respond.io, Kommo | ✅ registrations, bookings, call-backs, tags (code-checked) |
| Handover + alerts | everyone | ✅ every handover alerts WhatsApp/Telegram |
| Multi-number routing | respond.io, Wati, Gallabox | ✅ per-number team + AI persona |
| Voice AI on WhatsApp calls | respond.io, Gallabox, Fin | ❌ (calling plan exists, deferred) |
| Outbound / proactive AI agent | SleekFlow | ❌ |
| `conversation_assigned`, `time_based` triggers | — | ⚠️ defined but never fired inside the app |

## 3. Plan: features that would be ours alone

Ordered by value ÷ effort. Each must work for any business, respect Meta rules, and be checked in code (not trusted to the model).

1. **Smart follow gate + "earned content" vault.** The follow gate (section 1) plus: the link/file is a one-time signed link per person (no forwarding), expires, and its opening is tracked back to the reel → lead → sale. Nobody connects reel → follow → download → payment in one report.
2. **Reel ROI ledger.** For every reel/post: comments → DMs → follows gained through the gate → leads → registrations/payments → revenue, and ad spend for boosted posts (we already have post stats, attribution, payments and leads — no competitor joins them).
3. **Comment-to-WhatsApp bridge.** From the private reply, offer "continue on WhatsApp" with the business number; when they write, the Instagram and WhatsApp contacts are linked by the code they carry (not by a typed number) — one person, one history, and the 24 h Instagram limit stops mattering.
4. **AI comment concierge with proof.** For each comment, the AI drafts the public reply and the DM from the knowledge base, shows its sources (we already record sources), and is blocked in code from prices/dates it cannot verify — safe auto-replies on viral reels in Malayalam/Manglish.
5. **Viral-reel guard.** Detects a spike, queues private replies inside Meta's 750/hour cap in priority order (questions and price intent first, emojis last), shows the queue, and switches the public reply to "Check your DM 📩".
6. **Fair giveaway engine.** Pick winners from comments that meet rules (follows, tagged a friend, one entry per person), with an audit log and a publishable proof — no major tool does this natively.
7. **Sequence builder with outcome branches.** Drips across WhatsApp/IG/Telegram that branch on real outcomes we already track (paid, registered, booked, replied, read) instead of only time.
8. **Owner co-pilot on Telegram/WhatsApp.** "Which reel brought the most admissions this week?" answered from our own data, with confirm-before-act actions (the admin chat already proposes actions).
9. **Voice agent on WhatsApp calls** (from the deferred calling plan): answers in Malayalam, books, and hands over with a transcript — reusing the same knowledge, accuracy rules and alerts as chat.
10. **Fire the dormant triggers.** Wire `conversation_assigned` and `time_based` inside the app, enforce per-post comment triggers, and add an A/B randomizer step.

## 4. Suggested first build

Follow gate (1) + per-post trigger + button cards + send-file step, behind the existing Meta App Review gate — then the Reel ROI ledger (2). Both reuse what exists; effort is mostly the private-reply card, the follow condition and the re-check loop.
