# BUILDLOG.md

## AI usage overview

I used Claude throughout this build — for the initial environment and tooling setup, the schema and API design, writing the actual Express routes, migrations, and Jest test suites, and debugging the real errors I hit along the way. Claude wrote the first draft of essentially every file in this repo; my role was reviewing what it proposed before running it, making the two decisions the brief explicitly left to me, and working through the environment/tooling errors that came up on my actual machine.

## Setup & environment

Claude walked me through choosing VS Code over Visual Studio (this is a plain Node project, no `.sln`/project-file concept involved) and the initial setup: Node, Docker Desktop for Postgres, creating the GitHub repo, and scaffolding the six required baseline files.

Two real mistakes on my end here, both caught and fixed:
- My first commit accidentally included `node_modules`, because `.gitignore` wasn't actually populated yet when I ran `git add .`. Fixed with `git rm -r --cached node_modules` and rewriting `.gitignore` properly.
- A batch of files Claude generated (the first migration plus the `db/` scripts) landed in my repo root instead of their intended `migrations/`/`db/` subfolders, since downloading multiple files at once doesn't preserve folder structure. Claude diagnosed this directly from the exact Node `MODULE_NOT_FOUND` error text and gave me the commands to sort them into the right places.

## Design decisions (Phase 1)

Claude proposed the full schema — `tenants`, `plans`, `subscriptions`, `usage_events`, `webhook_events` — including the `pending → completed/rejected_quota/rejected_payment` status pattern on `usage_events`, which is what makes exactly-once metering hold under real concurrent retries, not just sequential ones. I reviewed the transaction logic (the `INSERT ... ON CONFLICT DO NOTHING` claim-then-decide pattern) before moving on to migrations.

The brief left two things for me to decide and document:
- **Pro-plan quotas: 20,000 API calls / 2,000,000 AI tokens per month** — a flat 20× over Free. Claude proposed this with reasoning (a clean, easy-to-state multiplier, inside the typical 10–50× range for this kind of tier); I accepted it.
- **Token pricing constants**: Gemini 2.5 Flash's published rates, used unscaled, converted to integer micros. The reasoning was that anchoring to a real published rate, unscaled, gives a stronger demo story than an arbitrary round number — nothing to justify beyond citing the source. I agreed.

## Building the core (Phases 2–3)

Claude wrote and tested each piece against a real running Postgres instance and a real running server in its own environment before I ever ran it myself — migrations, the seed scripts, `POST /generate`, `GET /usage`, and the Stripe checkout/webhook routes, plus Jest test suites for all of it (21 tests total, all passing on my machine too).

### Where AI was wrong, and what changed

- While testing `POST /generate`'s retry-replay behavior, Claude found that storing the "replay this exact response" snapshot in a `JSONB` column caused Postgres to silently reorder the JSON object's keys on storage — meaning a retried request came back *equivalent* in content but not truly *byte-for-byte identical*, which is specifically what the brief asks for. It caught this itself by diffing the raw response text rather than just comparing parsed objects, and fixed it by switching that column to `TEXT` and sending the stored string back verbatim on replay instead of re-serializing it.
- The original error-handling middleware returned a generic `500` for any malformed request body. I hit this live — a PowerShell/curl quoting mistake on my end mangled a JSON payload — and Claude fixed the handler to return a proper `400` for that specific failure case, which is the more honest status code for a malformed client request rather than a server fault.

### Other real friction along the way (mine, not the code's)

- I pasted a Stripe **Product** ID (`prod_...`) into `STRIPE_PRO_PRICE_ID` instead of the **Price** ID (`price_...`) — these are two different objects in Stripe's data model, and the dashboard's product page doesn't make the distinction obvious at a glance.
- `curl.exe` kept mangling JSON request bodies in PowerShell — a known PowerShell-vs-native-executable quoting issue, not specific to this project. Switched to `Invoke-RestMethod` for all manual testing instead.
- `stripe login`'s browser-based pairing kept timing out with "exceeded max attempts." Most likely cause: VS Code was running elevated (as Administrator), which interferes with the browser-launch-and-poll-back handoff. `stripe login --interactive`, pasting the API key directly instead of going through the browser, sidestepped it entirely.

## Live Checkout verification, and a real bug it caught

I completed a real Stripe test-mode Checkout (card `4242 4242 4242 4242`) with `stripe listen` forwarding events to my local server on 2026-08-25. Most webhooks landed cleanly with `200`s — including `checkout.session.completed` — but `customer.subscription.created`, the one event that actually flips a tenant's plan, came back `500`.

Claude traced it to a real Stripe API breaking change neither of us had accounted for: as of Stripe's "Basil" API version (2025-03-31), `current_period_start`/`current_period_end` were removed from the top-level subscription object and moved onto each subscription item instead. My account is on a newer API version than that, so the original webhook handler's code — which read those fields off the top-level object — was silently getting `undefined`, which broke the database update.

Worth calling out plainly, since it's exactly the kind of thing this file is supposed to be honest about: Claude's own test suite had the *same* wrong assumption baked into its synthetic test event, which is why the automated tests passed even though the real handler was broken — the test and the code agreed with each other while both being wrong about Stripe's actual current shape. A real webhook event caught what a self-consistent fake one couldn't have.

The fix: read the period dates from the subscription item first (falling back to the old top-level location, and degrading gracefully instead of crashing if genuinely absent from either), and the test fixture got corrected to match Stripe's real current shape too — plus a new test specifically covering the "period data is missing" case. I redid the checkout after the fix, and this time `customer.subscription.created` returned `200` and `GET /usage` correctly showed the tenant moved to the Pro plan with the new limits.

---

*Drafted from the actual session record rather than written from memory — the technical timeline above should be accurate, but it's worth a read-through before submitting to confirm it matches your own recollection, and to add anything about your own experience (what was genuinely confusing, what you'd do differently) that only you can speak to.*
