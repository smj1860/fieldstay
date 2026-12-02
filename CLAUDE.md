# FieldStay — Claude Code Instructions

Read this file in full before touching any code. It contains the decisions,
patterns, and guardrails that govern this entire codebase. Violations here
create bugs that are expensive to find and fix.

---

## What FieldStay Is

A local-first property operations platform for short-term rental managers.
Target user: a PM managing 10–50 STR properties who needs automated turnovers,
crew scheduling, vendor management, owner reporting, and inventory restocking
without the overhead of enterprise software.

**The core automation promise:** FieldStay removes cognitive overhead — not
just records things. When a turnover completes, expenses post automatically.
When inventory drops below par, a Kroger cart builds itself. When a WO is
created from a maintenance schedule, the right vendor is selected and notified.

---

## Working Agreements With the Founder

- **Asking for a PR means seeing it all the way to merge (standing instruction, 2026-11-23).** When the
  founder asks for a pull request, take it to the merge: open it, watch it, fix whatever CI finds, apply
  any migration it needs, and squash-merge it yourself once every check is green and it is mergeable.
  Do not stop to ask "should I merge?". This is the founder's own instruction, given in their words, and it
  covers a PR they asked for in that request. It does NOT cover opening a PR nobody asked for (that stays
  off by default), and it does not stretch to any other outward action.
  The limits are the ones that were always true: never merge red or conflicted CI, never skip, disable or
  quarantine a test to get green, and a migration the change depends on goes to the E2E project AND production
  BEFORE the merge, because the merge deploys the code that reads it (see "Adding new schema"). If something
  genuinely blocks the merge (a failure that is not this PR's and cannot be shown to be unrelated, a step only
  the founder can do), stop, say exactly what blocks it and what is needed, and leave the PR open.

---

## Tech Stack — Non-Negotiable

| Layer | Tool | Notes |
|---|---|---|
| Framework | Next.js 16 App Router | Server Components, Server Actions, Route Handlers |
| Hosting | Vercel | Edge runtime where applicable |
| Database | Supabase (PostgreSQL) | RLS on every table, no exceptions |
| Auth | Supabase Auth | `createServerClient` from `@supabase/ssr` |
| Sync | Dexie (IndexedDB) | Crew PWA reads/writes local IndexedDB only — never Supabase directly for reads |
| Background jobs | Inngest | All async work, crons, multi-step workflows |
| Email | Resend + React Email | Transactional only, never marketing |
| Payments | Stripe | Webhook signature verification required |
| Retailer API | Kroger API | Cart automation for below-par inventory |
| Geocoding | Mapbox | Properties and vendors — one call on save |
| SMS | Telnyx | Guest opt-in, door code delivery, morning/evening nudges. `SMS_ENABLED` env var gates all sends; `true` in production since 2026-08-28 (10DLC verified). The gate stays — it is what keeps previews and local runs from texting real guests |
| Weather | Tomorrow.io | Contextual SMS — rain/temperature signals for guest recommendations |
| Observability | Axiom, Sentry | Axiom: native Vercel integration, all Inngest logger calls route here (independent of OpenTelemetry — a Vercel log capture, not a trace exporter). Sentry (`@sentry/nextjs`, added 2026-07-15): errors + performance traces for the Next.js app. Owns the OTEL tracer-provider registration in `instrumentation.ts`/`instrumentation-client.ts` — do not add a second one (e.g. `@vercel/otel`, removed when Sentry was added) |

**Never introduce:** Vite, Turborepo, tRPC, Prisma, or any ORM.
**Never add** client-side Supabase reads that bypass the Dexie local-first sync layer
in the crew PWA (`lib/dexie/*`).

---

## Critical Security Rules

These are non-negotiable. Violating them creates security vulnerabilities or
data leaks that could expose tenant data.

### 1. Service Role Key
- `SUPABASE_SERVICE_ROLE_KEY` is used ONLY in Inngest steps, specific
  server-side route handlers, and Server Components where RLS must be
  bypassed intentionally.
