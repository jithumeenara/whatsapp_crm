# Open bugs

One line per bug: what breaks, where, how to see it. Colour by two questions:
does it block a user (can't log in, can't pay, loses data)? and how many hit it?

- 🔴 **Red** — blocks users: fix today, before any new feature.
- 🟡 **Yellow** — slows or confuses, has a workaround: this week.
- 🟢 **Green** — looks only, or rare: later.

Fix one at a time, red first, each with a test that fails first (AGENTS.md).
When fixed: move it to the bottom with the commit that fixed it.

## How to report a bug

```
Where:      page / feature, and which server (ACSTI or Hospital)
Steps:      1 … 2 … 3 …
Expected:   …
Got:        …
Error:      exact text (screenshot, pm2 log line, Settings → Errors)
Works fine: what must not be touched
```

## Red

_(none known)_

## Yellow

- **Knowledge Base: 11 known issues** — text edit, training status, sheet rows cut, etc. Listed in `docs/plans/knowledge-base-plan.md`; five decisions pending from the owner.

## Green

- **Messenger replies reach only people with an app role** — Meta App Review (pages_messaging, instagram_manage_messages) is needed before real customers get replies. Not a code bug.

## Fixed

- **Lead status accepts any text** — PATCH checked since a95a6d6d; creating a lead (screen/API key) now refuses an unknown status with a plain 400; the external webhook keeps the lead and uses "new" (or the lead's own status) with a warning in the reply; migration 244 adds the database check when every lead already passes (otherwise a notice gives the count).
- **Two tests failed on Windows only** (files route `page".html`; backup file modes) — fixed in 2dd880c; the full suite is green on Windows.