- Server Component (`page.tsx`) use of `createServiceClient()` is accepted
  when — and only when — the component calls `requireOrgMember()` or
  validates a token first, and every query it runs is explicitly scoped
  with `.eq('org_id', ...)` (or the token's equivalent). Service role in a
  Server Component removes RLS as a defense-in-depth backstop for that
  page, so a missing `.eq('org_id', ...)` filter there fails open with no
  safety net — prefer `createClient()` (RLS-enforced) unless the page
  genuinely needs the bypass (e.g. cross-org aggregation re-filtered to the
  caller's authorized scope, as in the owner-portal pages).
- Never pass it to client components, never return it in API responses,
  never log it.
- Use `createServiceClient(context)` from `lib/supabase/server.ts` for
  service role — the `ServiceRoleContext` argument is required and names why
  the RLS bypass is justified (see the Supabase Clients pattern section).
- Use `await createClient()` from `lib/supabase/server.ts` for normal auth —
  it is ASYNC (it awaits `cookies()`), so a missing `await` hands you a
  Promise that every `.from()` call then fails on. In a Server Action you
  usually do not call it at all: `requireOrgMember()` already returns a
  session-scoped client.
  NOT `createServerClient()` — that name belongs to `@supabase/ssr`, which
  `lib/supabase/server.ts` imports and wraps. It is not an export of ours,
  and this file claimed it was until 2026-08-25.
- Use `adminFetch()` from `lib/supabase/server.ts` for raw calls to the
  Supabase Admin REST API (e.g. `/auth/v1/admin/users?email=`) that aren't
  covered by the JS client's gotrue/postgrest wrapper — never build a
  one-off `fetch()` with the service role key inline.

### 2. Row Level Security
- **Every table has RLS enabled.** No exceptions. If you create a table,
  immediately add `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and write
  SELECT, INSERT, UPDATE, DELETE policies.
- All policies use these two helper functions:
  ```sql
  -- Read access: returns all org IDs the current user belongs to
  get_user_org_ids()

  -- Write access: checks role membership
  -- IMPORTANT: 'owner' role ALWAYS passes, regardless of p_roles array
  is_org_member(org_id, ARRAY['admin'::member_role, 'manager'::member_role])
  ```
- Standard policy template:
  ```sql
  CREATE POLICY "table_select"
    ON my_table FOR SELECT
    USING (org_id IN (SELECT get_user_org_ids()));

  CREATE POLICY "table_manage"
    ON my_table FOR ALL
    USING    (is_org_member(org_id, ARRAY['admin'::member_role, 'manager'::member_role]))
    WITH CHECK (is_org_member(org_id, ARRAY['admin'::member_role, 'manager'::member_role]));
  ```

### 3. Stripe Webhooks
Always verify signature. No exceptions.
```typescript
const event = stripe.webhooks.constructEvent(
  rawBody,
  req.headers.get('stripe-signature')!,
  process.env.STRIPE_WEBHOOK_SECRET!
)
```

### 4. Tenant Isolation
- Every query that touches `org_id` must scope to the authenticated user's org.
- Never query without an `org_id` filter unless the table is explicitly public.
- Use `requireOrgMember()` from `lib/auth` as the first line of every Server
  Action and Route Handler that touches org data.

### 5. SMS — Gate on SMS_ENABLED

All SMS sends must be gated on the `SMS_ENABLED` environment variable:

```typescript
if (process.env.SMS_ENABLED !== 'true') {
  logger.info('SMS_ENABLED=false — skipping send')
  return
}
```

**As of 2026-08-28 this flag is `true` in production** — 10DLC cleared and
sends are live. The gate itself does not go away: it is what keeps a preview
deploy, a local run or a future suspension from texting real guests, so every
new SMS-sending path still has to check it. The flag lives in
`lib/sms/telnyx.ts` — check that any new SMS-sending code respects it.

This paragraph said `false` for some time after the flag went live, and that
is not a harmless staleness: it is read as CURRENT STATE when deciding what a
user will actually receive. It caused a customer email to be drafted twice
saying crew invites arrive by email only, when `inviteCrewMember` also texts
anyone with a phone on file. If the flag's value changes again, change it
here in the same sitting.

The daily nudge budget check in `lib/sms/telnyx.ts` (`claimNudgeBudgetSlot`)
fails CLOSED on a Redis error — the nudge is skipped, not sent — unlike the
abuse-rate limiters in `lib/rate-limit.ts`/`proxy.ts`, which deliberately
fail open; a spend ceiling must not disappear during an outage.

---

## Billing — Graduated Pricing (2026-08-29 rebuild)

FieldStay replaced its 4-tier flat pricing (Hosts/Starter/Growth/Portfolio —
each a separate Stripe Product, each with its own monthly/annual Price) with
ONE graduated (marginal) Stripe price per interval. The old model charged a
flat rate for a property-count RANGE, so crossing a tier boundary by one
property jumped the whole bill by $110–$320 — a real adoption blocker. The
graduated model re-rates only the property that crossed the boundary; every
property before it keeps costing what it always cost.

**The schedule is locked and lives in exactly one place: `lib/stripe/brackets.ts`.**
Never hand-derive these numbers elsewhere — every consumer (checkout, the
webhook, the reconciliation cron, the billing UI, the marketing pricing
pages) imports from this module, which has zero dependencies (safe for
`'use client'` components — it does not touch the Stripe SDK).

```
Property 1:        $19/mo flat (the anchor)
Properties 2–4:     $13/mo each
Properties 5–15:    $10/mo each
Properties 16–50:   $8/mo each
Properties 51–150:  $6/mo each
Annual:             every figure above x10 (ANNUAL_MULTIPLIER) — 2 months free
```

**The anchor dropped from $49 to $19 on 2026-09-24** — an adoption-focused
cut to the flat property-1 charge only; the marginal rates above are
unchanged from the 2026-08-29 rebuild and were not re-tuned. Because Stripe
Prices are immutable, this required creating new `STRIPE_PRICE_PLATFORM_
MONTHLY`/`_ANNUAL` Price objects and migrating every subscription's item to
them (see `scripts/migrate-platform-price.ts`) rather than editing the live
Price's tiers in place — grandfathering the old $49 Price was considered and
rejected because it would have meant `isPlatformPriceId`/`PLATFORM_PRICE`
permanently recognizing a second, legacy price id.

150 properties is the self-serve ceiling (`MAX_SELF_SERVE_PROPERTIES`, widened
from 100 on 2026-08-30 — capacity headroom, not a re-tuned rate: the
$6/property marginal rate for the last bracket is unchanged, only its `upTo`
moved). Above that is Enterprise: a manually negotiated contract, entirely
outside Stripe self-serve, same as before this rebuild. Widening this needed
no new Stripe Price — the live Price's last tier is Stripe's required `'inf'`
catch-all (see `toStripeTiers()`'s header comment), so it was already billing
$6/property correctly past 100; only the application-level ceiling moved.

### Key exports (`lib/stripe/brackets.ts`)

| Export | Use for |
|---|---|
| `monthlyCostCents(qty)` / `annualCostCents(qty)` | The total bill at a given property count. `null` outside 1–150 |
| `bracketBreakdown(qty, interval)` | Itemized line items (label, units, per-unit cents, line total) — what the billing UI's breakdown renders |
| `toStripeTiers(interval)` | The literal `tiers` array for `stripe.prices.create({ billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: [...] })` |
| `marginalRateCentsFor(qty)` | The rate the NEXT property would cost — display only |

### `lib/stripe/client.ts` — what replaced `PLANS`

`PLANS`, `PlanKey`, `CheckoutPlanKey`, and `getPlanByPriceId` are gone. In
their place:

```typescript
PLATFORM_PRICE.monthlyPriceId   // from STRIPE_PRICE_PLATFORM_MONTHLY
PLATFORM_PRICE.annualPriceId    // from STRIPE_PRICE_PLATFORM_ANNUAL
platformPriceId(interval)       // resolves one of the above
isPlatformPriceId(id)           // true for either — replaces getPlanByPriceId
MAX_SELF_SERVE_PROPERTIES       // re-exported from brackets.ts
```

Only 2 price env vars now (`STRIPE_PRICE_PLATFORM_MONTHLY` / `_ANNUAL`), down
from 8. `STRIPE_PRICE_SPONSOR_MONTHLY` (guidebook sponsors) is unrelated and
unchanged.

### `organizations.plan` — 'platform' is the new value, not a discrete tier

`org_plan` gained a `'platform'` value
(`20260829180000_add_platform_plan.sql`). Every self-serve org's Stripe
webhook write now sets `plan: 'platform'` — there is no other tier to assign,
since one price serves every property count. The four old values
(`hosts`/`starter`/`growth`/`portfolio`) stay in the enum for historical rows
(ADD VALUE never removes anything) and in `PLAN_INFO` in `settings-tabs.tsx`
purely for DISPLAY of pre-existing rows; nothing writes them going forward.
`plan` was already established as display-only, never a feature gate or RLS
condition (see `20260808120000_add_hosts_plan.sql`'s "nothing orders by
plan" note) — that is exactly what made this collapse safe.

**`max_properties` changed meaning.** It used to be the tier's cap (a real
wall — you could not add a property past it without upgrading). Now every
self-serve org gets `max_properties = MAX_SELF_SERVE_PROPERTIES` (150) —
a structural ceiling, not a billing cap. This is written only when a Stripe
subscription webhook actually fires for that org (checkout, renewal, a
billing-portal change) — it is NOT backfilled retroactively when the constant
itself changes, so an org whose row was written before 2026-08-30 keeps
`max_properties = 100` in the database until its next real subscription
event. Zero organizations were on `plan = 'platform'` yet when the ceiling
widened, so this had no live impact at the time — but it means a future
ceiling change needs a deliberate backfill (`UPDATE organizations SET
max_properties = ... WHERE plan = 'platform' AND max_properties = <old>`) if
existing platform-plan orgs need the new ceiling before their next webhook
event, rather than assuming the code change alone raises it for everyone.
What you're actually BILLED for is the live Stripe subscription item's
`quantity`, reconciled separately (see below). Conflating the two would turn graduated pricing back into a hard
wall at "whatever you last paid for," defeating the entire point: a PM must
be able to add property 5 immediately and see it on the next invoice, not be
blocked from adding it until a sync catches up.

### Checkout (`createCheckoutSession` in `app/(dashboard)/settings/actions.ts`)

Signature is now `createCheckoutSession(interval)` — no `planKey`, since
there is only one price per interval. The line item's `quantity` is the
org's live active property count at checkout time (not a fixed `1`), so the
first invoice bills correctly from day one. The old "does this plan cover
what I already have" cap check is gone (no cap below 100); what remains is
just the two edges the schedule doesn't cover: 0 properties (nothing to
bill — "add a property before subscribing") and >100 (Enterprise).
`checkoutIdempotencyKey(orgId, interval, now?)` dropped its `planKey`
parameter to match.

### Webhook (`app/api/webhooks/stripe/handlers/core-billing.ts`)

`getPlanByPriceId` → `isPlatformPriceId`. A price that isn't the platform
price (Enterprise, promo, grandfathered, dashboard-created) still only syncs
`plan_status`, never `plan`/`max_properties` — same anti-downgrade principle
as before, just against one price instead of four.

`billing/subscription-updated` (and its only consumer, `notifyPlanChanged`)
were **retired**, not left as dead code: every self-serve org is `'platform'`
both before and after any update now, so the tier-change notification could
never fire again.

### The property-count reconciliation cron (`lib/inngest/functions/cron/billing-property-reconciliation.ts`)

Daily dispatcher (`billingPropertyReconciliation`) + per-org handler
(`reconcilePropertyCountForOrg`, one Inngest event per org — same fan-out
shape as `daily-wrapup.ts`, required by `unbounded-fanout-loops.test.ts` for
any platform-wide scan that fans out per-tenant work). This is what keeps a
paying org's Stripe subscription `quantity` matching their live active
property count, since checkout only sets it once.

**Proration rules, locked and non-negotiable without a design re-review:**

- **Monthly**: any change, either direction, is applied immediately with
  `proration_behavior: 'none'` — takes effect on the next natural invoice,
  no charge or credit now. Simple because renewals are frequent.
- **Annual, a decrease**: applied immediately with `'create_prorations'`, so
  the unused portion of what was already paid for the removed properties lands
  as a credit on the UPCOMING invoice, which on an annual subscription is the
  renewal. No money moves on the day and it is not a refund; a credit larger
  than the renewal is carried as Stripe customer balance. This was `'none'`
  until 2026-10-07, which corrected the quantity and credited nothing, while
  `docs/support/16-pricing-and-plans.md` had always told customers "Removed
  properties are credited at your next renewal" — the code was the wrong half.
  Changed with owner approval, which is the design re-review this section
  requires.
  **The Stripe idempotency key had to change with it.** It was keyed on the
  TARGET quantity plus the proration mode; once the decrease also used
  `'create_prorations'`, a decrease TO 8 and a later threshold flush UP TO 8
  produced an identical key, and inside Stripe's ~24h idempotency window the
  second call would replay the first response and leave the org billed for the
  older count. It is now keyed on the transition (`from->to`).
- **Annual, an increase**: HELD rather than applied per property. Stripe's
  own subscription item `quantity` IS the held baseline — comparing it
  against the live count gives exactly how many properties have been added
  since the last flush or renewal, with **no separate DB column needed**.
  Once that pending delta reaches `ANNUAL_PRORATION_ADDITION_THRESHOLD` (5),
  the ENTIRE delta is flushed in ONE `create_prorations` call — the 5th
  addition and all 4 before it prorated together, starting TODAY (Stripe's
  default `proration_date` — never backdated to when each property was
  actually added).

This design is naturally idempotent: a retried step re-fetches the
subscription fresh from Stripe rather than trusting a local flag, so if an
earlier attempt's `update` actually landed, the re-fetch already shows the
new quantity and the retry is a clean no-op.

### Billing UI (`app/(dashboard)/settings/settings-tabs.tsx` `BillingTab`)

No more 4-card plan picker. There is one thing to subscribe to, so the UI
shows: current property count + status, an itemized bracket breakdown
(`bracketBreakdown()`) at a Monthly/Annual toggle, a computed total, and a
single Subscribe button — `createCheckoutSession` itself decides whether
that click means "start a subscription" or "you already have one, go to the
portal" (safe to call unconditionally). Imports `lib/stripe/brackets.ts`
directly — a `'use client'` component can do this because that module never
touches the Stripe SDK, unlike `lib/stripe/client.ts`.

### Marketing pricing pages

`components/pricing/plan-tiers.ts` computes its card numbers from
`monthlyCostCents()`/`annualCostCents()` at each band's floor (the true
minimum for that many properties) rather than hand-typed flat numbers — so
every landing page derives from the one real schedule instead of duplicating
it. Every "starting at $X" claim across `/strops`, `/hosts`, `/ownerrez`,
`/hospitable`, and the homepage must stay "starting at" framing, never
"flat" — the graduated model has no flat rate for a range, only a true
minimum.

### Planned: vendor Autopilot (2026-10-04)

Crew scheduling has three modes (`organizations.auto_assign_mode`: Off,
Suggest, Autopilot) and `autopilot` really does insert the assignment with no
human in the loop. **Vendors have two.** `vendor_auto_assign_mode` is
CHECK-constrained to `('suggest', 'disabled')`, and
`lib/inngest/functions/auto-assign-vendor.ts` only ever writes
`suggested_vendor_ids` / `suggestion_reasoning` / `suggestion_status`, never
`assigned_vendor_id`.

The owner intends vendors to match crew. Until it ships, the asymmetry is a
GAP rather than a decision, and `/features` must not advertise hands-off
vendor dispatch by the scorer. The planned-work note at the top of
`auto-assign-vendor.ts` is the detailed version.

**Do not confuse this with the automatic vendor dispatch that already
exists.** A maintenance schedule with `auto_create_wo` and an
`assigned_vendor_id` creates the work order, attaches that vendor and
notifies them, with nobody in the loop. That is the vendor a PM chose for a
recurring job, not the scorer choosing the best one, and it is a different
mechanism in a different file.

---

### The Hospitable launch promo is GONE (2026-10-13)

Removed outright when the promo period ended, rather than left dormant. Every
part of it went: the three Inngest functions, the `promo/hospitable.
checkout-started` event, the tagging call in `createCheckoutSession`, the
settings price-lock badge, the `billing.hospitable_price_lock.awarded` audit
action, the help doc, and both price-lock promises on `/hospitable`.

**The schema went too** (`20261013200000_drop_hospitable_launch_promo.sql`):
both tables (`hospitable_launch_promo`, `promo_hospitable_launch_counter`) and
all three functions, two of which were SECURITY DEFINER. A privileged function
nothing calls is the shape the authz-gate work exists to keep out of the
schema, so leaving those behind would have been the worse half of the cleanup.
`promo_hospitable_launch_counter` left `SERVICE_ROLE_ONLY_TABLES` in
`scripts/check-db-invariants.mjs` in the same change: that registry fails CI on
a STALE entry as well as a missing one, so the drop and the shrink cannot be
split across commits.

**It never awarded a single lock.** Production at removal: 0 enrolled rows, 0
tagged, 0 converted, 0 locks, both tier counters at 0, since launch on
2026-07-30. That is what made the removal safe to do in one step — there was
no customer holding a lock whose bill could change — and it is worth knowing
before anyone proposes reviving the idea: the mechanism was never the thing
that failed, because it never ran.

The redesign this section used to call for (the lock was a dollar-total
snapshot rather than a locked RATE SCHEDULE, so a locked org's bill still
moved when their property count did) is moot. If a price-lock promo is ever
built again, build it as a locked schedule from the start; do not restore
this one.

---

## The Table That Breaks Everything If Wrong

```
CORRECT:  organization_members
WRONG:    memberships  ← this table does NOT exist
```

Any `.from('memberships')` anywhere in the codebase is a bug. Audit and fix
before running any feature work. The query to find them:
```bash
grep -r "from('memberships')" --include="*.ts" --include="*.tsx" .
```

---

## Database Schema

### Auth & Org Structure
```
profiles                    — extends auth.users (id = auth.uid())
organizations               — tenant root. Has plan, auto_assign_mode, preferred_retailer,
                              kroger OAuth fields, Uplisting API key
organization_members        — user ↔ org join. role: admin|manager|crew|viewer|owner
                              MUST have invite_accepted_at IS NOT NULL to pass RLS
org_invites                 — pending invitations
```

### Properties & Owners
```
properties                  — core property record. Has lat/lng, cleaning_cost,
                              same_day_premium_pct, square_footage, bedrooms
property_owners             — owner contact linked to a property
owner_portal_tokens         — signed tokens for owner portal access
owner_transactions          — P&L ledger. Has source, source_reference_id (idempotency),
                              visible_to_owner. source enum:
                              manual|wo_completion|booking_revenue|
                              uplisting_booking|inventory_purchase|cleaning_fee
```

### Turnovers & Crew
```
turnovers                   — Has turnover_status, is_same_day_turnover,
                              suggested_crew_ids, suggestion_reasoning, suggestion_status
turnover_assignments        — crew → turnover join
crew_members                — Has home_lat/lng, reliability_score, capacity_score
crew_availability           — crew marks available/unavailable by date. NOT in the crew
                              Dexie cache: time off is an online-only screen (server-rendered
                              rows + a Server Action), so it is not synced to devices.
                              `messages` is the same — history is server-rendered and the
                              unread badge is a server-side count; only SENDING is offline
                              (an outbox mutation). `property_assets`/`inventory_items` are
                              cached but pulled on assigned-property-set change plus screen
                              open (lib/dexie/sync/scope.ts), not on the safety poll
assignment_outcomes         — learning loop: PM accepts/overrides, duration from
                              checklist timestamps, pm_rating, and the AUTOMATED
                              quality signal completion_rate/photo_compliance_rate
                              (20260913042943). Those two rate the TURNOVER, not the
                              crew member: one figure per checklist instance written
                              identically to every crew row for it — never filter the
                              computation by completed_by_crew_id. NULL means NOT
                              APPLICABLE (no checklist items / no completed
                              photo-required items) and must contribute exactly 0 to
                              the reliability delta; 0 would read as "totally failed"
                              for something that never happened.
                              **In apply_crew_score_recompute() the NULL check must be
                              the FIRST CASE branch.** The obvious
                              `COALESCE(CASE WHEN rate < 1.0 ... ELSE 0.01 END, 0)` is
                              dead code that does the opposite: `NULL < 1.0` is NULL,
                              not false, so the ELSE claims the row and "not
                              applicable" collects the perfect-score bonus — measured
                              live at 0.04, identical to a flawless turnover, and it
                              moved a pm_rating-only row from 0.08 to 0.10, silently
                              changing pm_rating's established behaviour. Enforced by
                              unit/guardrails/null-is-not-a-score.test.ts
crew_speed_baselines        — rolling 90-DAY avg minutes-per-bedroom per crew member
                              (never a lifetime average — matches
                              FAMILIARITY_WINDOW_DAYS). Written ONLY by the friction
                              cron's first step; SELECT-only for org members, no
                              PM write path. Crew under 3 completed turnovers in the
                              window get NO row — the scorer falls back to the org
                              median rather than skipping the turnover
```

### Work Orders
```
work_orders                 — canonical WO. Has wo_status, wo_category, priority_level,
                              wo_source, asset_id (links to property_assets),
                              assigned_crew_member_id (NOT assigned_crew_id — deprecated)
work_order_line_items       — labor/material line items
work_order_photos           — attached photos
work_order_updates          — status change log
wo_number_counters          — per-org WO number sequence
```

### Maintenance
```
maintenance_schedules       — Has auto_create_wo (DEFAULT TRUE), vendor_specialty_hint,
                              assigned_vendor_id, next_due_date, schedule_frequency
room_templates              — Templates Hub: org-level room library (name, auto_include,
                              is_system). Backs the Turnover Checklist tile at /templates —
                              replaced the old org_master_checklist_items seed table,
                              dropped by 20260721150000_drop_org_master_checklist_items.sql
org_maintenance_catalog_items — Templates Hub: org-level maintenance catalog item (name,
                              category, suggested_recurrence, asset_category). Backs the
                              Scheduled Maintenance tile at /templates — replaced the old
                              org_master_maintenance_schedules seed table, dropped by
                              20260721170000_drop_org_master_maintenance_schedules.sql
checklist_templates         — property-level checklist templates
checklist_template_sections
checklist_template_items
checklist_instances         — active checklist for a turnover
checklist_instance_items    — Has completed_at timestamp — used for duration tracking
```

### Inventory
```
inventory_catalog           — global seed catalog (157 items, 10 categories as of 2026-10-03;
                              counted live, not from this file, which said 115)
                              categories: paper_goods|cleaning|kitchen|bath|laundry|
                              outdoor|bedroom_linens|maintenance_safety|guest_experience|
                              technology|bedroom|other
org_inventory_catalog       — Templates Hub: org's own editable copy of inventory_catalog,
                              seeded from it on first touch. platform_catalog_item_id
                              nullable/ON DELETE SET NULL (added 2026-07-21)
inventory_templates         — org-level inventory template. Since 2026-07-21, an org can
                              have more than one (unique on (org_id, name), not just org_id)
inventory_template_items    — Has preferred_brand column
inventory_items             — property-level. Has preferred_brand (overrides template brand).
                              current_quantity is numeric(12,2), NOT integer (20260815152007) —
                              real stock is fractional (half a case, 1.5 gallons). par_level was
                              already numeric. Parse every quantity input through
                              lib/inventory/quantity.ts: parseInt('2.5') is 2, which is how a
                              half-case count silently became a whole one
inventory_counts            — periodic count sessions
inventory_count_items       — quantity_counted is numeric(12,2) (20260815152007). The
                              apply_inventory_counts RPC casts it as `qty numeric` in its
                              jsonb_to_recordset — that cast, not the column type, is what
                              rejects a fraction, so the two must change together
purchase_orders             — Has po_status: draft|sent|acknowledged|ordered|received|cancelled
purchase_order_items
```

### Vendors & Compliance
```
vendors                     — Has lat/lng/service_zip/service_radius_miles,
                              vendor_specialty enum:
                              plumbing|electrical|hvac|landscaping|cleaning|
                              pest_control|pool|roofing|general|other
vendor_compliance_documents — COI, licenses, bonding. Has expiry_date,
                              first_warned_at, hard_blocked_at
vendor_compliance_status    — VIEW. compliance_status:
                              compliant|expiring_soon|grace_period|hard_blocked
                              grace_period = expired 1–45 days (soft warn + ack)
                              hard_blocked = expired 46+ days (no WO assignment)
```

### Asset Health
```
asset_type_standards        — 24 asset types: lifespan ranges + replacement costs
                              (counted live 2026-10-03; this file said 21)
property_assets             — asset ledger. Has health_score (0–100, cached),
                              macrs_class, placed_in_service_date, purchase_price,
                              warranty_expiry_date, is_active, replaced_by_asset_id
asset_depreciation_entries  — annual MACRS records. UNIQUE (asset_id, tax_year)
```

### Integrations & Comms
```
integration_providers       — registered OAuth providers
integration_connections     — org ↔ provider tokens
ical_feeds                  — calendar sync feeds per property
bookings                    — confirmed bookings (from iCal, OwnerRez, Uplisting, manual)
communication_logs          — all PM↔vendor/crew communication history
reservation_messages        — automated guest messaging (superseded guest_message_templates /
                              guest_messages_sent, dropped by 20260611000006)
reviews / review_responses  — guest reviews + PM responses
```

### Friction Forecaster
```
pre_flight_friction         — one scored row per turnover per day, written by
                              cron-pre-flight-friction (~2am CT, fanned out one
                              event per org), read by the /ops exceptions panel.
                              UNIQUE(turnover_id) is the upsert conflict target.
                              severity: none|high|critical, status:
                              flagged|resolved|dismissed. score_breakdown ALWAYS
                              carries every FrictionComponents key, INCLUDING
                              `localEvents: 0` — that key is the seam a future
                              local-events scorer plugs into, and dropping it while
                              it is zero makes "scored at zero" and "predates the
                              scorer" indistinguishable in stored history. Enforced
                              by unit/guardrails/friction-local-events-seam.test.ts.
                              A rescore does NOT overturn a PM decision unless the
                              severity got WORSE (nextStatus() in the cron).
                              GRADED against reality by apply_friction_grading()
                              (20260913111019, cron-friction-grading ~6am CT):
                              actual_severity/actual_was_late/actual_completion_rate
                              + one-shot graded_at. EVERY row is graded, never
                              filtered by predicted severity — a turnover scored
                              'none' that ran late is a FALSE NEGATIVE, false
                              confidence given to a PM, and that matters more than a
                              false positive that merely annoyed them. Read
                              friction_forecast_calibration, which leads with RECALL
                              for that reason and is service-role only (it aggregates
                              every tenant; never grant it to authenticated).
                              The grading gate requires assignment_outcomes.scored_at,
                              NOT just completed_at: was_late is written only by
                              apply_crew_score_recompute's claim step, so a completed
                              turnover carries was_late = NULL until that cron runs,
                              and NULL through the grading CASE lands in the ELSE as
                              'none' — permanently, since graded_at is one-shot.
                              This loop produces EVIDENCE, never a weight change:
                              nothing in lib/scoring/friction.ts is auto-adjusted
properties.seasonal_profile — OVERRIDE ONLY, and an ARRAY (20260912184256). EMPTY,
                              the normal case, means "derive the market profiles from
                              the ZIP" via lib/scoring/seasonal-market.ts; a non-empty
                              value is a deliberate human correction and wins, and
                              ['none'] is a deliberate "no seasonality" DISTINCT from
                              empty — without that gap the derivation silently
                              overrules a human every night (same reason
                              properties.sponsor_assignment_mode exists).
                              ARRAY because a property can genuinely carry more than
                              one peak season: a Gatlinburg cabin has real summer park
                              tourism AND a real fall-foliage run, and a scalar forced
                              a false either/or.
                              The DESTINATION-TYPE axis. Spring break is the GEOGRAPHY
                              axis and keys off properties.state instead — do NOT add a
                              'spring_break' value here, that conflation was tried and
                              reverted
```

**`summer_vacation` is ONE value for lake, coastal and summer-peaked mountain
markets.** It replaced `summer_lake` + `coastal_summer` on 2026-09-12, which were
never actually different — identical windows (05-25..09-05), identical weight
(0.15), identical spring-break eligibility, so the split never affected behaviour.
**Do not add a third summer type** (`summer_mountain` or similar); that redundancy
is exactly what the consolidation removed, and collapsing the two is what finally
made summer-peaked mountain markets expressible at all.

**The seasonal profile is DERIVED FROM THE ZIP, at scoring time.** It describes a
MARKET, not a house — a cabin in Breckenridge follows the ski calendar whether or
not it is slopeside — so no PM is ever asked to classify a property, which is the
whole promise of the product. Two rules:

- **Resolved at read time, never written into the property on save.** Three paths
  already create a property (`createProperty`, `lib/properties/upsert-normalized.ts`,
  the geocoding backfill cron) and wiring a derivation into each is the drift this
  codebase keeps paying for. Deriving at read time also means adding a market to the
  table reaches every existing property on the next 2am run — no backfill, nothing
  to remember.
- **A ZIP maps to an ARRAY of profiles, and several legitimately map to two.**
  The Smokies ZIPs (Gatlinburg/Pigeon Forge/Sevierville) carry
  `['summer_vacation', 'fall_foliage']`. Where two of a property's windows cover the
  same date, `matchedWindow()` takes the HIGHEST-scoring one and never the sum —
  two profiles covering today describe one busy day, not two independent reasons
  for it. `springBreakScore` does the same across profiles.
- **`ZIP_SEASONAL_PROFILE` is keyed on FIVE-DIGIT ZIPs, never three-digit prefixes,
  and is partial by design.** 804xx is Breckenridge AND suburban Boulder; a prefix
  would score a Boulder rental as ski every day for four and a half months. An
  unmapped ZIP returns `'none'` and contributes 0 — the honest absence. Adding a
  market needs a real basis, never a guess from a neighbouring ZIP: a wrong profile
  does not fail loudly, it scores a property against the wrong calendar for months.

Two rules the scoring library carries that are not obvious from the schema:

- **Never add an LLM call or a traffic/events vendor to this module.** It is a
  pure deterministic scorer on purpose — auditable, free, and no "why did the
  AI say 94%" support burden. Local events are deliberately NOT built rather
  than faked with a PM-entered table: a mechanism nobody maintains is worse
  than an honest absence, and the whole feature exists to take upkeep OFF the
  PM. If it is ever built the mechanism is a paid demand-intelligence API or a
  public schedule pull.
- **`properties.state` and `properties.zip` are both free text**, and the live
  columns prove it: `AL` and `Alabama` for the same state; `36850-3722`,
  `TX 78703` and NULL in the ZIP column. `springBreakScore` normalises through
  `normalizeStateCode()` and the ZIP lookup through `normalizeZip()` for exactly
  that reason — either table keyed on the raw string silently scores 0 for most
  of the real portfolio.

### Stay Evidence Ledger (added 2026-10-14, phases 1 to 3)
```
evidence_events             — APPEND-ONLY ledger, one row per photo capture (photo_sealed),
                              vendor withdrawal (photo_withdrawn), generated claim packet
                              (packet_generated) and Freeze Watch proof (proof_of_care).
                              UPDATE and direct DELETE are rejected BY TRIGGER, so it holds for
                              the service role too; only the FK ON DELETE SET NULL shape and
                              org/property cascades pass. UNIQUE (org_id, bucket, storage_path,
                              kind) is the replay guard. Written ONLY through
                              lib/evidence/seal.ts sealPhoto(), which re-downloads the stored
                              object and recomputes SHA-256: hash_verified is true only when it
                              matches the hash taken on the device at capture. A mismatch is
                              sealed anyway and reported (losing the record is worse).
                              captured_at is the clock-corrected instant; the raw device claim
                              and measured skew are kept beside it. A device with a >24h skew
                              records provenance 'server' instead of a correction nobody
                              should believe. Photo columns elsewhere (photo_storage_path,
                              section_photo_path, photo_url, work_order_photos, inspection
                              photo_path) are UNCHANGED and remain the "current pointer"; the
                              ledger is the history, including retakes and withdrawals.
                              Storage objects are never deleted by this feature.
                              Inside a trigger pg_trigger_depth() is ALWAYS >= 1: a direct
                              DELETE arrives at depth 1 and an RI cascade at >= 2, so the
                              delete guard is "<= 1". An earlier "= 0" rejected nothing and
                              passed every text check; unit/evidence/ledger-triggers.test.ts
                              runs the real migration on a scratch Postgres to pin it. The FK
                              SET NULL exception is per column (exactly one FK non-null -> null,
                              everything else identical), never "all four copied from NEW".
                              No deny policies: authenticated holds only SELECT, and a policy
                              on a command without a grant fails policies_without_grant.
evidence_stay_brackets      — DERIVED and recomputable: which guest stay(s) an event brackets
                              (pre_stay / during_stay / post_stay). A pair turnover brackets TWO
                              stays. Single-column PK + UNIQUE pair, never a composite FK PK
                              (PostgREST junction trap). Re-derived by the rebracket cron when
                              turnovers.dates_changed_at moves past bracketed_at.
property_evidence_spots     — per-property high-claim photo spots (mattress, oven interior...),
                              injected into every turnover checklist as mandatory photo items
                              (lib/evidence/room-photos.ts) next to one "Room condition" doorway
                              shot per room section. SOFT-DELETE ONLY (is_active = false): a
                              claim_spot checklist item keeps its link to the spot. Items carry
                              checklist_instance_items.evidence_role / evidence_spot_id so a
                              packet pairs the same place across consecutive turnovers by role,
                              not by task text. The injected rows MUST carry the identical key
                              set as the regular item rows (PostgREST bulk-insert NULL-fills
                              missing keys and breaks NOT NULL).
organizations.claim_window_days — fallback claim window for platforms with no policy window of
                              their own. Airbnb and VRBO rules live in
                              lib/evidence/packet/deadlines.ts and are UNVERIFIED policy: confirm
                              against current host terms before trusting a countdown.
properties.freeze_threshold_f — Freeze Watch low (F); NULL = DEFAULT_FREEZE_THRESHOLD_F (28).
                              work_orders.source = 'freeze_watch' is unique per
                              (property_id, needed_by_date), which is what makes the cron's
                              retried insert collide instead of duplicating.
```

Claim packets render in Inngest (`evidence-packet`), upload to the private `evidence-packets`
bucket (service role only; members can SELECT) and record their own SHA-256 in the ledger. A
countdown only opens on a stay with a reason to file (flagged turnover or a crew_flag work
order), not on every Airbnb or VRBO stay. The packet cover carries the platform reservation
reference and never the guest's name or email, so it survives `guest_pii_anonymized_at`.

### GTM Agent Teams (added 2026-11-18: foundation, Rev Ops, Lead Gen. 2026-11-19: Sales Ops)
```
gtm_team_settings           — one row per team (manager, lead_gen, content_brand, sales_ops,
                              rev_ops) plus a 'global' master switch. EVERY ROW SHIPS DISABLED
                              and propose_only: turning an agent on is a deliberate admin act.
                              A team runs only when its own row AND 'global' are on, and a
                              MISSING row reads as off (isTeamRunnable in lib/gtm/policy.ts).
agent_tasks                 — the work queue AND the approval inbox. Teams hand work to each
                              other by writing rows here, never by calling each other.
                              depth is capped at 4 by a CHECK (a team creating work from work
                              another team created could otherwise do it forever). dedupe_key
                              is unique where set. requires_approval DEFAULTS true. Claiming is
                              the UPDATE (`WHERE status = 'pending'`), not the SELECT before it.
agent_usage                 — append-only model spend ledger; what makes a daily cap
                              enforceable. A retried step bills once via dedupe_key.
manager_decisions           — append-only log of every brief the manager wrote, with the
                              metrics it read. autonomy_at_run is stored so an observe-only
                              record can never be misread as something that acted.
```
**Platform-admin tooling, not tenant data: no org_id anywhere.** Every policy is
`is_platform_staff_admin()`, the same gate as `prospect_accounts`. `authenticated` holds
SELECT+UPDATE on settings and tasks (an admin decides; nothing else), SELECT only on usage and
decisions, and NO insert or delete anywhere: creation is the manager's and the teams' job,
through the service role. The Agents dashboard (`/admin/prospects?view=agents`) reads through the
admin's own RLS-enforced session, never the service role.

- **The manager is observe-only and `buildSettingsUpdate()` refuses to set it otherwise.** It
  reads the pipeline, queues and spend and writes a brief; it creates no tasks and touches no
  account. A scheduled run does nothing at all unless the master switch AND the manager are on
  (switching agents off stops the spend, full stop). A manual "Run manager now" always produces
  the deterministic facts, free, and adds a model paragraph only when the manager is on, under
  its cap, and keyed. **The facts are the brief; the narrative is optional decoration** and is
  handed counts only (`narrationFacts()` is an allowlist, pinned by a test).
- **Everything time-dependent is computed once inside the first Inngest step and passed along.**
  The function body re-runs from the top on every step, so a bare `new Date()` outside one is a
  different instant each pass. Caps reset on the Central Time day (`centralDayStart()`).
- **Decisions live in `lib/gtm/policy.ts` as pure functions** (is a team runnable, is a task too
  deep, is the budget spent, where does a finished task go). `finishStatus()` lets a propose-only
  team finish nothing itself whatever the task says: autonomy is the team-wide ceiling and the
  per-task flag can only ask for MORE review.
- **A spend cap fails CLOSED.** An unreadable ledger reads as over budget, a team with no settings
  row has no budget, a cap of 0 means "do nothing today" and an unknown model is priced at the
  dearest rate. Losing a usage row throws rather than under-counting.
- `types/database.generated.ts` now holds the REAL generated output for these four tables and the
  two RPCs (`gtm_dashboard_counts`, `gtm_sweep_stalled_tasks`): both migrations were applied to
  production and E2E on 2026-11-19 and the file was regenerated from production. The entries
  written ahead of the migration were line-for-line identical to the generator's, bar one line of
  formatting. The hand-written `GtmTeamSetting`/`AgentTask`/`AgentUsage`/`ManagerDecision`
  interfaces in `types/database.ts` were checked column-for-column against the live
  `db_type_shape_report()` and match.
- Enforced by `unit/guardrails/gtm-agent-boundaries.test.ts`: agent code (`lib/gtm/**`,
  `lib/inngest/functions/gtm-*.ts`) imports no email/SMS sender, writes no prospect table except
  from `lead-gen-apply.ts` (checks a decision, fills only empty fields, names no status, deletes
  nothing) and `queue-apply.ts` (checks a decision, names no stage but `queued`, guards its own UPDATE
  with a stage precondition, deletes nothing), never calls a bare `fetch()`, never deletes an
  account or sets won/lost/disqualified, and calls a model only from a file on the billed list (`narrate.ts`, `sales-ops-draft.ts`), and the Sales Ops draft handler must check the voice, bill the call and have no `execute` step. A team that genuinely needs one of those adds its file to the matching allowlist,
  with a reason, in the same change. Schema behaviour (depth cap, dedupe, append-only grants,
  non-admin sees nothing, the sweep) is pinned against a real Postgres by `unit/gtm/gtm-schema.test.ts`.

**The two teams built so far, and the shape every later team follows.** A team is a
`HandlerRegistry` (`lib/gtm/worker.ts`): per task type, `run()` does the work and returns a
PROPOSAL, and `execute()` carries out a proposal a person has approved. `workOne()` is the one
loop body they all share: it takes approved work before new work, and decides where output lands
(`completeTask` -> the inbox, `finishTask` -> done), so no handler can route its own output past
approval. `createTeamDrain()` (`lib/inngest/functions/gtm-team-drain.ts`) is the Inngest wrapper:
three triggers (`gtm/task.created`, `gtm/task.approved`, a 15-minute cron backstop since events
are hints), one step per unit of work, concurrency 1 per team. The step loop lives under
`lib/inngest/` because step tooling is banned in `lib/` elsewhere.

- **Rev Ops** (`lib/gtm/teams/rev-ops*.ts`) writes the Monday funnel report from numbers alone (no
  model) and changes nothing about any account. **Approving the report IS the handoff**: only then
  does it queue up to 10 Lead Gen tasks (`MAX_LEAD_GEN_HANDOFFS`) and up to 5 Sales Ops draft
  tasks (`MAX_SALES_OPS_HANDOFFS`, lower because each is something to READ), each itself
  propose-only, so every cross-team handoff has a human gate and the second approval (what to
  actually save, or whether the draft is any good) is still ahead. "Run report now" on its card refuses up front when it cannot run: a button that
  looks like it worked while the queue refused the task is worse than none.
- **Lead Gen** (`lib/gtm/teams/lead-gen*.ts`) reads a prospect's OWN website for public contact
  details and proposes them. No vendor, no model: `robots.ts` + `lead-gen-extract.ts` are pure and
  linear-time, because the input is a stranger's HTML and robots.txt (a regex built from either
  can hang the worker). It obeys robots.txt, identifies itself, reads at most 3 pages one at a time,
  never leaves the site, and goes through `safeFetch()`. A 5xx/429 throws so the task retries: a
  struggling site has not said "no contact details". "Nothing found" closes as done, since an empty
  proposal has nothing to approve.
- **`lead-gen-apply.ts` is the only file an agent writes prospect CONTACT data from, and `queue-apply.ts` is the only one that changes a STAGE** (see the queue bullet below). `lead-gen-apply.ts` refuses a task
  with no recorded `decided_at`, fills only EMPTY email/phone with an `UPDATE ... IS NULL` (a person
  can fill the field between approval and application, and theirs wins), never names a `status`,
  and leaves a history note saying a person approved it, never the value itself.
- **Sales Ops** (`lib/gtm/teams/sales-ops*.ts`) drafts outreach emails for a person to review and
  SEND THEMSELVES. It cannot send: nothing it imports can contact a prospect. Its `draft_outreach`
  handler has **no `execute` step on purpose**, and `claimNextTask()` takes a `types` filter so a
  worker never claims an approved draft (`executableTypes()` in `worker.ts`). Approval means "good
  to send"; the last step belongs to a person. A draft is only written for an account that has NOT
  replied (`draftEligibility()`, re-checked on the live row before spending a model call): once they
  answer, they need a person's reply, not a template. The model is never given an email address or a
  phone number, only who it is writing to.
- **Honesty is the top rule of the brand voice (draft-2, 2026-11-19), above style.** The founder's
  standing direction: the voice must be genuine and honest above all else. As code, in `checkDraft()`,
  a draft FAILS (it is not warned about) for: false familiarity ("I noticed", "I saw your", "as we
  discussed", any claim to have looked at their business or to know them), pressure ("urgent",
  "quick question"), a presumed problem ("you're losing", "you probably": we do not know their
  problems, so a draft asks and never tells), social proof ("our customers", "managers like you":
  none is cleared for citing), an unbacked number or saving ("save you hours", any percentage), and
  a missing sincere way out ("If this is not useful, tell me and I will stop"). Matching is on
  phrases and is a floor, not a definition of honest: a model can still be dishonest in words the
  lists do not name, so the founder's review of each draft stays the real gate. Add to the lists when
  a rejected draft shows a new way to do it.
- **Call briefs (`call_brief`, Sales Ops, 2026-11-19) prepare a person to phone a prospect; no agent
  ever calls anyone.** Built by the PURE `lib/gtm/teams/sales-ops-call-brief.ts` with NO model, on
  purpose: the temptation in a brief is to say what is wrong in someone's business, and the honest
  position is that we do not know. So each guess comes from a fact we hold (portfolio size band, the
  recorded system, a freeze-possible state, their title), states that fact as its `basis`, is worded as
  a QUESTION to ask and listen to, and points at an approved line in `PRODUCT_FACTS` by index (or says
  "listen only") rather than carrying free text about the product. The brief also lists what we do NOT
  know (inferred system, estimated size, a shared inbox, no phone) and where the contact details came
  from, so "how did you get my number?" has a true answer. Requested by a person ("Prepare call brief"
  in an account's edit window, `requestCallBrief`, one per account per Central Time day), approved in the
  inbox, then used from the Call briefs panel; "I called" (`markCallMade`) logs a `called` touch and
  moves an account only if it had not been reached (`statusAfterManualCall`). A brief is built for any
  open stage including `replied`, since that is who a person is about to call; only a closed account gets
  none. `sales-ops-calls.ts` has no `execute` step and `gtm-agent-boundaries` holds it, and the builder,
  to that (and to no database, network, sender or model). Stored output carries no phone or email.
- **Queue proposals (`queue_candidates`, Lead Gen, 2026-11-19) are how an account becomes ready for a
  first email.** Sales Ops drafts a first touch only for an account at `queued`, and nothing was moving
  accounts there (3,624 of 3,632 sat at `new`). Lead Gen now PROPOSES up to 10 accounts to queue
  (`lead-gen-queue.ts`, ranking in the pure `queue-candidates.ts`), Rev Ops asks for one proposal per
  weekly report, and the Lead Gen card has "Suggest accounts to queue". It proposes nothing while 10
  accounts are already queued. A person approves the list in the inbox; only then does `queue-apply.ts`
  move the stage, to `queued` and nothing else, in ONE UPDATE that carries its own precondition (a
  pre-queue stage, an email still present), so an account a person moved meanwhile is skipped. Queueing
  sends nothing: it makes the account eligible for the next report to ask Sales Ops for a draft, which a
  person still reviews and sends. **The criteria are the founder's (2026-11-19): an account qualifies only
  if it runs OwnerRez, or sits in a market on `LOW_COVERAGE_MARKETS`.** Everything else is never proposed,
  however well it ranks. Hygiene applies on top: a working, personal-looking email (a role inbox like
  `info@` is excluded, and an unknown `email_is_generic` reads as generic), a portfolio in 1 to 150 (200,000
  is a data error, past 150 is Enterprise), and a stage before `queued`. **`LOW_COVERAGE_MARKETS` ships
  EMPTY on purpose**: no account carries coverage data and guessing which markets have patchy service
  would put an unbackable claim in front of the approver, so it is a list the founder maintains, added on
  a real basis, the same rule as `ZIP_SEASONAL_PROFILE`. While it is empty only OwnerRez matches, and the
  proposal and the "nothing to propose" summary say so. The OwnerRez criterion is applied in the database
  (`.ilike('pms', 'OwnerRez')`), because a bounded read of the oldest accounts would never reach the 32 that
  match. Ranking within the qualifiers is by facts on the row (both criteria, a named contact, a size
  near 10 to 50) because the offline scorer has written no fit score yet (`score_a`, `score_b`, `track`,
  `bucket` and `gate` are all NULL). The proposal lists who, where and why and carries no email address.
  **WHO APPROVES: resolved 2026-12-02.** The founder decided the manager approves queue moves and the other
  routine worker output itself; see "The manager runs the loop" below. A person approves email drafts only.
- **Lead Gen does not read LinkedIn or Facebook, and should not.** Meta removed the Groups API for third
  parties on 2024-04-22, so there is no sanctioned way to read a group's feed or members, and LinkedIn's
  User Agreement (section 8.2) bans scraping and automation, public data included, with no groups API at
  all. Third-party scrapers exist (several are reachable through Firecrawl) but they work by breaking
  those terms, put the founder's own accounts and the product's name at risk, and cannot see private
  groups without membership. It also conflicts with Lead Gen's rules (obey robots.txt, identify itself,
  read a prospect's own site) and with the honest-voice rule: reading groups as a logged-in member and
  reaching out from what was read is the opposite of "say who you are and why you are writing". What
  fits instead: a person reads the groups they already belong to and pastes a post or a note onto the
  account, which the call brief already quotes.
- **Manager instructions (2026-11-23): a person replies to a brief and the manager proposes; over time a
  person can let it repeat what it has learned.** `manager_instructions` (one row per reply or standing run)
  and `manager_playbook` (one row per instruction type, `standing` defaults false). A reply is read by ONE
  billed model call (`lib/gtm/manager/interpret.ts`, Haiku, `tool_choice: auto`) that can only CHOOSE from the
  catalog in `lib/gtm/manager/instructions.ts` (`requeue_failed`, `run_funnel_report`,
  `propose_queue_candidates`, `redraft_rejected`, `enrich_ownerrez`, `draft_meeting_requests`; the last three take an
  optional count, clamped to 5, 10 and 5 by `ACCOUNT_BATCH_MAX`); `readInterpretation()` drops anything else and regenerates the summary a person
  approves, so the words are ours, not the model's. The proposal sits on the row until a person approves it in
  the dashboard (`decideManagerInstruction`), and ONLY that approval carries it out, through
  `lib/gtm/manager/apply.ts`, the single place an instruction becomes work. Every action only queues a task
  (`enqueueTask`, always `requiresApproval: true`) or puts a failed one back with a status-guarded UPDATE, so
  even a manager acting alone hands a person something to read before anything moves. **None of the three can
  send, call, text, close or delete, and adding an action to the catalog is the decision to let it run
  unattended once granted, so it needs a reason.** The manager's `autonomy` stays `propose_only` and
  `buildSettingsUpdate()` still refuses to change it: a standing permission is a separate, per-type grant.
  **Learning** is a pure function of the history (`learnFromHistory`): a person's decisions teach it, on their own
  replies AND on the manager's plans (a rejection of its own plan is the clearest "no"), a reply
  it could not read is neither approval nor rejection, and the rhythm is the median gap between the DAYS a person
  approved on (three clicks one afternoon are one day), clamped to 1-14 days, default 7. It OFFERS a type once
  approved 3 times on 2 different days with no rejection (`mayOfferStanding`); the grant is the person's click
  (`setStandingPermission`), and the same rule is re-checked server-side so a hand-built request cannot grant a
  type nobody approved. `cron-gtm-manager-standing` (7:30am CT) repeats a granted type when its rhythm says it is
  due, and holds back while 10 or more items already wait for a person. Nothing in agent code may write
  `standing: true` (`gtm-agent-boundaries`). `authenticated` has SELECT only on both tables, so every write goes
  through a Server Action after `requirePlatformAdmin()` or an Inngest step. A proposal stuck in `applying` (a
  process that died mid-apply) is not swept yet.
  **A reply with several parts is answered in parts (2026-11-23).** The model proposes the actions that cover
  what it can and lists every other part in `unmet`; nothing is dropped silently and one uncovered part no
  longer refuses the whole reply. `unmet` is stored on the row (`manager_instructions.unmet`), shown on the card,
  and tallied (`tallyUnmet`, repeats of the same words, so it under-counts) into the "Asked for, but it cannot do
  yet" list: that list is the evidence for which action to build next. The model is also handed live COUNTS
  (`InstructionFacts`, `lib/gtm/manager/facts.ts`: failed tasks by team, accounts with a rejected draft, OwnerRez
  accounts with no email, items waiting) and never an account, a contact or a note, so a proposal can be specific
  and "what would help?" has an answer. `redraft_rejected` reuses the rejection notes Sales Ops already feeds
  into every draft (`loadRejectionFeedback`), skips an account with a draft waiting or that has left the
  draftable stages, and keys per account per day so it bypasses the 14-day Rev Ops dedupe on purpose.
  `enrich_ownerrez` reads `pms ILIKE 'OwnerRez'` in the database and uses Rev Ops's own enrich dedupe key, so an
  account both paths pick is queued once. `apply.ts` may READ prospect tables to choose accounts and may not
  write them (`gtm-agent-boundaries`). **The weekly Rev Ops handoff is OwnerRez-first** (`ownerrezFirstPool`: a
  second database read, not a sort, for the same reason the queue proposal filters in the query): OwnerRez is the
  founder's priority outreach, so it leads without anyone having to ask.
- **Meeting requests for a list a person supplied (2026-11-24).** The founder pastes or links a list of
  accounts (the first was 22 OwnerRez operators in AL, GA, TN and the Florida Panhandle). Someone loads them
  into `prospect_accounts` by hand, outside the agents, with `source = 'founder_list_<date>'` and `pms =
  'OwnerRez'`, and queues Lead Gen enrichment (`origin = 'human'`). The `draft_meeting_requests` action then
  asks Sales Ops (`draft_outreach` with `input.intent = 'meeting_request'`) for a first email that asks to meet
  face to face, for up to 5 list accounts that have an email and no open draft. **The queue step is skipped for
  these accounts on purpose and only for them**: `draftEligibility(target, 'meeting_request')` also accepts
  `new`, `researching` and `needs_contact_info`, because the founder chose the accounts and every draft still
  needs approval and is still sent by a person. It still refuses replied, in-conversation and closed accounts,
  a missing email and a bounce. The action only READS prospects (`source LIKE 'founder\_list\_%'`) and
  `gtm-agent-boundaries` holds it to that. The voice (`draft-5`) gained `meeting_ask` (a meeting request that
  never asks to meet in person fails) and `invented_visit` (any draft claiming the sender will be in their area,
  nearby or can drop by fails, because nothing says so). The ask is also in the prompt: let them choose when and
  where, no date, no length, never "quick". Its trigger is `schedule`, so the morning plan never proposes it
  unprompted. Migration `20261124180000` widened the playbook CHECK.
- **The manager takes the initiative, and how far that goes (2026-11-24). The founder's goal is a manager
  that runs and coordinates the agents on its own; this is the staircase toward it, and the order is the point.**
  **Built:** (1) a person's replies, read into proposals; (2) a per-type standing grant, per type revocable;
  (3) **a morning plan** (`cron-gtm-manager-plan`, 7:20am CT, `lib/inngest/functions/gtm-manager-plan.ts`): the
  manager reads the day's counts and PROPOSES, as one `manager_instructions` row with `source = 'manager'`,
  the instruction types the pipeline calls for, decided in the same card and by the same
  `decideManagerInstruction` as a reply; (4) **triggers** (`lib/gtm/manager/triggers.ts`): a type comes due on a
  CONDITION (failed tasks exist; accounts have a rejected draft and Sales Ops is not already full; OwnerRez
  accounts lack an email and Lead Gen is not already full), each with a minimum gap, or on a SCHEDULE (the
  funnel report and queue proposal, which Rev Ops already owns weekly). **One definition of "warranted" serves
  both readers**: the plan proposes a warranted type a person has not handed over, and a standing run executes a
  warranted type a person has. They cannot disagree. Deterministic, no model, every condition names the count it
  read. The plan stays quiet while the inbox holds 10 or more items, while a previous plan is still unanswered,
  for a type a person rejected in the last 7 days, and for a type already handed over; it proposes at most 3.
  The standing runner stops at `MANAGER_DAILY_ACTION_CAP` (8) runs a Central day (raised from 6 on 2026-12-02 when a seventh type was added). A condition that stays true is
  acted on at most once per minimum gap, so a task that keeps failing is retried daily (bounded by that gap, the
  25-task cap and the team caps) rather than every run; a per-task retry count would need a column and is not built.
  **Not built, in order, and each needs the one before it to have held:** (5) an approve and reject rate per
  worker task type on the dashboard, as EVIDENCE of which outputs a person accepts nearly every time (the same
  shape as Draft quality: it reports and draws no conclusion); (6) BUILT 2026-12-02 by the founder's own
  decision, ahead of (5) and narrower than first described: see "The manager runs the loop" below; (7) outcome tracking (replies, meetings per action) reported as evidence, never as an
  automatic weight change, like the friction loop.
  **Rules that do not move without a design re-review with the founder:** the catalog is the ceiling, and every
  action only queues work; **no agent contacts a person, ever, until the two open decisions below are made on
  purpose** (sending from inside FieldStay, and any voice path); the manager's `autonomy` stays `propose_only`
  and a grant is per type; nothing in agent code writes `standing: true`; the master switch stops everything; a
  cap fails closed; **an email draft is approved by a person, never by the manager.**
- **The manager runs the loop (2026-12-02): the founder's decision, and the only thing a person approves now is
  an email draft.** Four parts, each pinned by a test:
  (1) **The manager approves routine worker output itself** (`MANAGER_APPROVED_TASK_TYPES` in `lib/gtm/policy.ts`:
  `enrich_account`, `queue_candidates`, `weekly_funnel_report`, `call_brief`, each safe for a stated reason in
  that file). The worker does it right after a task lands in `needs_approval` (`approveRoutineOutput` in
  `worker.ts`), and a daily sweep (`approve-routine` step of `cron-gtm-manager-standing`) clears anything that
  slipped past or was already waiting. Both go through `approveAsManager()`/`approveRoutineBacklog()` in
  `tasks.ts`, the ONLY agent code allowed to write an approved status (`gtm-agent-boundaries`). The decider is
  recorded as `decided_by = NULL` with `decision_note = MANAGER_APPROVAL_NOTE`; the UPDATE guards on
  `status = 'needs_approval'`, so a person who decided first is never overwritten, and a person can still cancel
  an approved task before it runs. There is no hold window (the founder asked for hands-off).
  (2) **It pauses itself.** If 3 of its last 10 settled approvals then FAILED (`autoApprovalPaused`), it stops
  approving until a person looks; the proposals simply wait in the inbox. It also does nothing while the master
  switch or the manager is off.
  (3) **Daily draft limit: `DAILY_DRAFT_CAP` (6), enforced in `enqueueTask()`** for `draft_outreach` created by
  anything but a person: at most 6 started per Central day AND at most 6 waiting on a person (needs approval, or
  approved and not yet sent). A person asking for a draft by hand is exempt. The refusal is `draft_cap`.
  (4) **Every manager action is a standing permission, and the founder granted them all in one sentence.** The
  grant is data in `20261202180000_manager_runs_the_loop.sql` (`granted_by` is the first `platform_staff` admin), because nothing in agent code may write `standing: true`. Each is still revocable per type from the
  dashboard. A seventh type, `draft_first_touch`, drafts a first email for `queued` accounts (OwnerRez first)
  up to the day's allowance, and `draft_meeting_requests` and `propose_queue_candidates` became CONDITION
  triggers, so the daily loop is: enrich (OwnerRez without an email) -> Lead Gen proposes `queued` accounts when
  fewer than 6 are ready -> drafts for the founder's own list first, then queued accounts, within the limit.
  Facts the conditions read: `queuedReadyAccounts`, `founderListReadyAccounts`, `draftAllowance`.
  Still true: no agent sends, calls or texts anyone. Approving a draft means "good to send"; the person sends it.
- **"They replied" (`markProspectReplied`, 2026-11-19) is how a reply gets into the system, because
  nothing reads an inbox.** Email goes out from the founder's own mailbox, so a prospect's answer
  reaches FieldStay only when a person says so (a button in an account's edit window, with an optional
  note of what they said). It moves the account to `replied` only if it was still waiting on an answer
  (`statusAfterReply`: a reply must not drag a meeting or a trial back a stage, and a closed account is
  refused), stamps `last_touch_at`, logs a `replied` touch, and CANCELS every `draft_outreach` for that
  account still pending, in the inbox or approved in "Ready to send" (`cancelInFlightDrafts`, using the
  same statuses as the cancel decision). The account is written FIRST so nothing new is drafted, and a
  failure to stop the drafts is reported rather than hidden. A draft a worker is writing at that moment is
  not cancelled: the handler re-checks the live account before spending a model call and finds it in
  conversation. Call briefs are deliberately left alone. The audit row carries counts only, never the
  note, which is the prospect's own words. Setting the status to Replied in the edit dialog still works
  but does none of the draft-stopping, which is why this exists.
- **OPEN DECISION: AI voice calling is NOT built and is not recommended.** The FCC's February 2024
  ruling treats an AI-generated voice as an "artificial or prerecorded voice" under the TCPA, which
  needs the called party's prior express (written, for telemarketing) consent, and the B2B exemption
  from the Do Not Call registry does not lift that for a small manager's cell phone. If voice is ever
  added, the first step is a human click-to-call through Telnyx Call Control (the founder dials, FieldStay
  bridges and logs), behind its own env gate and a single chokepoint file like `lib/sms/telnyx.ts`, and
  the calling number needs STIR/SHAKEN attestation and Branded Calling first. Get legal review before
  any AI-voice path, and never let agent code import a dialer.
- **Brand voice is code, in `lib/gtm/brand/voice.ts`, and it is a DRAFT.** It was derived from the
  homepage copy and the house rules (no em dash, no stated pricing), NOT reviewed by the founder;
  `VOICE_GUIDE_STATUS` says so and the dashboard shows it, so nobody mistakes drafts flowing for an
  approved voice. Two halves: tone guidance goes into the prompt and can be ignored; `checkDraft()`
  is the HARD gate and cannot. Every draft passes it before anyone is asked to read it. A draft that
  fails gets ONE correction call with exactly what broke; one that still fails is a failed task with
  the rule names in its error, never a rule quietly waived. Both calls are billed (`recordUsage`,
  keyed per attempt) because the money is spent either way. `PRODUCT_FACTS` is the only thing a draft
  may claim about the product, since a model will invent a feature and a sent email cannot be taken
  back. `PRODUCT_FACTS` is order-sensitive: the call brief points at a fact by index. The founder
  confirmed the facts on 2026-11-19 (inspections with immutable records, sealed photos for damage
  claims, automatic or suggested crew scheduling). A draft may link only to a page in `LANDING_PATHS`
  (the segment pages /ownerrez, /hospitable, /strops, /hosts plus the overview; no comparison or pricing pages in cold outreach), because a model invents plausible URLs; add a page there
  when one is published. The sender may claim only `SENDER_FACTS` (has done turnovers, nothing more).
  Bump `VOICE_GUIDE_VERSION` when either half changes: every draft stores the version it was
  written under. The founder's rejection notes are fed back into the next draft's prompt.
- **"Ready to send" and "Draft quality" on the dashboard.** An approved draft waits for a person to
  copy it into their own mailbox; "I sent this" (`markDraftSent`) closes the task with an UPDATE that
  only matches while it is still `approved` (a double click records one send), stamps
  `last_touch_at`, logs an `emailed` touch, and moves the account to `emailed` ONLY if it had not
  been reached yet (`statusAfterManualSend`): a follow-up must never push an account that replied
  back to `emailed`. Draft quality is the record of approved/rejected/sent and the founder's notes
  over 30 days. It reports what happened and draws no conclusion: it is the evidence for the question
  of when sending from inside FieldStay would be safe.
- **OPEN DECISION: sending from inside FieldStay is NOT built, and is not just a code change.** The
  founder wants it eventually, once the voice is satisfactory. Before it is built, decide: (1) the
  stack table says Resend is "transactional only, never marketing", and cold outreach to people who
  never signed up is not transactional, so either that rule changes deliberately or a different
  sending path is chosen; the existing commercial emails (`onboarding-drip`, `email-trial-lifecycle`)
  go to people who signed up and are a different obligation. (2) Prospecting email needs a
  postal address, an unsubscribe that is honored (`lib/email/unsubscribe.ts` covers signed-up users
  only), and a suppression list. (3) A track record on the Draft quality panel that the founder
  actually trusts. When built, the send is a PERSON'S click through a Server Action, never an agent:
  `gtm-agent-boundaries` forbids an agent from importing a sender, and that stays.
- **`failTask` takes `resumeTo`.** A task that fails while APPLYING an approved proposal goes back to
  `approved`, not `pending`, or it would redo the research and ask for the same approval twice. The
  stall sweep does the same via `decided_at` (migration `20261118130000`, which replaces the function
  from the first migration: apply them in order, and never re-run the first one on its own after the
  second, since its `CREATE OR REPLACE` would put the old sweep back).

### Supporting
```
system_job_runs             — Inngest run ledger. Written ONLY by
                              lib/inngest/functions/cron/job-run-recorder.ts, which
                              subscribes to Inngest's built-in
                              `inngest/function.finished` (once per run, guaranteed —
                              the middleware `finished` hook is NOT). Read by
                              cron/watchdog.ts to detect jobs that have gone silent.
                              Unique on (run_id, function_id), NOT run_id alone.
                              function_id is stored BARE (`cron-daily-wrapup`), with
                              Inngest's `fieldstay-` prefix stripped — WATCHED_JOBS
                              is written in bare ids and the two must agree
org_milestones              — key-value store for org state flags + async job results
                              Polled by the UI to surface Inngest job completions
audit_events                — append-only audit log
push_subscriptions          — PWA push notification endpoints
oauth_states                — CSRF state tokens for OAuth flows
notifications                — in-app notification bell event log (added 2026-07-15).
                              Has type, title, subtitle, href, severity
                              (red|amber|green|blue), dedupe_key (unique when
                              NOT NULL — cron/retry idempotency), read_at.
                              System-inserted only (service role from Inngest);
                              org members can SELECT, and UPDATE only read_at —
                              a COLUMN grant (20260824001028), not merely RLS,
                              since RLS scopes rows and has nothing to say about
                              columns. Superseded 7 PM email categories — see
                              lib/notifications.ts.
notification_digest_state    — per-org/category snapshot for the daily 6pm PM
                              wrap-up digest (added 2026-07-16). PK
                              (org_id, category), snapshot jsonb. Used by
                              diffDigestSnapshot() to show new/unchanged/
                              removed items vs. yesterday. SERVICE-ROLE ONLY —
                              org members have no RLS policy at all (the
                              read policy was dropped by
                              20260730104000_grant_authenticated_and_drop_dead_policies.sql;
                              nothing but lib/inngest/helpers.ts ever read it).
                              Listed in check-db-invariants.mjs's
                              SERVICE_ROLE_ONLY_TABLES, so the policy-less
                              state is deliberate rather than a missed table.
```

`powersync_crew_*` tables from the original PowerSync sync layer (replaced by
Dexie.js) were fully dropped by `20260611063549_drop_powersync_helper_views.sql`
and `20260622123556_drop_dangling_powersync_crew_sync_triggers.sql` — they no
longer exist in the live schema at all, not merely "unused." Do not reference
them in any form.

### Guidebook & Guest Messaging
```
guidebook_configurations    — per-org guidebook settings, sponsor tier config,
                              grace period state, gap night messaging settings
guidebook_property_configs  — per-property guest-facing content: WiFi, check-in
                              instructions, house rules, checkout instructions
guidebook_sponsors          — local business sponsors with offer details, slot type,
                              media kit token, Stripe subscription tracking
guidebook_guest_sms_optins  — guest SMS consent records with TCPA audit fields.
                              UNIQUE(booking_id). Scoped to phone_e164 globally
                              for STOP compliance (not per-org)
stay_extension_requests     — gap night offer tracking. UNIQUE(booking_id).
                              status: pending | accepted | declined
crew_feedback               — crew-submitted app feedback. Inserted via service
                              client through /api/crew/feedback only
```

---

## All Enum Types (Use Exact Values)

```typescript
member_role:       'admin' | 'manager' | 'crew' | 'viewer' | 'owner'
turnover_status:   'pending_assignment' | 'assigned' | 'in_progress' |
                   'completed' | 'flagged' | 'cancelled'
wo_status:         'pending' | 'quote_requested' | 'assigned' |
                   'in_progress' | 'completed' | 'cancelled'
wo_category:       'hvac' | 'plumbing' | 'electrical' | 'appliance' |
                   'cleaning' | 'landscaping' | 'roofing' | 'flooring' |
                   'windows_doors' | 'pest_control' | 'pool' | 'structural' |
                   'general' | 'other'
wo_source:         'manual' | 'maintenance_schedule' | 'crew_flag' | 'guest_report'
priority_level:    'low' | 'medium' | 'high' | 'urgent'
vendor_specialty:  'plumbing' | 'electrical' | 'hvac' | 'landscaping' |
                   'cleaning' | 'pest_control' | 'pool' | 'roofing' |
                   'general' | 'other'
compliance_doc_type: 'coi' | 'workers_comp' | 'business_license' |
                   'contractor_license' | 'bonding' | 'other'
po_status:         'draft' | 'sent' | 'acknowledged' | 'ordered' |
                   'received' | 'cancelled'
txn_type:          'revenue' | 'expense'
txn_category:      'booking_revenue' | 'cleaning_fee' | 'maintenance' |
                   'restock' | 'utility' | 'insurance' | 'supplies' | 'other'
schedule_frequency: 'weekly' | 'biweekly' | 'monthly' | 'quarterly' |
                   'semi_annual' | 'annual'
asset_type:        'hvac' | 'water_heater' | 'roof' | 'refrigerator' |
                   'washer' | 'dryer' | 'dishwasher' | 'microwave' |
                   'oven_range' | 'pool_pump' | 'hot_tub' | 'garage_door' |
                   'smart_lock' | 'deck_structure' | 'electrical_panel' |
                   'plumbing_system' | 'septic_system' | 'well_pump' |
                   'generator' | 'solar_system' | 'other'
macrs_class:       '5_year' | '15_year' | '27_5_year' | '39_year' | 'section_179'
inventory_category: 'paper_goods' | 'cleaning' | 'kitchen' | 'bath' |
                   'laundry' | 'outdoor' | 'bedroom_linens' |
                   'maintenance_safety' | 'guest_experience' | 'technology' |
                   'bedroom' | 'other'
booking_source:    'airbnb' | 'vrbo' | 'booking_com' | 'direct' | 'manual' | 'other'
booking_status:    'confirmed' | 'cancelled' | 'blocked' | 'tentative'
org_plan:          'starter' | 'growth' | 'pro' | 'enterprise'
crew_role:         'cleaning' | 'landscaping' | 'maintenance' | 'general'
```

---

## Code Patterns — Follow These Exactly

### Authentication (Server Actions & Route Handlers)
```typescript
// Every server action that touches org data starts with this
import { requireOrgMember } from '@/lib/auth'

export async function myServerAction(data: MyInput) {
  const { user, supabase, membership } = await requireOrgMember()
  // user.id            ← authenticated user UUID
  // membership.org_id  ← their organization
  // membership.role    ← 'admin' | 'manager' | 'crew' | 'viewer' | 'owner'
  // membership.org     ← { name, plan, plan_status, max_properties, trial_ends_at }
  // supabase           ← scoped to authenticated user (RLS enforced)
  //
  // ⚠️  OrgMembership has NO user_id field.
  //     Use user.id for the authenticated user's UUID — never membership.user_id
}
```

### Supabase Clients
```typescript
// In server actions and route handlers — RLS enforced via auth cookie.
// ASYNC: it awaits next/headers' cookies(). And note the name — the wrapper
// we export is createClient(); `createServerClient` is @supabase/ssr's, which
// this module imports internally.
import { createClient } from '@/lib/supabase/server'
const supabase = await createClient()

// Usually unnecessary in a Server Action: requireOrgMember() hands back a
// client already scoped to the caller's session.

// In Inngest steps and admin operations — bypasses RLS intentionally.
// The context argument is REQUIRED (compile-time only, runtime ignores it):
// it forces every call site to name why the RLS bypass is justified.
// See the ServiceRoleContext type in lib/supabase/server.ts for all
// variants and when each applies.
import { createServiceClient } from '@/lib/supabase/server'
const supabase = createServiceClient({ authorizedBy: membership })   // server actions (from requireOrgMember/requireOrgRole)
const supabase = createServiceClient({ system: 'inngest:my-function' })      // Inngest steps/crons
const supabase = createServiceClient({ crew })                       // crew routes (from requireCrewMember)
const supabase = createServiceClient({ authenticatedUser: user })    // self-scoped session routes
const supabase = createServiceClient({ publicSurface: 'owner-portal' })      // token-gated/webhook routes that validate in-file
```

### Dexie — Client-Side Data Access (Crew PWA)
The crew PWA (`app/crew/*`) is local-first. PowerSync was the original design
and is **fully gone** — no dependency, no `lib/powersync/` directory, no
`powersync_crew_*` tables, and as of 2026-07-27 no references left in
`lib/dexie/*` comments either. The sync layer is a hand-rolled Dexie
(IndexedDB) cache plus a local mutation outbox:

- `lib/dexie/schema.ts` — `FieldStayDexie`, the Dexie database class. Table
  shapes mirror the Supabase tables they cache. Get an instance via
  `getDexieDb(userId)`.
- `lib/dexie/context.tsx` — `DexieProvider` pulls turnovers/properties/
  inventory/checklists from Supabase into Dexie tables on an interval
  and on reconnect; client components read from Dexie, never from Supabase
  directly.
- `lib/dexie/syncService.ts` — `enqueueMutation()` queues a local write into
  the `mutations` outbox table and fires `SyncEngine.processOutbox()` in the
  background, which drains the outbox in insertion order and pushes each
  mutation to Supabase (or a Route Handler, for flows like turnover
  completion that need server-side side effects), retrying on failure and
  stopping the drain on first error so later mutations against the same
  record aren't applied out of order.

**Two conventions every crew-side write and cached table must satisfy**
(both added after the 2026-07-30 pre-launch audit found them violated across
almost the whole crew surface):

- **An upload builder may only write a column the mutation actually carried.**
  Inside a Supabase update payload built from an outbox mutation, a field is
  assigned from `payload.<x>` only behind an explicit `'<x>' in payload`
  presence check. `completed_at: payload.completed_at ?? null` writes a real
  NULL when the mutation never mentioned the field — photo-sync's
  photo-only PATCH wiped the completion timestamp off items that were still
  `is_completed = true`, and it failed silently because the write succeeded.
  (`undefined` is harmless — JSON drops it; `?? null` is the bug.) Enforced by
  `unit/guardrails/upload-payload-null-fields.test.ts`.
- **Every cached table is bounded, and every dead-letterable mutation is
  visible.** A Dexie-cached Supabase table is either reconciled at pull time
  (the sync function bulkDeletes ids no longer present) or pruned by
  `lib/dexie/prune.ts` — `messages` grew forever at 500 rows a pull. And every
  member of the `MutationTable` union must have a retry affordance in
  `app/crew/_components/failed-sync-banner.tsx`: a mutation that dead-letters
  where no crew member can see it is work silently thrown away. BOTH outboxes
  (`mutations` and `pending_photo_uploads`) need a dead-letter query AND a
  stalled-queue query there — a transport failure never sets `failed`, so the
  stalled surface is its only visible one. Enforced by
  `unit/guardrails/crew-dead-letter-coverage.test.ts`.
- **The optimistic local write and its outbox row commit in ONE Dexie
  transaction.** Use `writeAndQueue()`/`enqueueMutationTx()` (`lib/dexie/
  helpers.ts`, `lib/dexie/syncService.ts`) — never a bare `table.update()`
  followed by a separate `enqueueMutation()`. As two transactions, a PWA
  reclaimed between them left the cache updated with nothing queued to send
  it, and no delta pull corrects that because the server row's `updated_at`
  never changed. Nothing async-external may go inside the block: an IDB
  transaction auto-commits the moment an await leaves it, so the
  `processOutbox()` kick stays outside.
- **Abandoning a queued mutation rewinds the cursor that was masking the
  server row.** `discardFailedMutation()` and `pruneExpiredDeadLetters()` call
  `invalidateCursorsFor()`. While a mutation is queued, `shadow.ts` replays it
  over every pull AND `advanceCursor()` moves past the server row it masks —
  drop it without rewinding and the delta filter skips that row forever.
  `forceFullCrewResync()` is the whole-cache version, for a device that has
  already diverged.
- **`failed` is `0 | 1`, never a boolean** (`DeadLetterFlag`, now in
  `lib/dexie/outbox-primitives.ts`). IndexedDB has no boolean key type, so a
  boolean `failed` is silently absent from its index and every dead-letter query
  degrades to a full scan — three of which are `useLiveQuery`s live on every
  crew screen, over a table written on every checklist tick. Truthiness checks
  (`!m.failed`) are unaffected; only literal `true`/`false` writes. Enforced by
  `unit/guardrails/dead-letter-flag-type.test.ts` — which exists because the
  rule was stated here, paid for twice in crew schema upgrades 9 and 10, and
  the SHARED `outboxEngine.ts` had drifted straight back to `failed?: boolean`.
- **An outbox surface builds on `lib/dexie/outboxEngine.ts`; it does not fork
  it.** The crew PWA, the vendor work-order portal and (per
  `docs/INSPECTIONS_SPEC.md` §8) the dashboard all share that drain loop —
  offline gate, cross-tab lock, strict in-order stop, backoff, transport
  failures that cost no retry budget, dead-letter rather than delete. Anything
  it needs goes in `lib/dexie/outbox-primitives.ts`, a LEAF module with no
  imports; the engine may not import `syncService`/`schema`/`context`, which are
  crew-surface modules. Both rules are in the same guardrail. The point is that
  joining stays cheaper than forking: those behaviours were each paid for with a
  production bug, and a second outbox means paying for them twice.

- **The crew cache has a retention horizon, and its trigger is the CURSOR, not
  completion.** `pruneSettledChecklistItems()` (`lib/dexie/prune.ts`, called
  from `pruneLocalCache` so it runs on every resync) sheds
  `checklist_instance_items` for checklists whose `completed_at` is older than
  `cursor:checklist_items`. Three things about it are non-obvious and each was
  paid for before the code existed:
  - **Never shed the TURNOVER row.** `partitionByKnown()` reclassifies an id
    the device no longer holds as `fresh`, and fresh ids are pulled WITHOUT a
    cursor — so the row and its whole checklist return on the next sync, every
    sync. Items have no such path (`fetchWithCursorSplit` splits on turnover
    id, never item id), which is exactly why shedding items is durable and
    keeping the turnover is what makes it durable.
  - **`completed_at < cursor`, never `status === 'completed'`.**
    `advanceCursor` stores `max(updated_at) − CURSOR_OVERLAP_MS`, so a
    just-completed turnover sits INSIDE that overlap: purge it and the next
    delta returns all of its items, and the pass after purges them again — a
    permanent loop on the most recent job. Comparing against the cursor states
    "the next pull will not return these" once, derived, instead of adding a
    settle constant that would have to track `CURSOR_OVERLAP_MS` by hand.
  - **Retain anything with unsent work, in EITHER outbox and in every state.**
    photo-sync resolves a queued photo's storage org prefix by walking
    `checklist_instance_items` → `checklist_instances` → `org_id`; shed that
    item row and `orgPrefixedUploadPath` returns null, which dead-letters the
    photo. A transport failure never sets `failed`, so filtering to pending
    rows would retain the cache for the writes that are fine and shed it for
    the ones that are not.
  Enforced by `unit/guardrails/crew-cache-retention.test.ts`; the before/after
  behaviour is in `unit/dexie/crew-cache-retention-behaviour.test.ts`, which
  characterizes the sync path and should FLIP rather than be deleted when one
  of its holes is closed.

- **The assignment scope has a horizon: `CREW_SCOPE_HORIZON_DAYS` (45), in
  `lib/dexie/sync/turnovers.ts`.** The purge above bounds the checklist items;
  this bounds the turnover and instance rows, and the round trips a resync
  spends fetching them. `fetchAssignedTurnoverIds` filters
  `turnover_assignments` through a `turnovers!inner(checkout_datetime)` embed,
  so the cut is SERVER-side — filtering on the device would fix the cache size
  and none of the round trips. Three constraints:
  - **It MUST exceed `DEAD_LETTER_RETENTION_DAYS`**, and the guardrail asserts
    that rather than trusting the comment. A dead letter lives 30 days so a
    crew member can still see and retry it; a horizon of 30 would shed the
    turnover it belongs to at the same moment. Setting them equal is the
    plausible-looking change this catches.
  - **The past only — never an upper bound.** A turnover months out is still
    theirs to prepare for; an `lte` here takes a future job off the device
    before they ever see it.
  - **`reconcileRemovedTurnovers` retains anything with unsent work**, however
    it became a candidate (unassigned, or simply old). The horizon is not
    sufficient on its own: 30 days bounds a DEAD-LETTERED row, and a stalled
    transport failure has no expiry at all. That delete takes the turnover, its
    instances and its items together.
  `checkout_datetime` is NOT NULL in the live schema, which is what makes the
  `.gte` safe; if that ever changes, the filter starts shedding those turnovers
  from every device and nothing says so.

**Crew Sync v2 coverage convention** (`docs/CREW_SYNC_V2_PHASES.md` section 5e):
every Supabase-backed table the crew PWA caches in Dexie is covered by the
safety poll (the full `resync()`/`resyncV2()` covers all of them); every such
table must ALSO either have a broadcast trigger in the crew-sync trigger
migration (`supabase/migrations/*crew_sync_broadcast_triggers.sql` — low-
latency entities) or be explicitly listed in the `SAFETY_POLL_ONLY` allowlist
in `unit/guardrails/crew-sync-coverage.test.ts`. This is a union check, not
exclusive-or — a broadcast-triggered table is deliberately covered by both
mechanisms, the poll being the correctness backstop. A new cached table must
be added to `CREW_SYNCED_TABLES` or `LOCAL_ONLY_TABLES` in
`lib/dexie/schema.ts` in the same PR that adds it, and (if synced) placed in
either `TRIGGERED_TABLES` or `SAFETY_POLL_ONLY` in the guardrail test —
`crew-sync-coverage` fails CI otherwise.

```typescript
// Client components read from the local Dexie cache, not Supabase directly
import { getDexieDb } from '@/lib/dexie/schema'
import { useLiveQuery } from 'dexie-react-hooks'

function MyComponent({ userId, propertyId }: { userId: string; propertyId: string }) {
  const turnovers = useLiveQuery(
    () => getDexieDb(userId).turnovers.where({ property_id: propertyId }).toArray(),
    [userId, propertyId],
  )
}

// Writes go through enqueueMutation(), which queues to the local outbox and
// syncs to Supabase in the background — this is the core local-first pattern
// for the crew PWA, never short-circuit it with a direct Supabase write.
import { enqueueMutation } from '@/lib/dexie/syncService'
await enqueueMutation(userId, 'turnovers', turnoverId, 'PATCH', { status: 'in_progress' })
```

The rest of the app (PM dashboard) reads Supabase directly via Server
Components/Server Actions per the patterns above — Dexie is scoped to the
crew PWA only.

### Inngest Functions

**File location:** ALL Inngest functions live at `lib/inngest/functions/`.
**Never** create them at `inngest/functions/` — that path does not exist in this repo.

```typescript
// Correct import path — always lib/inngest/functions/
import { myFunction } from '@/lib/inngest/functions/my-function'

export const myFunction = inngest.createFunction(
  { id: 'my-function-id', name: 'Human Readable Name', retries: 3 },
  { event: 'entity/action' },  // naming: entity/action e.g. turnover/completed
  async ({ event, step }) => {

    // Each step is independently retried — make them idempotent
    const result = await step.run('descriptive-step-name', async () => {
      // Do one atomic thing here
      // If this throws, Inngest retries only this step
      return data
    })

    await step.run('next-step', async () => {
      // Use result from previous step
    })
  }
)
```

**⚠️ MANDATORY — Register every new event in `lib/inngest/events.ts`:**
The Inngest client uses `EventSchemas().fromRecord<FieldStayEvents>()`.
TypeScript enforces at compile time that every event name used in `inngest.send()`
or `{ event: '...' }` is a declared key in `FieldStayEvents`. The build will fail
with a type error if you skip this. Every new function and every new `inngest.send()`
call requires a matching entry in `lib/inngest/events.ts` first.

```typescript
// lib/inngest/events.ts — add before using any new event name
export type FieldStayEvents = {
  // ... existing events ...

  'my-new/event': {      // ← add this BEFORE writing the function or send call
    data: {
      org_id:     string
      some_field: string
    }
  }
}
```

**After writing the function, register it in `app/api/inngest/route.ts`:**
```typescript
import { myFunction } from '@/lib/inngest/functions/my-function'

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    ...existingFunctions,
    myFunction,   // ← add here, inside the ONE serve() call
  ],
})
```
There must be exactly ONE `export const { GET, POST, PUT } = serve({...})` in that file.
Adding a second one causes a "defined multiple times" build error.

**Idempotency rule:** Any step that creates a database record must check
`source_reference_id` first for `owner_transactions`, or use `ON CONFLICT DO NOTHING`
for other tables. A step that runs twice must never create duplicate records.

### Inngest Event Naming
```
entity/action pattern:
turnover/completed          inventory/cart_requested
turnover/created            work_order/completed
work_order/created          purchase_order/approved
booking/confirmed           crew/assigned
maintenance_schedule/due    asset/health_score_critical
vendor_compliance/expiring  vendor_compliance/hard_blocked
```

### Error Handling in Server Actions
```typescript
export async function myAction(input: MyInput): Promise<ActionResult> {
  try {
    const { supabase, membership } = await requireOrgMember()
    // ... work
    return { success: true, data: result }
  } catch (err) {
    console.error('[myAction]', err)
    return { success: false, error: 'Descriptive message for the user' }
    // Never return raw error messages to the client
    // Never log PII or Stripe tokens
  }
}
```

### types/database.ts — Keep in Sync With Every Migration

**This is the most important housekeeping rule in the codebase.**

There are now TWO type files, and a migration touches both:

- `types/database.generated.ts` — GENERATED from the live schema, never
  hand-edited. Regenerate with
  `npx supabase gen types typescript --project-id vpmznjktllhmmbfnxuvk > types/database.generated.ts`
  (or the Supabase MCP `generate_typescript_types` tool). It owns `Json` and
  `Database`; `types/database.ts` re-exports both from it. It exists because
  the hand-written interfaces do not satisfy postgrest-js's `GenericSchema`
  constraint, which is why `lib/supabase/server.ts` still omits the
  `<Database>` generic and no `.from()`/`.rpc()` call is type-checked yet —
  see the comment in that file for the remaining work.
- `types/database.ts` — hand-written named interfaces (`Property`,
  `WorkOrder`, `MemberRole`, …), the app's import surface. Diffed against the
  live schema on 2026-08-02 and accurate: the only differences were two
  PostgREST embed aliases (not columns) and the deliberately-omitted
  deprecated `work_orders.assigned_crew_id`. `scripts/check-type-drift.mjs`
  keeps it honest.

Whenever a DB migration adds or changes a column, update `types/database.ts`
in the same commit. The Supabase TypeScript client infers return types from
this file — not from the live database schema. A column that exists in the DB
but not in `types/database.ts` causes TypeScript build failures even when
the SQL query and select string are perfectly correct.

Pattern for every migration:
```typescript
// types/database.ts — find the matching interface and add the field

// For a nullable column added via migration:
export interface MyTable {
  // ... existing fields
  new_column: string | null    // ← add here, matching DB nullability
}

// For a required column with a default:
export interface MyTable {
  new_column: string           // ← non-null if DB has NOT NULL DEFAULT
}
```

Tables most likely to need updates as new features are built:
- `property_assets` — all asset health fields
- `vendor_compliance_documents` — compliance vault fields
- `asset_depreciation_entries` — CapEx/depreciation fields
- `organization_members`, `organizations` — any new org-level settings

### Geocoding (Mapbox) — One Call on Save
```typescript
// Called in createProperty and updateProperty server actions
// when address or zip changes. Stored on properties.lat / properties.lng
// Same pattern for vendors: vendors.lat / vendors.lng

async function geocodeZip(zip: string): Promise<{ lat: number; lng: number } | null> {
  const token = process.env.MAPBOX_PUBLIC_TOKEN
  const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${zip}.json?country=US&types=postcode&access_token=${token}`
  const res = await fetch(url)
  if (!res.ok) return null
  const data = await res.json()
  const [lng, lat] = data.features?.[0]?.center ?? []
  return lat && lng ? { lat, lng } : null
}
```

---

## TypeScript Rules

- **No `any`** — use concrete types or generics
- **No `unknown` without a type guard** — narrow it before use
- **Strict null checks** — handle every nullable DB field explicitly
- **Server/Client boundary** — never import server-only code into client components.
  Mark server-only files with `import 'server-only'` at the top.
- **React Server Components** — use for all data fetching. Pass data as props to
  Client Components. Client Components are opt-in with `'use client'`.

---

## Styling Conventions

- **Never use an em dash in customer-facing copy.** Rewrite with a comma or a
  period. This covers everything a PM, crew member, vendor, owner or guest can
  read: marketing and legal pages, page titles and email subjects, the
  dashboard, the crew PWA (both languages), the owner and vendor portals,
  transactional email, SMS, in-app notifications, the FAQ, and inspection
  prompts. Two things are not copy and are allowed: a standalone placeholder
  glyph (`{value ?? '—'}`, `placeholder="—"`), which has no wording to
  re-punctuate, and an em dash a regex operates ON rather than prints. Where a
  comma would create a splice, use a period; where it would blur into a list
  the sentence already contains, a colon (`Label: detail`) or parentheses are
  correct. `app/admin/**` is staff-only and out of scope. Enforced by
  `unit/guardrails/customer-facing-em-dashes.test.ts`, whose `EXCEPTIONS` set
  is shrink-only — fix the prose, never add a line to it. The swept-clean state
  dates from 2026-09-29; before that the dash was house style, so an older
  commit's copy is not a precedent.
  **The rule is about what RENDERS, not about the character in the source.**
  `&mdash;` in JSX and `—` in a TS string both reach the screen as `—`
  and contain no `—` for a scanner to find. That is not hypothetical: the
  first sweep grepped for the literal character, reported zero, and left 15
  em dashes live on the homepage — the founder quote, the hero paragraph and
  the guidebook section among them — through a green run of this guardrail.
  It now normalises `&mdash;`, `&#8212;`, `&#x2014;` and `—` before
  testing, and each spelling has its own fire-check so a regression names the
  one it stopped seeing. Prefer the literal character in source when you do
  want a dash somewhere out of scope; an entity only hides it from review.
- **CSS variables** for all colors — never hardcode hex in components, and
  that includes Tailwind's own color utilities (`text-red-500`, `bg-blue-500`,
  `hover:text-red-600`, etc.) — those are just hardcoded hex under a Tailwind
  name, not an exception to the rule. Use `style={{ color: 'var(--accent-red)' }}`
  for static cases, or the arbitrary-value bracket syntax for variants/pseudo-
  states that need to stay in `className` (`hover:text-[var(--accent-red)]`,
  `focus:ring-[var(--accent-gold)]`).
  ```tsx
  style={{ color: 'var(--text-primary)' }}
  style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}
  style={{ color: 'var(--text-muted)' }}
  style={{ color: 'var(--accent-gold)' }}
  ```
- **Tailwind core utilities** for layout, spacing, flex/grid — no custom compiler
- **No `@apply` in component files** — inline styles or className for variants
- Dark navy aesthetic. The app looks like serious professional tooling, not a pastel SaaS.
- **Reuse shared `components/ui/*` primitives instead of hand-rolling** — a
  hand-rolled tab bar on the Assets page shipped without a focus state simply
  because nothing forced consistency with the one other tab bar in the app.
  Before building a new instance of a common pattern (tabs, dialogs, badges,
  status dots), check `components/ui/` first. `scripts/check-raw-ui-classes.sh`
  (run via `npm run check:ui-classes`, part of the standard verification pass)
  greps for hand-written `btn-*`/`badge-*`/`card` class strings outside this
  directory specifically to catch call sites that bypassed these primitives —
  a hand-rolled equivalent that reaches the same visual result via raw
  Tailwind utilities instead will slip past that check, so reuse is the real
  guardrail, not just the lint step.

  | Component | Use for | Notes |
  |---|---|---|
  | `Button` | Any clickable button | `variant`: `primary`\|`cta`\|`secondary`\|`danger`\|`ghost`. For an element that must render button *styling* but can't be a `<Button>` itself (a `<Link>` styled as a button, a disabled-look `<span>`) — call `buttonVariantClass(variant)`, never hand-write `"btn-primary"` etc. as a literal string |
  | `Card` | Any card-style container | Thin wrapper around the `.card` class |
  | `Badge` | Small status/count pill | `tone`: `green`\|`amber`\|`red`\|`blue`\|`gold`\|`slate` |
  | `Dialog` | Any modal | Built-in focus trap, Escape-to-close, body-scroll lock, portal render, mobile bottom-sheet mode via `mobileSheet`. Don't hand-roll a new modal's overlay/focus-trap logic |
  | `Input` | Any text input | Plain `forwardRef` wrapper — spreads all native input props |
  | `Checkbox` | Any checkbox | Gold accent color + focus ring baked in — don't hand-roll a bare `<input type="checkbox">` |
  | `StatusDot` | Colored status indicator dot + screen-reader label | `status` is an internal lookup key (`good`\|`warning`\|`critical`\|`attention`\|`offline`\|`unknown`), not display text — see the note below on not renaming these |
  | `Tabs` | Any tab bar | `role="tablist"`/`role="tab"`, `aria-selected`, built-in focus ring |

  - **Migrating an *existing* hand-rolled tab bar** onto `Tabs` is a judgment
    call, not automatic —
    a tab bar with its own established, intentionally different visual
    treatment (e.g. `settings-tabs.tsx`'s gold-underline-with-primary-text
    style vs. `Tabs`'s gold-underline-with-gold-text) is a design decision,
    not a bug, and forcing it onto the shared component would mean changing
    its look or bolting on props just to preserve behavior. Only migrate
    when the existing implementation is a plain miss (no focus state, no
    `role`/`aria-selected`) rather than a deliberate variant.
  - **Focus rings on elements flush against a neighbor** (tab bars, sidebar
    cluster headers) → `focus:ring-2 focus:ring-inset focus:ring-[var(--accent-gold)]`.
    `ring-inset` keeps the ring inside the element's own bounds; a default
    outset ring with an offset visually collides with the adjacent element
    in these flush horizontal/vertical layouts.
- **Internal lookup/status keys are not display strings — don't rename them
  together.** Some helpers return a short internal key used to select a
  color/icon/variant (e.g. `healthDot()`'s `'critical'`/`'offline'` return
  values, which are `StatusDot` status keys, not text) alongside a separate
  helper that returns the actual user-facing label (`healthLabel()`). A copy
  change ("Critical" → "End of Life") only ever touches the label helper and
  any hardcoded JSX string literals — never the internal key, since other
  code branches on that key's exact value and renaming it silently breaks
  the color mapping for no visible symptom until someone notices the wrong
  dot color.

---

## Things That Will Break If You Do Them

| Don't do this | Do this instead |
|---|---|
| `.from('memberships')` | `.from('organization_members')` |
| `assigned_crew_id` on work_orders | `assigned_crew_member_id` (old column deprecated) |
| `membership.user_id` in server actions | `user.id` — OrgMembership has no user_id field. Destructure `user` from `requireOrgMember()` |
| `supabase.raw('column_name')` | Does not exist on Supabase JS client. For column-to-column comparisons (e.g. `current_quantity < par_level`), fetch the rows and filter in JavaScript |
| Naming a `GENERATED ALWAYS` column in an `.insert()`/`.update()` payload (`work_order_line_items.line_total`, `assignment_outcomes.duration_minutes`, `checklist_item_signals.flag_probability`/`.dynamic_photo_required`) | Omit it and let the database compute it. Postgres rejects the WHOLE statement with `428C9`, not just that column — and where the error is only logged, the entire write vanishes silently. This shipped twice: every vendor completion stored zero line items, and the crew-scoring learning loop recorded nothing. `supabase/schema_reference.sql` renders these as plain `DEFAULT`s, which is what made both inserts look correct — the LIVE DB is authoritative. Enforced by `unit/guardrails/generated-column-writes.test.ts` |
| Adding a DB column via migration without updating `types/database.ts` | Every migration that adds a column must also add that column to the matching interface in `types/database.ts` in the same commit. Supabase's TS client infers return types from this file, not from the live DB. Missing columns here cause build failures even when the query and select string are correct |
| Adding a new event to `events.ts` outside the closing `}` of `FieldStayEvents` | The final `}` in `events.ts` closes the `FieldStayEvents` type. Every new event entry must be placed before it, with a comma after the preceding entry's closing brace |
| An unbounded `.select()` in a platform-wide cron | PostgREST's `max_rows = 1000` truncates it silently — 200, no error, no signal. Paginate via `fetchAllRows()` (`lib/inngest/paginate.ts`) or use a `count`/`head` aggregate |
| Reading a new `process.env.X` without declaring it in `lib/env.ts` | Add it to `ENV_SPEC` with a tier and a one-line `why`. Undeclared means the deploy will NOT fail on it when it is missing — it becomes `undefined` and surfaces later as an unrelated-looking error. `unit/guardrails/env-schema-coverage.test.ts` fails on drift in either direction |
| `.modify(q => ...)` on a Supabase query | Not a real method. Build the query conditionally with `if` blocks before awaiting it |
| Direct Supabase reads in crew PWA client components (`app/crew/*`) | Dexie (`getDexieDb` / `useLiveQuery`) reading the local IndexedDB cache |
| Service role key in client code | Server Actions and Inngest steps only |
| An em dash in customer-facing copy (page text, page titles, email subjects and bodies, SMS, notification titles, error messages a user reads, inspection prompts) | A comma, or a period where a comma would splice two independent clauses. A colon for a `Label: detail` heading, parentheses for an aside that already contains commas. A standalone `'—'` placeholder glyph is fine. Enforced by `unit/guardrails/customer-facing-em-dashes.test.ts` |
| Hardcoded colors in components, incl. Tailwind color utilities (`text-red-500`, `hover:text-red-600`) | CSS variables (`var(--text-primary)` etc.) — use the arbitrary-value bracket syntax (`hover:text-[var(--accent-red)]`) if it needs to stay in `className` |
| Hand-rolling a new tab bar | `components/ui/Tabs.tsx` |
| Renaming an internal status/lookup key (e.g. `healthDot()`'s `'critical'`/`'offline'` return values) during a copy change | Only rename the display-string helper (`healthLabel()`) and hardcoded JSX text — internal keys are branched on elsewhere and renaming them silently breaks color/variant mapping |
| Giving a new table a `PRIMARY KEY (a_id, b_id)` where both are FKs to different tables | Make the PK single-column (drop the derivable FK — a child of a property-scoped parent already knows its property). PostgREST reads that shape as a many-to-many JUNCTION and starts offering a second embed path between the two parents, so EVERY pre-existing `.select('*, parent(...)')` between them breaks with HTTP 300 / `PGRST201` — queries that never mention your new table. This shipped on 2026-08-10 and broke four call sites (inventory page, `inventory/actions.ts`, `lib/notifications.ts`, `lib/support/account-tools.ts`); only one had a test. A `UNIQUE` on the same pair is fine — the detection keys on the PRIMARY KEY. Enforced by `scripts/check-db-invariants.mjs` check 10 |
| Flipping an "only one row may be true" flag in ONE `UPDATE` (`SET is_default = (id = $1) WHERE is_default OR id = $1`) | Clear then set, as two statements inside a function/transaction — see `set_default_platform_inventory_template`. Postgres checks a unique index per row as each new row version is written, not at statement end, and a **partial** unique index cannot be `DEFERRABLE` (there is no partial unique CONSTRAINT, only a partial unique INDEX). So if the scan reaches the row being SET before the row being CLEARED, two rows momentarily hold the flag and the statement aborts with `23505`. Verified: flipping to a higher id succeeded, flipping to a lower id rolled back with nothing changed — i.e. it passes any test written against a fresh fixture and fails for about half of real inputs |
| Creating a table without RLS | Always `ENABLE ROW LEVEL SECURITY` + policies |
| Multiple Inngest steps creating same record | Check `source_reference_id` first |
| `any` type | Explicit interface or generic |
| Logging `actual_cost`, email, Stripe tokens | Never log PII or financial data |
| Checking `role = 'admin'` manually | Use `is_org_member()` — it handles `owner` automatically |
| Skipping Stripe webhook signature verification | Always `constructEvent()` first |
| Using a new event name in `inngest.send()` without registering it | Add to `FieldStayEvents` in `lib/inngest/events.ts` first — build fails with type error if missing |
| Completing a work order by writing `status: 'completed'` yourself | Write `workOrderCompletionFields()` and then call `finalizeWorkOrderCompletion()` with the rows the UPDATE returned (`app/(dashboard)/maintenance/complete-work-order-helpers.ts`) — the status write alone skips the `work-order/completed` event (so no `owner_transactions` maintenance expense), `completed_date`, the `work_order_updates` row, and the source-schedule advance. Enforced by `unit/guardrails/work-order-completion-side-effects.test.ts` |
| Creating Inngest functions at `inngest/functions/` | All functions live at `lib/inngest/functions/` |
| Adding a second `export const { GET, POST, PUT } = serve({...})` to the Inngest route | There is exactly ONE serve() call in `app/api/inngest/route.ts` — add functions to its array |

---

## Supabase Project Reference

Project ID: `vpmznjktllhmmbfnxuvk`
Region: Check dashboard — US East
Auth: Email + password. Supabase Auth. No social providers currently.

Key functions in `public` schema:
- `is_org_member(p_org_id uuid, p_roles member_role[])` — **'owner' role always passes**
- `get_user_org_ids()` — returns array of org IDs for current user

---

## Database Migrations & Schema Drift

**Current state:** 310+ migrations applied to project `vpmznjktllhmmbfnxuvk` (as of 2026-07-23 — check `ls supabase/migrations/ | wc -l` rather than trusting this number as it ages).
All migrations live in `supabase/migrations/` as `YYYYMMDDHHMMSS_description.sql`.

`docs/archive/schema/` holds the two early hand-written schema dumps
(`fieldstay_migration_v1.SUPERSEDED.sql`, `fieldstay_migration_v2.SUPERSEDED.sql`;
moved there from the repo root 2026-07-27). Do not run them — they are kept for
historical reference only and no longer match the live schema.

### Schema Reference File

`supabase/schema_reference.sql` is AUTO-GENERATED. Do not edit it manually.
Regenerate before any audit or schema review:

```bash
bash scripts/generate-schema-reference.sh
```

If the file does not contain a `Generated:` timestamp in its header, it is stale
and should not be used as a reference for live DB state. The live Supabase database
is always authoritative over the snapshot file.

### Adding new schema

Migration discipline: every schema change is a local .sql file in
supabase/migrations/, applied via `supabase db push`. MCP apply_migration
is for verification/introspection only — it records live history without
a local file, which is exactly the drift closed on 2026-07-30
(CLAUDE_MIGRATION_RECONCILE_1). Local files and live history were
verified identical on that date (276/276).

**It drifted straight back, and the "verified identical" line above is why
this is now a CI gate rather than a promise.** By 2026-08-03 production was
36 local-only / 35 ledger-only (audit H10, reconciled to 313/313 exact
parity; runbook in `docs/migration-reconciliation/`). Two of those 35 were
SECURITY DEFINER functions living in production with no file anywhere. If
you apply schema through MCP — which is sometimes the only option, e.g. the
operator has no Supabase CLI — you MUST also commit the matching file at the
SAME version the ledger recorded, and renumbering an already-applied file
orphans its ledger row. `scripts/check-migration-ledger.mjs` now fails CI on
either; run `pnpm run check:migration-ledger:prod` after any out-of-band
apply.

**"The SAME version the ledger recorded" is not the version you asked for.**
The MCP `apply_migration` tool's `name` argument becomes the ledger row's
`name` column — it does NOT become the row's `version`. `version` is always
whatever timestamp the tool happened to run at, regardless of the filename
prefix you're trying to match. Applying `20260916140000_audit_events_dedupe_
key.sql` via `apply_migration(name: "audit_events_dedupe_key", ...)` records
a ledger row at version `20260916132257` (or whatever the wall clock read),
not `20260916140000` — which is a fresh, self-inflicted mismatch on both
sides at once: a "local file with no ledger row" (the real filename) and a
"ledger row with no local file" (the auto-assigned one), even though the
schema change genuinely landed. This shipped live on 2026-09-16, twice in
one sitting (5 migrations, on two projects), caught only because
`check-migration-ledger.mjs` failed CI afterward. After any `apply_migration`
call, immediately reconcile the row yourself:
```sql
UPDATE supabase_migrations.schema_migrations
SET version = '20260916140000', name = '20260916140000_audit_events_dedupe_key'
WHERE version = '<whatever apply_migration actually recorded>';
```
Don't trust that the call "recorded the right version" just because it
returned success — query `supabase_migrations.schema_migrations` and check.

Write a new file in `supabase/migrations/` named `YYYYMMDDHHMMSS_description.sql`
and apply it via `supabase db push` against project `vpmznjktllhmmbfnxuvk`.

**Apply it to the E2E project (`syhthijeqlnltufdawyb`) in the same sitting.**
`scripts/check-type-drift.mjs` runs against E2E, not production, and refuses
to run against prod at all — so a migration applied only to prod fails CI with
what looks like a types problem and is really a project-skew one. The rule was
already in `docs/E2E_SETUP.md` ("keep the E2E project migrated in lockstep");
it is repeated here because this section naming only the production ref is
what made it easy to miss.

Always update `types/database.ts` in the same commit as the migration.

### Known legacy tables

`powersync_crew_*` tables were dropped entirely (see the Supporting schema section
above) — they no longer exist in the live DB at all. Do not write new code that
references these tables in any form.

---

## Schema Reference

`supabase/schema_reference.sql` is AUTO-GENERATED and may be stale.

Before any schema audit, regenerate it:
  bash scripts/generate-schema-reference.sh

Never trust the file if it lacks a "Generated:" timestamp in the header.
The live Supabase database is always authoritative over the snapshot file.

---

## Canonical Patterns — Real Signatures and Locations

These were validated against the live codebase. Do not assume from docs or spec files.

### Helper signatures

**getPmEmail**
```typescript
getPmEmail(supabase, orgId)  // supabase client FIRST, orgId second
// Returns: string | null   — the email address directly, not an object
```

**renderPmAlert**
```typescript
renderPmAlert({ heading, body, ctaLabel, ctaUrl, details?, table?, sections?, note? })
// Required: heading, body, ctaLabel, ctaUrl
// Optional: details, table, sections, note
// See lib/resend/emails/pm-alert.tsx PmAlertProps for the authoritative interface —
// NOT: actionLabel, actionUrl, pmName (these were never valid props)
// heading, body, ctaLabel, ctaUrl are REQUIRED. details/table/sections/note are optional.
// NOT: actionLabel, actionUrl, pmName — those never existed on this component.
```

### Shared helpers — use these, don't re-roll them

Each of these exists because the same defect was found open-coded in many
places at once during the 2026-07-30 pre-launch audit. Reaching for the raw
primitive instead is how that drift comes back.

| Helper | Module | Use it for |
|---|---|---|
| `checkLimit(limiter, id, { onError, site })` | `lib/rate-limit.ts` | Every rate-limit check. Returns a `LimitDecision` with an EXPLICIT `onError` fail policy (`'allow'` \| `'deny'`) rather than each call site quietly deciding what a Redis outage means, and distinguishes `skipped` (Upstash unconfigured) from `errored` |
| `unwrap` / `unwrapList` / `unwrapCount` / `tryUnwrap*` | `lib/supabase/unwrap.ts` | Every read. `const { data } = await …` collapses "the query errored" and "zero rows" into the same `null`, so an RLS regression renders as a friendly empty state with nothing logged. These log with context, `reportError()` to Sentry, then throw (`unwrap*`) or return a discriminated result the caller must branch on (`tryUnwrap*`) |
| `fetchAllRows` / `fetchDistinctOrgIds` | `lib/inngest/paginate.ts` | Any platform-wide scan — see the `max_rows = 1000` rule under Supabase patterns |
| `assertSafeExternalUrl` / `safeFetch` | `lib/security/url-guard.ts` | Every outbound fetch to a URL that is even partly tenant-supplied (iCal feeds, webhook targets, image URLs). Hostname string-matching is defeated by redirects, DNS, IPv6, and alternate IPv4 encodings; `safeFetch` re-validates every redirect hop |
| `getPmMembersByOrgIds` / `getOrgDispatcher` | `lib/inngest/helpers.ts` | Resolving an org's PM recipients. The `ByOrgIds` form takes MANY org ids and returns a `Map` — the per-org `getPmMembers` inside a tenant loop is the N+1 that `unit/guardrails/n-plus-one-loops.test.ts` exists to catch |
| Timeout budgets (`GEOCODE_TIMEOUT_MS`, …) + `isTimeoutError()` | `lib/http/timeout.ts` | Every outbound `fetch()`. A `fetch()` with no `AbortSignal` has no timeout at all — it hangs until the platform kills the function. Enforced by `unit/guardrails/external-fetch-timeout.test.ts` |
| `rateLimitRetry(err)` | `lib/inngest/retry-after.ts` | Rethrowing a `RateLimitError` from inside an Inngest function. A bare rethrow is a plain Error to Inngest, which then retries on its own exponential curve and ignores the interval the provider just supplied — `hospitable-incremental-sync` dead-lettered as `exhausted all retries: Rate limited — retry after 2s` doing exactly that. Wraps it in Inngest's `RetryAfterError`, converting SECONDS to the constructor's MILLISECONDS |
| `reconnectRequired(msg)` | `lib/inngest/reconnect-required.ts` | The terminal failure that is not ours: a provider no longer accepts a connection's credential. Still a `NonRetriableError`, but marked so `on-failure.ts` files it as a warning rather than `exhausted all retries` (a NonRetriableError exhausts nothing) and does NOT page the founder for a condition only that PM can fix. Inngest's serialized `error.name` does not survive, so the marker travels in the message |

### Auth patterns

**Crew auth (API routes AND server actions)** — always use the canonical
`requireCrewMember()` from `lib/crew-auth.ts`. NEVER write an inline
`crew_members` lookup as an auth gate, and NEVER filter on
`invite_accepted_at` for crew (that's the PM-side `organization_members`
rule only — ~a third of live crew rows have it NULL because they were
onboarded outside the invite-link flow; filtering on it silently locks
those crew out). This exact drift shipped as a live bug three times
(crew/turnovers actions, crew/feedback route, crew/work-order-reports
route, plus the crew layout gate) and was fixed 2026-07-22.
```typescript
import { requireCrewMember } from '@/lib/crew-auth'

const auth = await requireCrewMember()
if (!auth.ok) return auth.response   // Route Handler (NextResponse)
// if (!auth.ok) return { error: 'Crew member not found' }   // Server Action
const { supabase, crew, user } = auth
```

### Table and column names

| What you might assume | What actually exists |
|---|---|
| `work_order_notes` | `work_order_updates` |
| `memberships` | `organization_members` |
| `membership.user_id` | `user.id` |
| `assigned_crew_id` | `assigned_crew_member_id` |

**One inventory count family.** `inventory_counts` + `inventory_count_items`
(`inventory_item_id`, `quantity_counted`) is now the only one, used by the PM's
own counts and by the crew route. The parallel `inventory_count_drafts` /
`inventory_count_draft_items` pair — with its own, different column vocabulary —
was dropped by `20260804125424_drop_inventory_count_drafts.sql`: it was
unreachable (its only writer was a crew page nothing linked to), held zero rows,
and gated crew counts behind a PM approval that product never wanted.

### UI component locations

- Crew assignment pills on turnovers → `turnovers/turnover-board.tsx` (NOT maintenance-board.tsx)
- Vendor context → `maintenance/maintenance-board.tsx`

### Inngest constraints

- `step.sleep` at top level only — never nested inside another step
- **NO step tooling of any kind inside a `step.run()` callback** — not
  `sendEvent`, `sleep`, `waitForEvent`, `invoke`, or another `run`, and not
  via a helper that closes over `step` (that indirection is how two of these
  shipped). The SDK only WARNS on nesting, then unwinds the request to
  schedule the nested op, leaving the enclosing `step.run` unresolved — its
  callback re-runs from the top next pass, replaying every side effect
  written before the nested call. Have the `step.run` return a DECISION and
  do the step tooling at the function's top level;
  `lib/integrations/connection-error-notify.ts` is the worked example.
  Enforced by `unit/guardrails/inngest-nested-steps.test.ts`
- `createServiceClient()` inside `step.run()` only — never in outer function scope
- `for...of` inside `step.run()`: use `continue` to skip iterations, never `return` — `return` aborts the entire step and silently skips all remaining iterations
- Exactly one `serve()` call in the Inngest route file
- Every new event registered in `FieldStayEvents` before its closing brace

### Supabase patterns

- All DDL uses `IF NOT EXISTS` / `DROP POLICY IF EXISTS` — idempotent always
- Nested joins always return arrays, not single objects
- RLS policies need both `USING` and `WITH CHECK` on UPDATE — `USING` alone is not enough
- `supabase.raw()` and `.modify()` are not used in this codebase
- **`max_rows = 1000` — an unbounded `.select()` truncates SILENTLY.**
  PostgREST caps every response at `max_rows` (`supabase/config.toml`, also
  the Supabase cloud default) and returns the first 1000 rows with a 200, no
  error, and no truncation signal. It is not an exception a retry surfaces —
  it is a quietly wrong result set, and it was the single highest-impact
  systemic finding of the 2026-07-30 pre-launch audit: eight platform-wide
  crons had each stopped covering every tenant past row 1000 (iCal fan-out,
  asset health scoring, metrics snapshot, Kroger cart, notification digest,
  priority decay, crew scoring, stale-feed alert), all with CI green.
  Fine for a request handler rendering one org's page; never acceptable for a
  platform-wide scan. Every such read must be explicitly bounded —
  `fetchAllRows()` from `lib/inngest/paginate.ts` (`.range()` pagination),
  `.limit()`, `.single()`/`.maybeSingle()`, or a `count: 'exact', head: true`
  aggregate that ships no rows at all. Enforced for `lib/inngest/**` by
  `unit/guardrails/unbounded-select.test.ts`.

### Report and export caps — stated, not silent

The inspection report (phase 7) renders synchronously on the request path:
several passes over the answers, then pdf-lib draw calls per row, then one
`save()` that serialises the whole document, with no yield point in the chain.
So it carries explicit ceilings on the WORK — the table below — plus a
`maxDuration` in `vercel.json` on each of its three routes, sized to what that
ceiling can still cost in TIME: 60s for the single-inspection PM route, 90s
for the whole-property history export (the heavier of the two — up to
`MAX_REPORT_PHOTOS` sequential downloads on top of up to `MAX_ANSWER_ROWS`),
30s for the owner-portal copy (no photos, ever — see `includePhotos` in
`lib/inspections/report/model.ts`). Neither substitutes for the other: a row
cap bounds how much work there is to do; `maxDuration` bounds how long the
platform lets that work run before killing the function outright, mid-`save()`,
with nothing in the response to explain it. The caps are recorded here because
**a cap nobody remembers is a cap somebody raises**, and this document's
entire claim is completeness — a history that silently stops partway through
2024 reads as the PM having given up.

Each of those sequential photo downloads is itself time-boxed —
`INSPECTION_PHOTO_TIMEOUT_MS` (`lib/http/timeout.ts`) via an `AbortSignal` —
and the download is wrapped in a `try/catch`, not just an `if (error)` check:
storage-js's `download()` only converts a `StorageError` to `{ data: null,
error }`; an abort or any other throw propagates. Without the catch, one hung
object would not cost its own photograph, it would take the whole document
down — the same failure this file's photo-loop comment says a bad photo must
never cause.

| Cap | Value | Where | What it bounds |
|---|---|---|---|
| `MAX_HISTORY_INSPECTIONS` | **60** | `lib/inspections/report/model.ts` | Walks in one whole-property history export. ~20 years at three a year |
| `MAX_REPORT_PHOTOS` | **150** | `lib/inspections/report/model.ts` | Photographs embedded in one report. The bucket caps an object at 10MB, so this is a BYTES bound wearing a row count |
| `MAX_ANSWER_ROWS` | **12,000** | `lib/inspections/report/model.ts` | The `fetchAllRows` drain over `inspection_items`. A 60-walk history is ~4,000 rows — already past `max_rows` |
| `MAX_INSPECTIONS` | **24** | `lib/owner-portal/inspections.ts` | Walks rendered in the owner portal's history section |
| `MAX_ITEM_ROWS` | **6,000** | `lib/owner-portal/inspections.ts` | That section's item drain |
| `MAX_PACKET_PHOTOS` | **60** | `lib/evidence/packet/pairing.ts` | Photographs drawn in one claim packet PDF. Generation runs in Inngest (`evidence-packet`), not on the request path, so this bounds MEMORY and document size rather than request time: photos are fetched and embedded in batches of 8. Pairs are kept whole; anything over is listed in the chain of custody and the cover page says so (`capNote`) |
| `MAX_PACKET_WORK_ORDERS` | **20** | `lib/evidence/packet/model.ts` | Work orders listed in the Repairs section of one claim packet. Over the cap the section says how many were left out |
| `MAX_PACKET_LINE_ITEMS` | **200** | `lib/evidence/packet/model.ts` | Line items across all work orders in one packet. Bounds the Repairs section's page count |
| `MAX_HISTORY_EVENTS_PER_SOURCE` | **200** | `lib/history/loadPropertyHistory.ts` | Per-source cap ("Show me what happened" — checklist steps, WO updates, WO photos, crew assignments, inspections, inventory counts) on the property history view. A date window caps the days, not the rows — the ceiling is entities × period |

Two rules go with them:

- **A cap that applies must SAY SO in the output.** `loadInspectionReport`
  returns `omittedCount` from a `count: 'exact'` and the cover page renders
  `historyCapNote()`; the owner portal does the same through
  `historySubtitle()`. Without the total there is no way to distinguish "this
  is the whole record" from "this is the first page of it", and the document
  would assert the second as the first.
- **Raising one is a capacity decision, not a number edit.** Past a few
  hundred walks the fix is not a bigger constant — it is moving generation off
  the request path onto an Inngest job that writes to Storage and hands back a
  signed URL, the same shape `org_milestones` polling already uses. The CPA
  export's comment says this too, and for the same reason.

Enforced by `unit/guardrails/report-export-caps.test.ts`, which fails if a
constant moves without this table moving with it — in either direction.

---

## Code Quality Standards

These rules are enforced by SonarQube and must be followed in all new code
and refactors. Violations will appear as SonarQube findings on the next scan.

### Complexity & Structure
- **Cognitive complexity ≤ 15** per function — extract named helper functions,
  custom hooks, or named predicates to reduce branching. ESLint-enforced
  (`sonarjs/cognitive-complexity`, `eslint.config.mjs`) at **`error`** since
  2026-09-02 — the burn-down finished (64 at rollout, then 236 across all five
  sonarjs rules; this one is now 0 tree-wide) and the rule was promoted, which
  is what the `warn` was always pending. `scripts/complexity-baseline.json` is
  `{}`. A new violation anywhere fails `npm run lint` outright.
  It is ALSO still ratcheted per-file by `npm run check:complexity`, kept as a
  second gate rather than retired: severity catches the violation, the ratchet
  catches an attempt to re-baseline one. Neither is the `--max-warnings` total,
  which does NOT cover this and never did — that total is fungible, and
  `no-nested-conditional` alone is 68 of the 101 warnings, so at `warn` there
  was ample currency to pay for a complexity regression with.
  **`unit/`, `scripts/` and `e2e/` are in scope for this rule too** (a second,
  separate config block), at ZERO with nothing baselined. They were exempt
  until 2026-08-26, which meant 17 violations nobody was ever told about —
  including a 42 that turned out to be a hand-rolled lexer with a live
  coverage hole in it. They were cleared rather than grandfathered, so a new
  violation in a test file fails CI the same as one in `lib/`. The block is
  deliberately separate from the structural-enforcement one above, whose
  `no-restricted-syntax` bans are the very strings a guardrail has to write
  down in order to check for them
- **Nesting depth ≤ 4** — use guard clauses and early returns to flatten nested
  `if`/`for`/`while`/`switch`/`try` blocks rather than indenting further, and
  extract named sibling functions rather than nesting closures more than 4
  levels deep. ESLint-enforced (`sonarjs/nested-control-flow` for blocks,
  `sonarjs/no-nested-functions` for closures) at **`error`** since 2026-09-02 —
  both reached zero and were promoted. `no-nested-functions` stays OFF in
  `unit/`/`scripts/`/`e2e/`, and that is a scope decision rather than a
  severity one: `describe > it > callback > helper` is the ordinary test shape
- **No nested template literals** — extract inner expressions to named variables
  first, or use `cn()` for className construction if already imported in the file.
  ESLint-enforced (`sonarjs/no-nested-template-literals`) at **`error`** since
  2026-09-02, having reached zero
- **No invariant conditionals** — a ternary where both branches return the same
  value is always a bug; review intent before fixing

### Type Safety
- All component props must be wrapped in `Readonly<Props>` or
  `Readonly<{ ... }>` — no mutable prop types
- `useState` setters must exactly follow the `set[ValueName]` convention:
  `const [confirmDelete, setConfirmDelete]` not `setConfirm`
- Use `!== null && value !== undefined` or nullish coalescing `??` — never
  loose `!= null` checks
- Optional chaining `?.` over manual `&&` null guards wherever applicable
- Never use `as any` or `// @ts-ignore` — fix the type, not the error

### React Rules
- **Rules of Hooks:** Hooks must always be called in the exact same order on
  every render. Never call `useState`, `useEffect`, `useCallback`, `useMemo`,
  `useTransition`, or any hook:
  - Inside an `if` / `else` block
  - After an early `return` statement
  - Inside a loop
  - Move all hooks to the top of the component before any conditional logic.
    If a guard is needed before the hooks run, extract the inner content to a
    child component.
- Non-native elements (`div`, `span`, `li`, etc.) with `onClick` must have:
  - `role="button"` (or appropriate ARIA role)
  - `tabIndex={0}`
  - `onKeyDown` handler firing on `Enter` and `Space`
  - Prefer converting to an actual `<button type="button">` wherever possible —
    native elements get keyboard handling for free
- `onMouseOver` must always be paired with `onFocus` on the same element
- `onMouseOut` must always be paired with `onBlur` on the same element
- Every `<label>` must have `htmlFor` matching the `id` of its associated
  control — no orphaned labels

### Security & Best Practices
- **Never use `Math.random()`** for IDs, storage paths, or tokens —
  use `crypto.randomUUID()` (native in Node.js 14.17+ and all modern browsers,
  no import needed)
- **Never use `window` directly** — use `globalThis` for SSR safety in Next.js.
  `window` throws a ReferenceError during server-side rendering
- Remove all unused imports before committing — run `npx tsc --noEmit` to
  surface them if ESLint is not configured to catch them
- No chained ternary expressions — break them into `if/else` blocks or a
  named classification function. ESLint-enforced (`sonarjs/no-nested-conditional`,
  `eslint.config.mjs`) — the LAST sonarjs rule still at `warn`, at 42 as of
  2026-09-02 (down from 122 at rollout). The other four are all `error` now;
  promote this one the same way once it reaches zero

### Accessibility Checklist (apply to all new UI)
- Non-native click targets → `role`, `tabIndex`, `onKeyDown` or convert to `<button>`
- Mouse hover events → paired focus events
- Form labels → `htmlFor` on every `<label>`
- Inputs without a visible label → `aria-label` attribute required
- Tab bars → `components/ui/Tabs.tsx`, not hand-rolled — it already has
  `role="tablist"`/`role="tab"`, `aria-selected`, and a visible focus ring

---

## Architectural Conventions & Standing Audit Checklist

This is the consolidated list of things every self-audit pass on new or
changed code runs through in this repo. Several of these are elaborated in
full detail elsewhere in this file (linked below) — this section exists so
the full set has one place to be checked against, instead of being
re-derived from scratch each time. When in doubt, treat "did I check every
item below" as part of the definition of done for any non-trivial change.

### Data Integrity & Concurrency

- **N+1 queries and loops** — never issue one query per iteration of a
  loop (`for (const x of xs) { await supabase.from(...).select() }`).
  Fetch every row needed in one query (`.in('id', ids)` or a join), build
  an in-memory lookup, then iterate. This applies equally to Inngest
  functions processing many tenants/records and to React Server
  Components rendering lists.
- **Dedup** — anything reachable more than once (a retried webhook, a
  cron that re-runs, a step Inngest replays) needs an explicit dedup key,
  not an assumption that it'll only ever run once:
  - `owner_transactions` → `source_reference_id` checked first
  - `notifications` → `dedupe_key` unique index (NULL = no protection needed)
  - Generic provider webhooks → content-hash keyed row in `processed_webhooks`
    (see `app/api/webhooks/[provider]/route.ts`) — not `payload.id`, whose
    semantics vary by provider and aren't trustworthy as a dedup key on their own
  - Anywhere else → `ON CONFLICT DO NOTHING` / a `UNIQUE` constraint the
    write can safely collide against
- **Idempotency** — related to dedup but distinct: a step that already ran
  halfway (crashed mid-way, got retried) must be safe to run again without
  double side effects. Every Inngest step that creates a record must check
  for an existing one first (see Inngest Functions section above); this
  matters even when a dedup key also exists, since the dedup key only
  stops a second *identical* delivery, not a partially-applied first one.
- **Concurrency / race conditions** — a load-then-decide-then-write
  sequence (check something, then act on what you saw) is a TOCTOU risk
  the moment two requests can run it at the same time — guard with a DB
  constraint or atomic update (`UPDATE ... WHERE` with the precondition
  in the `WHERE` clause), not just an application-level `if` before the
  write. Async work that can complete out of order (two overlapping
  refreshes, a stale closure winning a race against a newer one) needs an
  explicit generation/version guard — see `refreshChecklistSubscription`'s
  and `refreshAssetsSubscription`'s generation-token pattern in
  `lib/dexie/context.tsx`.
- **Foreign keys & referential integrity** — every reference column gets
  a real `REFERENCES` constraint with a deliberately chosen `ON DELETE`
  behavior (`CASCADE` / `SET NULL` / `RESTRICT`) — never left to default,
  and never enforced only in application code, which doesn't catch rows
  written by another path (a migration backfill, the Supabase dashboard,
  a different service).
- **Atomic multi-step writes** — when one logical action touches more
  than one table (or an external system plus a table), either make it a
  single transaction/RPC, or make every step idempotent and give the
  overall flow an explicit cleanup/rollback path for a step that fails
  partway through. Don't leave a half-committed sequence with no way back
  — see the orphaned-Vault-secret fix in `lib/integrations/vault.ts`'s
  pending-link claim flow and the vendor-connect-invite
  orphan-on-email-failure fix (`lib/stripe/vendor-connect-invite.ts`) as
  examples of exactly this failure mode being closed.

### Security & Isolation

- **Tenant isolation** — every query touching org-scoped data filters on
  `org_id` (or the equivalent token scope) derived from
  `requireOrgMember()`/the validated token — never trust an `org_id` a
  client supplied directly. See Critical Security Rules #4.
- **Row Level Security** — every table has RLS enabled with real
  SELECT/INSERT/UPDATE/DELETE policies. See Critical Security Rules #2.
  A Postgres `GRANT` to `authenticated`/`anon` is a separate prerequisite
  RLS depends on but doesn't replace — Postgres checks the grant *before*
  RLS ever evaluates, so a table can have perfect RLS policies and still
  throw "permission denied for table X" on every query if the grant is
  missing (this exact bug shipped and was fixed via
  `supabase/migrations/20260710200000_grant_authenticated_missing_tables.sql`).
- **IDOR (authorization by object ID)** — `requireOrgMember()` proves the
  caller belongs to *an* org; it does not by itself prove the specific
  object they're requesting by ID belongs to *their* org or *them*
  specifically. Any lookup keyed by an ID from the request needs its own
  ownership check, not just an org-membership check.
- **Rate limiting on unauthenticated/token-guessable routes** — public
  token routes (owner portal, vendor-connect, work-order public links)
  and auth entry points (login/signup) need their own rate limiter (see
  `lib/rate-limit.ts` and `proxy.ts`'s `rateLimiterForPathname()`) —
  token entropy alone is not a substitute for throttling.
- **Report severity** — `reportError()` takes an optional `level`. Pass
  `'warning'` when the report is a SIGNAL rather than a fault: a protective
  guard that fired and did the safe thing (the Hospitable empty-teammate
  guard), or a degradation worth seeing before it becomes an outage (the
  watchdog's slow-job report, whose own comment said "a WARNING, not an
  error" while it raised one). Nothing is suppressed — the issue is still
  created and searchable — but `level` is what alert rules and triage
  queries filter on, and without it a successful defence sits in Sentry
  indistinguishable from a crash.
- **Sensitive-data logging** — never log guest phone numbers, SMS body
  content, `actual_cost`/financial specifics, Stripe tokens, or any
  secret/API key. See Code Quality Standards and the "Things That Will
  Break" table.
- **Stale grants and permissions** — when narrowing or removing access,
  check both the RLS policies *and* the raw Postgres `GRANT`s — a leftover
  `anon`/`authenticated` grant on a table or column survives even after
  the RLS policy itself looks correct, and won't show up just from
  reading the policy SQL.
- **Sanitization** — this codebase's XSS defense today depends entirely
  on never introducing `dangerouslySetInnerHTML` (there are currently
  zero uses of it anywhere in the app) — React's default JSX rendering
  already escapes user/guest-generated text (guidebook content, notes
  fields, checklist crew notes, guest messages). Adding raw-HTML
  rendering for any of this content requires a real sanitization library
  (e.g. DOMPurify) at that point — never ship it unsanitized. Similarly:
  never build a query with raw string interpolation (`.rpc()` or SQL
  built via template literals) — every current query goes through the
  Supabase client's parameterized builder, which is what actually
  prevents SQL injection here, not manual escaping. Validate and
  normalize input at the boundary (the Server Action/Route Handler) —
  format-check phone/email, enforce length limits, strip control
  characters — rather than trusting it to already be clean by the time
  it reaches a DB write.
- **Audit logging** — security- and account-relevant actions should call
  `logAuditEvent()` (or `logAuditEvents()` for more than one entry in a
  loop — batches into a single insert instead of one round-trip per
  entry, the same N+1 concern as above) from `lib/audit.ts`, using one of
  the existing `AuditAction` values where it fits (`auth.*`, `team.*`,
  `integration.*`, `billing.*`, `security.route.mismatch`, etc.) or a new
  one added to that union. Covers things like: role/membership changes,
  integration connect/disconnect/revoke, owner portal token access,
  billing changes, account/data deletion, and anywhere a request lands on
  a route it structurally shouldn't be able to reach (see
  `app/crew/layout.tsx`'s `security.route.mismatch` log for a PM landing
  on `/crew`). Never put PII or secrets in the `metadata` field — same
  rule as the sensitive-data-logging item above; audit rows are meant to
  be readable by staff investigating an incident, not a second place for
  the same data that shouldn't be logged at all.

### Code Quality

- **Cognitive complexity ≤ 15, nesting depth ≤ 4** — see Code Quality
  Standards above for the full detail; extract named helpers/predicates
  and use guard clauses rather than nesting further.
- **Silent failures** — a caught error must do something visible: log it
  with real context (not just `console.error('failed')` with no detail),
  surface it to the UI, or both. Distinguish "the query returned zero
  rows" from "the query itself errored" — collapsing both into the same
  empty-state UI hides real outages behind what looks like normal empty
  data.
- **Styling conventions** — see the Styling Conventions section above and
  the "Things That Will Break" table for the full detail; CSS variables
  only for color (Tailwind's own color utilities like `text-red-500`
  count as hardcoded hex, not an exception), and reuse `components/ui/*`
  primitives (`Button`, `Card`, `Badge`, `Dialog`, `Tabs`, etc.) instead of
  hand-rolling an equivalent with raw Tailwind utilities — the latter
  slips past `check:ui-classes` since that script only greps for literal
  `btn-*`/`badge-*`/`card` class strings, not visually-equivalent
  hand-rolled markup.

---

## Structural Enforcement — Guardrails

Conventions in this file are enforced in code wherever they can be, so
following them stops being a memory test. Five layers, checked in CI via
`npm run lint` and `vitest run` (plus the `db-invariants` CI job for layer
4, which runs two scripts, and the `semgrep` job for layer 5):

1. **ESLint rules** (`eslint.config.mjs`, the "Structural enforcement"
   config block) — AST-level bans scoped to `app/`, `lib/`, `components/`:
   `.from('memberships')`, `assigned_crew_id`, `.from('work_order_notes')`,
   `dangerouslySetInnerHTML`, `supabase.raw()`, reading
   `SUPABASE_SERVICE_ROLE_KEY` outside `lib/supabase/server.ts`,
   `Math.random`, bare `window`. A legitimate
   exception gets an inline `eslint-disable-next-line` WITH a one-line
   justification (see the sampling/jitter sites for the pattern). The same
   block also runs `eslint-plugin-sonarjs` for the Code Quality Standards
   thresholds above (cognitive complexity, nesting depth, nested
   ternaries/template literals) — previously SonarCloud-only (caught on the
   PR, not locally). `cognitive-complexity` reached zero and was PROMOTED to
   `error` on 2026-09-02, in both the `app`/`lib`/`components` block and the
   `unit`/`scripts`/`e2e` one; promotion was fire-checked first (a deliberate
   complexity-40 function in each scope must fail, a simple control must not),
   the same protocol the semgrep chokepoint promotions use and for the same
   reason — a rule at zero because it is BROKEN looks identical to one at zero
   because the tree is clean. `nested-control-flow`, `no-nested-functions` and
   `no-nested-template-literals` were promoted the same day and the same way,
   each after reaching zero (1, 22 and 10 respectively), fire-checked together.
   `no-nested-conditional` is the last one left at `warn`, at 42; promote it
   the same way, when and only when it reaches zero.

2. **Guardrail tests** (`unit/guardrails/`) — cross-file invariants no
   per-file rule can express:
   - `service-role-authorization` — every `createServiceClient()` call
     site in `app/` contains a recognized authorization step (or a
     justified entry in its EXCEPTIONS list). This is the structural
     backstop for Critical Security Rule #1.
   - `crew-auth-drift` — the `invite_accepted_at` crew-lockout regression.
   - `forbidden-patterns` — Telnyx API confined to `lib/sms/telnyx.ts`
     (the SMS_ENABLED + budget chokepoint), service-key string confined,
     Inngest functions confined to `lib/inngest/functions/`, exactly one
     `serve()` in the Inngest route.
   - `migration-hygiene` — filename format, unique version prefixes,
     CREATE TABLE ⇒ ENABLE ROW LEVEL SECURITY in the same file.
   - `tailwind-color-ratchet` — files that predate the color-token rule
     are baselined; new files may not hardcode Tailwind color utilities,
     and cleaned-up files must leave the baseline. Never add entries.
   - `customer-facing-em-dashes` — no em dash in copy any PM, crew member,
     vendor, owner or guest reads, in ANY spelling: the literal character,
     `&mdash;`, `&#8212;`, `&#x2014;` and `\u2014` are normalised to one form
     before the scan, because the first version checked only the literal and
     left 15 entity-spelled dashes live on the homepage while reporting zero.
     A standalone `'—'` placeholder glyph is
     recognized structurally and needs no entry; `EXCEPTIONS` is `path:line`,
     holds only non-copy uses (today, two regex character classes) and is
     shrink-only, with a staleness check so an entry cannot drift onto an
     unrelated line. `app/admin/**` and the `why:` registry in
     `lib/inspections/forms/index.ts` are out of scope and say so in the file.
   - `n-plus-one-loops` — no Supabase query (or `rpc()` call) inside a
     per-row loop body (`for...of`, `for await...of`, `.forEach`,
     `.map(async`) outside a named, justified `EXCEPTIONS` entry. Classic
     numeric pagination loops and a loop whose body is an Inngest
     `step.run(...)` boundary are structurally exempt.
   - `inngest-insert-idempotency` — every `.from(table).insert(...)` inside
     an Inngest `step.run(...)` body is either guarded (a same-table
     pre-check `select`/`delete`, `onConflict`/`ignoreDuplicates`, a
     `23505` catch, a `dedup(e)?_key` column, or `createPmNotification()`)
     or a named, justified `EXCEPTIONS` entry — the structural backstop for
     the Inngest Functions section's idempotency rule.
   - `inngest-nested-steps` — no step tooling inside a `step.run()` callback,
     checked in BOTH shapes: written there directly, and reached through a
     same-file helper that closes over `step`. The second shape is the point —
     it is how `ownerrez-reviews-sync.ts` read as clean to a lexical scan while
     duplicating an audit row on every connection revocation. Also bans step
     tooling in shared `lib/` modules outside `lib/inngest/`, so the defect
     cannot be relocated somewhere a reviewer of the Inngest function will not
     look. Carries self-check fixtures: the scan is asserted to FIRE on both
     shapes, since a broken checker and a clean tree both return zero.
   - `sensitive-data-logging` — no `console.log`/`error`/`warn`/`info`,
     `reportError()`, or `logAuditEvent(s)(` call references `actual_cost`,
     a guest phone field, SMS body content, or a Stripe/client-secret token
     without masking it — the structural backstop for the sensitive-data
     rule in Code Quality Standards and the Standing Audit Checklist. A
     clean-baseline ratchet, same model as `tailwind-color-ratchet`.
   - Added by the 2026-07-30 pre-launch remediation, one line each — read the
     header comment in each file for the defect it encodes:
     `unbounded-select` (the `max_rows = 1000` rule, `lib/inngest/**`),
     `unbounded-fanout-loops` (a per-tenant fan-out must be bounded/batched —
     note its definition of "bounded" INCLUDES "scoped to a single org", which
     holds only while orgs are small: at ~18 schedules per property a
     334-property org made Pass 1 of `cron/maintenance-schedules.ts` ~1,400
     `step.run`s plus a `step.sendEvent` each in ONE invocation, past Inngest's
     per-run step ceiling, with this guardrail green throughout. That pass is
     now batched via `chunkDueSchedules` (`DUE_BATCH_SIZE` 25, smaller than
     Pass 2's 100 because Pass 1 is per-schedule round trips rather than bulk),
     with the portal events collected and fired in ONE top-level `sendEvent`.
     Batching is only sound there because each unit is already idempotent — a
     WO pre-check plus an optimistic-locked `next_due_date` advance — which is
     what makes a batch an acceptable retry boundary. **A single large tenant
     is the case this guardrail cannot see; check step counts by hand when an
     org-scoped collection scales with properties**),
     `upload-payload-null-fields` (`'x' in payload` in Dexie upload builders),
     `crew-dead-letter-coverage` (cached-table pruning + a retry affordance for
     every `MutationTable`), `external-fetch-timeout` (no `fetch()` without a
     timeout budget), `supabase-error-handling` + `error-reporting-coverage`
     (reads go through `lib/supabase/unwrap.ts`; catches report),
     `org-scoped-storage-paths` (every write to an org-scoped photo bucket goes
     through `orgScopedStoragePath()`), `service-role-org-scope` and
     `organization-members-access` (tenant scoping on service-role reads),
     `auth-user-deletion-org-orphaning`, `webhook-dedup-claim-release`,
     `env-schema-coverage` (`lib/env.ts` stays complete in both directions),
     and `ci-gating` — the enforcement layer's own enforcement: the `checks`
     job still runs every step, no step is `continue-on-error`, `lint` keeps
     its `--max-warnings` ratchet, and the two install-free `db-invariants`
     scripts stay dependency-free and self-disarming.
   - `generated-column-writes` — no `.insert()`/`.update()` payload may name a
     `GENERATED ALWAYS` column. The column list is verified against the live
     `information_schema.columns.is_generated`, NOT against
     `supabase/schema_reference.sql`, which renders generated columns as plain
     `DEFAULT`s and is exactly why this class shipped twice.
   - `absence-reconciliation` — every "delete/cancel/deactivate every local row
     missing from the fetched list" site is registered with HOW it survives an
     empty fetch, and no provider fetch returns `[]` from an error branch.
     Empty is the degenerate input of reconcile-by-absence: it makes every row
     absent. On 2026-07-18 one org's entire Hospitable crew roster was
     deactivated at the same microsecond because `hospFetchTeammates` returned
     `[]` on a non-ok response and the deactivation pass had no guard. The two
     valid protections are NOT interchangeable — `fetch-fails-loud` where empty
     is a legitimate steady state (no calendar blocks, no assignments; a guard
     there would make the LAST one unclearable), `empty-set-guard` where empty
     is implausible and the fetch can't be trusted. Carries a self-check that
     the scan still fires.
   - `public-route-rate-limiting` — every prefix in `proxy.ts`'s
     `TOKEN_ROUTES` has a matching branch in `rateLimiterForPathname()`,
     and the two guessable-invite-token `BYPASS_ROUTES` entries
     (`/accept-invite`, `/crew-invite`, which skip `TOKEN_ROUTES` entirely)
     still rate-limit inline via `inviteAcceptRatelimit` — the structural
     backstop for the Standing Audit Checklist's rate-limiting item.
   - `unreferenced-server-actions` — every exported Server Action has a
     reference somewhere in `app/`/`lib/`/`components/`. **A unit test does
     NOT count as a caller**, and that is the whole point: three superseded
     implementations were found dead in one week (`/wo/[token]`,
     `reportTurnoverIssue`, `updateProperty`), each with a full passing test
     suite. A dead action is not merely untidy — it keeps the API surface of
     the live one while missing the safety its replacement had to learn, so
     whoever revives it inherits the old bug. `updateProperty` would have
     deleted a property's door code on a rename. Shrink-only baseline of the
     15 already dead when it was written; never add to it.
   - `dead-letter-flag-type` — no outbox module declares or writes a boolean
     `failed` (IndexedDB cannot index one, so the flag is silently absent from
     its index), the shared `outbox-primitives.ts` stays a leaf module with no
     imports, and `outboxEngine.ts` never imports a crew-surface module. The
     second and third clauses are what keep joining the shared engine cheaper
     than forking it, which `INSPECTIONS_SPEC.md` §8 identifies as the thing
     that decides whether a new surface inherits the hard-won rules or repays
     for them. Written when the shared engine was found to have drifted back to
     `failed?: boolean` — not yet a live bug, since the only surface on it does
     not index the column, but a trap laid directly in the next one's path.
   - `dexie-db-namespacing` — three principals share one origin's IndexedDB
     (crew, vendor work-order portal, PM dashboard) and each cleanup touches
     only its own prefix. No prefix may be a prefix of another; the dashboard's
     staleness test compares the whole `{userId}-{orgId}` suffix, since
     `startsWith(userId)` would spare every other org of the same user — the
     org-switch case. Exists because the crew sweep keys on a bare user id and
     the dashboard suffix never equals one, so folding it into that prefix list
     would delete a live cache and its queued work orders.
   - `dashboard-dead-letter-coverage` — the crew dead-letter guardrail extended
     to the second surface: every `DashboardMutationKind` has a banner label and
     an upload handler, BOTH outboxes have a dead-letter AND a stalled query
     (a transport failure never sets `failed`, so the stalled surface is its
     only visible one), `failed` is indexed on both, the banner is mounted by
     the dashboard layout, the outbox builds on the shared `OutboxEngine`, and
     the enqueue commits the local write and the outbox row in ONE transaction
     with the drain kick outside it.
   - `gtm-agent-boundaries` — the GTM agents' promises as structure: no email/SMS sender
     imported, prospect-table writes only from the one approved-proposal applier (and held to its
     own rules), no bare `fetch()`, no account deletion or closed-stage write, every model call
     from a billed file, and the Sales Ops draft handler checks the voice, bills the call and has no
     `execute` step. Carries fire-checks for each rule, and the real-tree ones were run against a
     deliberately violating tree (its first draft of the Sales Ops test never ran at all, which only
     the fire-check showed).
   - `node-types-runtime-parity` — `@types/node`'s major equals
     `engines.node`'s and every `node-version:` in `.github/workflows/`.
     Types ahead of the runtime describe APIs that do not exist in
     production, so code type-checks green and throws when it runs. Exists
     because `.github/dependabot.yml` now ignores major bumps here (the
     types are pinned to the runtime by design), and suppressing that PR
     removed the only thing that surfaced drift — including the direction
     Dependabot never watched, where the RUNTIME moves and the types are
     left behind.

3. **`check:ui-classes`** — the raw `btn-*`/`badge-*`/`card` class grep.

   **`check:complexity`** (`scripts/check-complexity-ratchet.mjs`, same
   `checks` job) — per-file ratchet for `sonarjs/cognitive-complexity`, against
   the shrink-only `scripts/complexity-baseline.json`. An unbaselined file may
   have NO violation; a baselined file may not gain one; a baselined function
   may not get WORSE (a count-only check cannot see 45 → 60); and an
   improvement fails too, so the burn-down lands in the baseline diff instead
   of leaving headroom a later regression grows back into. Seed with `--init`,
   lock in a burn-down with `--update` (which refuses to grow the set). Kept
   armed by `unit/guardrails/ci-gating.test.ts`.

4. **DB invariant gate** (`scripts/check-db-invariants.mjs`, CI
   `db-invariants` job) — the live-schema invariants no code-side check can
   see, via `public.db_invariant_report()` against the dedicated E2E
   project: RLS enabled on every public table, no policy-less (deny-all)
   tables outside the script's shrink-only `SERVICE_ROLE_ONLY_TABLES`
   allowlist, a covering index on every FK column, zero `anon` table
   grants (all revoked 2026-07-24 — no client reads tables
   unauthenticated), and every `dedupe_key`/`dedup_key`/
   `source_reference_id`-named column backed by a real UNIQUE or
   partial-unique index. Self-disarms with a warning when the E2E secrets
   are absent, same as the e2e job.

   Check 16 is the GROW-ONLY one, and the only registry in this file that
   grows rather than shrinks: `NARROWED_UPDATE_GRANTS` names the tables whose
   `authenticated` UPDATE grant covers named COLUMNS instead of the whole row
   — `notifications` (read_at), `owner_transactions` (visible_to_owner),
   `reviews` (response_status, updated_at). Each was narrowed because the
   write PATH only ever touched those columns on a table holding a RECORD
   rather than data a user maintains: a table-wide grant let an admin clear
   `owner_transactions.source_reference_id`, the idempotency key those
   service-role upserts collide against, or rewrite a guest's review text from
   devtools. A later `GRANT UPDATE ON reviews TO authenticated` undoes it
   invisibly — no error, no behaviour change, nothing red — so
   `public.db_narrowed_update_grants()` lists every table whose grant covers
   SOME but not ALL columns and a widened table simply drops off it. An entry
   here is a protection, so removing one removes the protection; that is the
   deliberate act, and it belongs in the same commit as the widening.

   **Type drift gate** (`scripts/check-type-drift.mjs`, same
   `db-invariants` CI job, run as its own step after
   `check-db-invariants.mjs`) — diffs `types/database.ts` against the live
   schema via `public.db_type_shape_report()`: every Postgres enum's labels
   vs. its TS union (`ENUM_MAP`), every `public` table vs.
   `Database.public.Tables` (`TABLE_ALLOWLIST` for the deliberately
   unmodeled — `platform_admins`, `system_job_runs`,
   `wo_number_counters`), and column presence for every mapped table
   (`COLUMN_ALLOWLIST` for deliberate mismatches — e.g. the deprecated
   `work_orders.assigned_crew_id`). Closes the exact class of bug that cost
   real debugging time when the E2E project's `wo_status` enum silently
   lacked `quote_requested` — see
   `20260725043000_add_quote_requested_to_wo_status.sql`. Both allowlists
   are shrink-only, same ratchet as `SERVICE_ROLE_ONLY_TABLES`. Self-disarms
   the same way as the other two checks.

   **Migration ledger parity gate** (`scripts/check-migration-ledger.mjs`,
   same `db-invariants` CI job, third step) — diffs `supabase/migrations/*.sql`
   against the live `supabase_migrations.schema_migrations` ledger via
   `public.migration_ledger_versions()`, in BOTH directions. A local file with
   no ledger row means `supabase db push` will replay it; a ledger row with no
   local file means the repo cannot reproduce the database. Production had 36
   and 35 of those respectively on 2026-08-03 (audit H10) — two of them
   SECURITY DEFINER functions that existed in production and in no file
   anywhere. **MCP `apply_migration` without committing the matching file, and
   renumbering an already-applied file, are the two causes** — see the
   Migration discipline rule under "Adding new schema". Grandfathered
   divergence is frozen per project in
   `scripts/migration-ledger-baseline.json`, shrink-only: production's entry
   is EMPTY (hard gate), the E2E project's holds 203 pre-existing entries it
   inherited when branched from prod. A new migration is by definition not in
   the frozen set, so parity is mandatory for it on every project.
   `--update` refuses to grow a set; `unit/guardrails/ci-gating.test.ts`
   enforces the empty-prod and ceiling rules with no DB access.

   **Cross-tenant isolation probe** (`scripts/rls-isolation-probe.sql` via
   `scripts/run-rls-probe.sh`) — a MANUAL audit, deliberately NOT a CI gate.
   Listed here because it is the only thing anywhere that measures what an
   authenticated user can actually SEE rather than what the schema says: checks
   11-13 read policy SHAPE, and a policy scoped to the wrong column or joined
   through the wrong relation is well-formed and passes all of them. It
   impersonates a real user the way PostgREST does (`SET ROLE authenticated` +
   `request.jwt.claims`, which is what `auth.uid()` reads) and counts
   foreign-org rows across 12 tables. Always 0 if RLS is right; last run
   2026-08-17 against production, 1079 foreign rows present, 0 visible.
   **Three things make a zero mean something, and all three are asserted rather
   than printed for a human to notice:** it SEEDS its own foreign tenant rather
   than hoping one exists (the E2E project has exactly ONE org — without the
   seed it would report all-zero while proving nothing); it seeds a row in the
   user's OWN org and requires it to be visible (E2E's ambient tenant data is
   created and torn down by the Playwright suite, so an assertion on it went
   1 → 0 within a minute); and it plants a CANARY — a throwaway table with a
   deliberately blanket-true policy the probe must be able to see, because a
   blind probe and a passing one produce the same row of zeros. Everything is
   inside one transaction ending in `ROLLBACK`, which is what makes
   `pnpm run check:rls-isolation:prod` safe. bash + psql rather than another
   `.mjs` because it needs a session that can hold a transaction across the
   role switch: PostgREST cannot, and an RPC cannot either — Postgres rejects
   `SET ROLE` inside a `SECURITY DEFINER` function, and owning that function as
   `authenticated` fails at creation since that role has no CREATE on schema
   `public`. **It was a CI step for a few hours on 2026-08-17 and was removed**:
   the session connection is a second secret, the gate got armed before that
   secret existed, and the job then failed three consecutive runs for a reason
   no code change could fix. If you re-wire it, add the secret BEFORE arming
   anything — see `docs/E2E_SETUP.md` §4a.

5. **Semgrep rules** (`.semgrep/`, CI `semgrep` job) — real TypeScript AST
   matching, so a rule survives reformatting, renamed intermediates, and
   multi-line call chains that defeat the text-scanning guardrail tests. Two
   families, gated differently; read `.semgrep/README.md` before adding one.
   - `.semgrep/chokepoints.yml` — a capability with exactly ONE legitimate
     owner, named in that rule's `paths.exclude`. At **0 findings**, which is
     what lets it gate at `--error` across the whole tree. Covers: the service
     role key outside `lib/supabase/server.ts`, Telnyx outside
     `lib/sms/telnyx.ts`, a raw `<limiter>.limit(` outside `lib/rate-limit.ts`,
     a role-filtered `organization_members` read outside the auth helpers /
     `getPmMembersByOrgIds`, an outbound `fetch()` to a literal `https://` URL
     with no `AbortSignal`, `void` on a lazy PostgREST builder (the request is
     never sent), `getPublicUrl()` on the three private buckets, the
     `memberships`/`work_order_notes`/`assigned_crew_id` names that do not
     exist, a `.select()` filtered by a DATE RANGE with nothing bounding its
     row count (`-windowed-select-unbounded`, added 2026-08-27 — a window caps
     the days, not the rows, so the ceiling is entities x period; orthogonal to
     the ladder below, which asks what SCOPES a read rather than whether its
     apparent bound is real), and — PROMOTED 2026-08-11 — the whole Supabase
     error-handling
     family: a discarded write result, `data` destructured without `error`,
     and the same in a `Promise.all` fan-in. Promotion is the ratchet's
     purpose, and it requires deleting the rule's `baseline-counts.json` key
     in the same change plus a fire-check (violation + a correct CONTROL,
     confirm the rule catches the first and not the second, revert) — a rule
     at 0 because it is BROKEN looks identical to one at 0 because the tree
     is clean.
   - `.semgrep/ratchet.yml` — a defect class with many legitimate owners and
     many live sites. As of 2026-08-11 it holds the unbounded-`.select()`
     ladder below and nothing else (92 findings); everything that ever
     reached 0 has been promoted out. Gated on
     `--baseline-commit` (only findings NEW vs. the PR base fail) plus
     `.semgrep/baseline-counts.json`, a committed per-rule count that
     `scripts/check-semgrep-ratchet.mjs` allows to move only DOWN. Lock in a
     burn-down with `node scripts/check-semgrep-ratchet.mjs --update`.
   - **Severity inside a ratchet family matters as much as the pattern.** The
     single `fieldstay-supabase-unbounded-select` rule reported 284 findings,
     every one pattern-correct and most of them the case this file explicitly
     permits (one org's page). It is now six mutually exclusive, exhaustive
     tiers ranked by what actually bounds the result set —
     `-table-scan` (nothing but the table, ERROR, 38 → **0, PROMOTED to
     `chokepoints.yml` 2026-08-01**),
     `-cross-tenant` (no org scope AND no parent row, ERROR, 53 → **0,
     PROMOTED to `chokepoints.yml` 2026-08-02**),
     `-single-parent` (one non-org parent id, no org scope, WARNING, 47 → **0,
     PROMOTED to `chokepoints.yml` 2026-08-12**),
     `-global-table` (the table has no `org_id` column, ERROR, 5 → **0,
     PROMOTED to `chokepoints.yml` 2026-08-07**),
     `-in-list` (one org but sized by an `.in()` array, WARNING, 46 → **0,
     PROMOTED to `chokepoints.yml` 2026-08-12**),
     `-org-scoped` (one org, one parent — hygiene only, INFO, 113).
     **`-single-parent` reached 0 on 2026-08-12, and this one was a genuine
     burn-down** — all 16 sites bounded, none reclassified. Two were not
     hygiene. `lib/dexie/sync/turnovers.ts` read a crew member's ENTIRE
     assignment scope unbounded, and `reconcileRemovedTurnovers` bulkDeletes
     every cached turnover absent from that set along with its checklists — so
     past ~1000 lifetime assignments (a cleaner reaches that inside a year) the
     device would erase turnovers that were still assigned, and with no ORDER BY
     it would erase a different arbitrary set each sync rather than settling.
     Paginated via a new `fetchAllPages()` in `lib/dexie/sync/chunked.ts`. The
     OwnerRez booking upsert is written up separately below. The rest took an
     explicit `.limit()`, chosen by what truncation would actually corrupt: a
     total (YTD spend, work-order line items), a legal artifact (the GDPR
     export, account-deletion's owned-org set), or merely a list. Fire-checked
     before promoting, same protocol as the tiers before it: an unbounded
     single-parent read FIRED, a `.limit()`-bounded control did NOT, and an
     org-scoped control landed in `-org-scoped` — confirming both that the rule
     works and that the ladder is still a partition.
     **`-in-list` reached 0 the same day**, immediately after `-single-parent`.
     Each `.limit()` is sized by what truncation would corrupt rather than by a
     uniform number: `.limit(ids.length)` where the read really is one row per
     id (OwnerRez property resolution, catalog picks, the turnover fan-out), and
     a real ceiling where the `.in()` is on a STATUS enum — in which case the
     row count scales with the ORG'S DATA, not with the list, and the tier name
     misleads. Two were that shape: the maintenance board's open work orders
     and `lib/notifications.ts`'s vendor-compliance read, both of which would
     have silently under-reported rather than shown a visibly short list.
     Fire-checked before promoting, same protocol.

     The ladder is now `-org-scoped` alone, and a site-by-site audit of all 65
     on 2026-08-12 found that "hygiene-only" was ALMOST right but not entirely.
     Six were bounded and the rest verified against live per-property ratios
     rather than assumed. The distinction that matters inside this tier is
     whether the table grows with the ORG'S SIZE (plan-capped, so safe) or with
     TIME. Safe: properties, crew_members (1.2/property), vendors (0.6),
     checklist_template_sections (7.3 — the highest, ~365 at 50 properties),
     and every template/config table. Also safe once checked: the `bookings`
     and `turnovers` page reads, which look unbounded but carry date windows.
     NOT safe: `maintenance_schedules` at ~18 per property
     (~900 at the 50-property target, crossing `max_rows` at about 56) and
     `property_assets`, where asset_type_standards' 21 types put a fully
     catalogued 50-property portfolio at ~1050. Neither is a page-render
     nicety — a truncated read drops scheduled maintenance and assets off the
     page silently. Treat a NEW finding in this tier as a prompt to ask which
     of those two kinds of growth applies, not as automatically ignorable.

     **Those two, plus the maintenance board's open-`work_orders` read, are now
     DRAINED rather than `.limit()`-bounded**, and the reason is the rule this
     whole tier turns on. A fixed `.limit()` is a guess at a portfolio size, so
     it fails exactly like `max_rows` does — a short set, a 200, no signal —
     just at a number we chose. The three caps here were 2,000 / 3,000 / 2,000,
     sized for the 50-property target; a 334-property portfolio carries ~6,000
     schedules and ~3,000-7,000 assets, so all three truncated at the size where
     completeness actually mattered. `drainBoard()` in
     `app/(dashboard)/maintenance/page.tsx` pages them through `fetchAllRows`
     instead, which is complete at any size and turns "too big" into a loud
     labelled throw at `MAX_BOARD_ROWS`. **Prefer a drain over picking a bigger
     number** — the bigger number is the same bug with a later trigger date.
     The same applies to `ical_feeds` (one per property per listing platform,
     crossing `max_rows` around 350-500 properties), drained in both
     `settings/integrations/page.tsx` and `lib/integrations/health.ts`.
     Tier 1 WAS the burn-down target and reached 0, so it now gates at
     `--error` across the whole tree rather than only on findings new vs. the
     PR base — a single unbounded table read anywhere fails the build. Its
     `baseline-counts.json` key was deleted in the same change, per the
     promotion rule.
     **`-cross-tenant` then reached 0 on 2026-08-02 without a single site
     being fixed** — its 53 findings were 47 parent-scoped reads, 5 reads of
     org-less platform tables, and 1 correctly org-scoped read the matcher
     could not see. Splitting `-single-parent`/`-global-table` out is what
     made the tier mean its name; the same reads are still counted. Promoting
     it required two checks a count of 0 cannot give you: that the rule still
     FIRES (verified against a deliberately cross-tenant read plus org-scoped,
     dotted-org-scoped and parent-scoped controls — a rule at zero because it
     is broken looks identical to one at zero because the tree is clean), and
     that its `metavariable-regex` negatives — which only recognise a
     string-literal column name — cannot be tripped by a dynamic
     `.eq(someVar, …)`; there are currently zero such call sites.
     **Two invariants make a "0"
     here trustworthy, and both are enforced rather than asserted:** the
     ladder must stay a partition (one site, one tier — enforced by
     `scripts/check-semgrep-ratchet.mjs`, which caught a real 2b/2c overlap
     that had inflated the total by one), and the org matcher must be
     dotted-aware (`.eq('rel.org_id', …)` through an `!inner` join IS org
     scope; the literal `'org_id'` matcher counted a single-tenant read as a
     cross-tenant scan). The global-table list is derived from the live
     schema — no `org_id` column and no FK to a table that has one — never
     hand-curated, and those tables stay COUNTED because `profiles` /
     `processed_webhooks` / `support_kb_chunks` still truncate at 1000.
     **`-global-table` then reached 0 on 2026-08-07, and unlike `-cross-tenant`
     this one was a real burn-down** — its 5 sites were bounded, not
     reclassified: an explicit `.limit()` on the four Server Component pages
     reading `maintenance_catalog_items`, `inventory_catalog` and
     `integration_providers` (×2), and `fetchAllRows()` on the one Inngest
     step reading `platform_inventory_template_items`, matching its sibling
     `inventory_catalog` read in the same function. Same before-promoting
     fire-check as `-cross-tenant`: a deliberately unbounded
     `integration_providers` read was reintroduced in a scratch file,
     confirmed to fail `semgrep --config .semgrep/chokepoints.yml --error`,
     then reverted.
     `lib/inngest/**` gets no tier of its own because
     `unit/guardrails/unbounded-select.test.ts` already gates it at file
     granularity. See `.semgrep/README.md` for the semgrep mechanics
     these tiers depend on (a positive `pattern-inside` must not be wrapped
     in `pattern-either`, though a nested `patterns:` block is safe;
     `.in('org_id', …)` is not org scope).
   - **`paths.exclude` expresses ownership; `pattern-not-inside` expresses
     handling.** They are not interchangeable. What makes `lib/sms/telnyx.ts`
     allowed to call Telnyx is its path — its identity as the SMS_ENABLED +
     nudge-budget chokepoint — not anything about the enclosing expression.
     What makes a `.select()` acceptable is that it sits inside a `.limit()`
     call. Using the wrong one gives either a rule that suppresses the same
     construct everywhere it appears in a similar shape, or a permanently
     blind file.
   - **Never** silence a ratchet with `nosemgrep` or a new `paths.exclude`.
     Fix the site or leave it counted. Prefer narrow-and-precise over
     broad-and-suppressed: the naive table-wide ban on
     `.from('organization_members')` gives 17 noisy hits, the role-filtered
     narrowing gives 3 genuine ones.
   - Deliberately overlapping with several `unit/guardrails/` tests, and NOT
     replacing them — those tests carry cross-file invariants (every
     `MutationTable` has a retry affordance, every `TOKEN_ROUTES` prefix has a
     limiter branch, the CI-gating meta-checks) that are not patterns and have
     no semgrep expression.

**The meta-rule: a new convention ships WITH its guardrail.** If a rule is
worth adding to this file, add its ESLint rule or `unit/guardrails/` test in
the same PR — and the CLAUDE.md prose for mechanically-checkable rules
should stay one line pointing at the check. Prose is for judgment calls;
enforcement is for everything else.

---

## Manual Audit Checklist — Items With No Guardrail Yet

Every item in the Architectural Conventions & Standing Audit Checklist above
is either fully automated (a check above catches every instance), partially
automated (a check narrows the item but a real gap remains), or entirely
manual (no mechanical check exists — usually because the item requires
understanding intent/business logic, not just pattern-matching source text).
This section exists so a self-audit or a fresh audit pass knows exactly
which items still need a human/AI reviewer's judgment instead of assuming CI
already covers them. When one of these becomes mechanically checkable, move
it into Structural Enforcement above and delete it from here — per the
meta-rule, prose is for judgment calls only.

### Data Integrity & Concurrency

- **Dedup — non-Inngest write paths.** `inngest-insert-idempotency` only
  scans `.insert()` calls inside Inngest `step.run(...)` bodies. Whether a
  generic provider webhook route actually checks `processed_webhooks`
  before acting, or an ordinary Server Action write is safe against a
  double-submit/retry, is unchecked.
- **Concurrency / race conditions (TOCTOU).** Deliberately left manual —
  a load-then-decide-then-write sequence being race-safe requires reasoning
  about what else could run concurrently, which isn't a source-text pattern.
- **Foreign keys — `ON DELETE` behavior.** The DB invariant gate checks that
  every FK column has a covering index, but not whether its `ON DELETE`
  clause was a deliberate choice (`CASCADE`/`SET NULL`/`RESTRICT`) versus
  left to Postgres's default — there's no way to distinguish "considered
  and chose default" from "never considered" at the SQL level.
- **Atomic multi-step writes / rollback paths.** Whether a multi-table (or
  table-plus-external-system) write has a real cleanup path for a partial
  failure is architectural, evaluated case by case.

### Security & Isolation

- **IDOR (authorization by object ID).** Whether a specific ID-keyed lookup
  re-verifies ownership (vs. just org membership) requires understanding
  what the ID refers to and where it came from — this is exactly the class
  of finding CodeRabbit's review caught manually on PR #512
  (`trackAssignmentAgainstSuggestions`'s service-role write), which is the
  right tool for this category, not a regex guardrail.
- **Rate limiting — login/signup.** `public-route-rate-limiting` covers
  every token-guessable route reachable through our own Next.js server, but
  login/signup/forgot-password/reset-password call
  `supabase.auth.signInWithPassword()`/`signUp()`/`resetPasswordForEmail()`
  directly from the browser — there's no server-side code path in this repo
  for our own limiter to attach to. The only throttle on those four
  endpoints today is Supabase's own platform-level GoTrue rate limiting,
  which isn't visible or verifiable from this codebase.
- **Sanitization — input validation at the boundary.** The
  `dangerouslySetInnerHTML`/`supabase.raw()` bans are enforced, but whether
  a given Server Action/Route Handler actually validates and normalizes its
  input (format-checks phone/email, enforces length limits, strips control
  characters) at the boundary is unchecked.
- **Audit logging coverage.** Whether every security- or account-relevant
  action (role changes, integration connect/disconnect, billing changes,
  data deletion) actually calls `logAuditEvent(s)()` can't be enumerated
  mechanically — there's no fixed pattern distinguishing "this action is
  audit-worthy" from "this one isn't."
- **RLS "manage" policies keyed off an opaque SECURITY DEFINER function.**
  The standard `is_org_member(org_id, ARRAY[...])` policy (Critical Security
  Rules #2) is correct and intentional, but it is opaque to the query
  planner: Postgres cannot push a condition evaluated inside a SECURITY
  DEFINER PL/pgSQL function down into an index scan the way it can a plain
  inlined `org_id = ...` predicate, so a large table's RLS-filtered scan can
  fall back to evaluating the function once per candidate row rather than
  seeking directly via an index on `org_id`. Whether this actually matters
  for a given table depends on its size, its existing indexes, and how
  selective the rest of the query's WHERE clause is — a genuinely
  table-specific, plan-dependent judgment call, not a pattern a text or AST
  scanner can safely flag. A blanket lint of "every RLS-table call site must
  inline an org filter alongside is_org_member()" would fire constantly
  against legitimate ID-scoped writes/reads that are already correctly
  protected by RLS alone (the exact class of false positive the IDOR item
  above warns about) — there is no way to distinguish "this query would
  benefit from an inlined org_id filter for planner reasons" from "this
  query is already fine because RLS forces correctness regardless of the
  plan Postgres chooses" without reading each call site's actual query plan
  (`EXPLAIN ANALYZE`) against realistic data volume. Check this manually,
  table by table, on the tables genuinely at scale (property_assets,
  work_orders, assignment_outcomes, checklist_instance_items, bookings): run
  `EXPLAIN ANALYZE` on that table's hot read path and confirm the plan is
  seeking on an index that includes `org_id`, not sequentially scanning and
  calling `is_org_member()`/`get_user_org_ids()` per row. Do NOT attempt an
  automated lint for this one — a SOURCE lint is what is ruled out, not a
  measurement: `scripts/rls-plan-probe.sql` (`pnpm run check:rls-plans`,
  manual, never a CI gate) seeds a 872-property / 14-org portfolio in a
  rolled-back transaction, impersonates `authenticated`, and asserts each
  dashboard read still seeks an `org_id` index. Carries a canary — one query
  re-measured with `enable_indexscan = off`, which the check MUST reject — for
  the same reason the isolation probe does.

  **Measured 2026-09-26 against that fixture, extended 2026-09-27 to seven
  reads covering all five tables this item names: every one seeks its expected
  index; none evaluates the policy per row.** Two of the seven are not
  org-scoped at all and are probed for exactly that reason — the
  turnover-detail rating read (`assignment_outcomes` by `turnover_id`) and the
  crew PWA's checklist pull (`checklist_instance_items` by `turnover_id`) —
  so the probe carries a per-query `expect_cond` rather than one hardcoded
  org_id assertion. The crew read runs as a CREW principal (a seeded
  auth.users row with a `crew_members` row and no `organization_members` row),
  because the crew half of those policies is the half a PM probe cannot
  reach: on every PM plan it reports `(never executed)`.

  **`checklist_instance_items` is the one worth re-measuring over time.** Its
  policy has no `org_id` path at all — both branches go through
  `instance_id IN (subquery)` — so a crew read materialises that crew
  member's accessible `checklist_instances` set once per query (hashed, not
  per row). At fixture size the planner builds it with a sequential scan of
  `checklist_instances`, and that is the CHEAPER option rather than a missing
  index: with `enable_seqscan = off` an index plan exists and runs faster, so
  Postgres moves off the scan on cost as the table grows. `checklist_instances`
  grows with TIME, not with portfolio size, which is why this one is a
  standing watch item rather than a settled answer. The reason is worth
  knowing before changing a read: it is the application's OWN
  `.eq('org_id', …)` that becomes the index condition, and
  `get_user_org_ids()` is then a hashed SubPlan evaluated ONCE (`loops=1`),
  with the policy left as a cheap post-filter. The `Seq Scan` nodes that do
  appear in these plans sit in the policy's crew-member OR branch and are
  marked `(never executed)` — the PM's `org_id` test short-circuits them. So
  the item's risk is real but conditional: **a read that drops its own
  `org_id` filter and leans on RLS alone is the case that bites**, and that is
  what to look for rather than the policy itself.

  Two findings the measurement added. `property_assets` spends as long
  PLANNING as executing (3.4ms each) because its policy expands to ~47
  subplans — CPU paid per request, before any rows move. And the planner's
  cost estimate for that read is ~360,000 against a 3ms actual, so its plan
  choice is being made on a number that is three orders of magnitude wrong;
  it picks correctly today, but nothing about that is load-bearing.

- **Payload volume is a separate question from plan shape, and it has its own
  probe.** `scripts/payload-volume-probe.sql` (`pnpm run
  check:payload-volume`, manual, never a CI gate) reuses the same
  872-property fixture — now extracted to `scripts/probe-portfolio-seed.sql`
  so both probes describe ONE platform — and measures rows and serialised
  bytes per surface rather than milliseconds. A read can be index-perfect and
  still ship more than a phone can parse; that is the failure the plan probe
  is blind to by design.

  Measured 2026-09-29: the PM boards are NOT the risk — `/turnovers` is
  5,682 rows / 2.32MB and `/ops` is 2,005 / 0.71MB against a 24MB ceiling.
  **The crew device cache is**: 176,640 rows / 104MB at ~2.6 years of one
  crew member's tenure, 100MB of it `checklist_instance_items`, reaching the
  192MB ceiling around year five. It grows with TENURE and never shrinks —
  `fetchAssignedTurnoverIds` has no date window and `pruneLocalCache` derives
  its live property set FROM the cached turnovers, so the turnovers are the
  root of the retention graph and leave only on server-side unassignment. A
  full resync is also 276 sequential round trips, which is ~80s at a phone's
  RTT and is what a new device or `forceFullCrewResync()` pays.

  **Both halves are now fixed, and neither is a bigger ceiling** — same rule as
  the report/export caps above. Re-measured on the same fixture after the
  horizon shipped: **34,140 rows / 19.77MB / 61 round trips**, from 176,640 /
  103.84MB / 276. That is the server payload of a RESYNC, not the resting cache
  (the item purge is device-side and invisible to SQL), and it is pessimistic —
  the horizon bounds the past only, so the remainder is dominated by a forward
  book the fixture seeds at ~14 assignments a day. **The probe's crew reads must
  keep mirroring `fetchAssignedTurnoverIds`**: they did not for one commit after
  the horizon shipped, which would have gone on reporting 104MB for a query the
  app no longer issued. `pruneSettledChecklistItems()` sheds the
  checklist items once the delta cursor has moved past them (100MB → the active
  turnovers only), and `CREW_SCOPE_HORIZON_DAYS` bounds the turnover and
  instance rows plus the resync that fetches them. See the crew Dexie section
  for why the purge trigger is the cursor rather than completion, and why the
  horizon has to exceed the dead-letter window. Nothing on a crew device now
  grows with tenure.

  Both probes plant a canary and both were fire-checked before being trusted:
  the ceiling assertion must fire on an over-ceiling row AND on a surface that
  failed to measure (NULL bytes), and must not fire on a control; the canary
  must fire on an empty result set AND on a one-byte fixture. A probe at
  "everything passes" because it is measuring nothing looks exactly like a
  healthy platform.

### Code Quality

- **A guardrail must scan CODE, not prose.** Most guardrails in
  `unit/guardrails/` are text scanners over the real source tree, and a scanner
  that greps raw source is reading the comments too. That breaks it three ways,
  all three found live on 2026-08-25:
  a REQUIRED pattern satisfied by a comment (`commercial-email-optout` asserted
  the phrase "FAILS CLOSED"; flipping the CAN-SPAM helper to fail-OPEN left all
  nine of its tests green, because the phrase is in the JSDoc);
  an EXEMPTING pattern satisfied by a comment (`inngest-insert-idempotency`
  treats a nearby `onConflict` as proof of a dedup guard, and was waving through
  an unguarded insert because the word appeared in a comment 85 lines above —
  so any file that MENTIONS the word granted its inserts immunity);
  and a BUDGET consumed by a comment (`sensitive-data-logging` matches a
  300-character window after `logAuditEvent(`, and a 52-character comment inside
  one call pushed it to 323, hiding a call that wrote a money figure into audit
  metadata — the exact class that guardrail exists for).
  Use `readCode()` from `unit/guardrails/scan.ts`, which strips comments and
  keeps line numbers so `file:line` allowlist keys stay stable. Where the
  comment genuinely IS the artifact — `inngest-history-secrets`' annotation,
  `redemption-dedup-pairing`'s index name — keep `read()` and say why.
  A scanner that walks the source by INDEX — balancing brackets, slicing a
  method chain — cannot use `readCode()`, which shifts every offset left. That
  module exports two offset-preserving modes for those: `blankComments()` when
  the scan must still READ a literal (the table name in `.from('bookings')`),
  and `blankNonCode()`/`readBlanked()` when a literal's CONTENT could pose as
  the construct being hunted. All three share one lexer on purpose — the two
  guardrails that grew their own each grew a bug with it (a regex character
  class containing a quote swallowed the rest of the file; a block comment
  mid-chain truncated the chain, under-reporting in one arrangement and
  over-reporting in the other). Do not hand-roll a third.
  A fourth instance turned up on 2026-09-29, in the other direction — a FALSE
  POSITIVE rather than a miss. `n-plus-one-loops` read raw source, so a comment
  containing `for (const row of items)` near a query-shaped call was reported as
  an N+1: it fired on a comment in `lib/dexie/sync/turnovers.ts` explaining why
  that function does NOT loop. It walks the source by INDEX (it balances braces
  from the match and derives the line from a slice of the same string), so the
  fix is `blankComments()` rather than `readCode()`, per the paragraph above.
  Fire-checked both ways: a real loop-plus-query is still caught, the same text
  in a comment is not.
  `pnpm run check:comment-blind-guardrails` finds these: it strips every comment
  in `app`/`lib`/`components`, re-runs the suite, and reports any guardrail that
  passes on the real tree and fails without prose. Manual, not a CI gate — it
  rewrites the working tree and restores it with git, and takes two full
  guardrail runs. Run it when adding a scanner-style guardrail.
- **Silent failures — logged with real context.** `sensitive-data-logging`
  checks that existing log calls don't leak banned fields, but not the
  inverse: that a caught error actually gets logged with enough context to
  debug, or that a zero-rows result is distinguished from a query error
  rather than collapsed into the same empty-state UI.
- **Component reuse over hand-rolling.** `check:ui-classes` greps for
  literal `btn-*`/`badge-*`/`card` class strings outside `components/ui/*`,
  but a hand-rolled tab bar or dialog built from raw Tailwind utilities that
  reaches the same visual result slips past it entirely — this is the exact
  gap called out in the Styling Conventions section's `Tabs.tsx` example.
