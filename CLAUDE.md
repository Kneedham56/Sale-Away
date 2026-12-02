# Sale Away With Me

Phone-first reseller app for mommatom (eBay + Mercari/Poshmark/Depop/Vinted/Etsy). Replaces her Excel tracker.
The full plan is `docs/PLAN.md` (all phases are built). Doc tests in "Doc's Test Shop" (eBay sandbox); her business uses real eBay.

**Her workflow** (Home shows it as 5 steps): Trips -> Inventory (To list / Drafted = `ready_to_list`) -> Listed -> Outgoing
(item `sold`, sale `to_ship`/`packed`) -> Completed (`shipped`, or taken down: `donated`/`damaged`/`kept`/`discarded`).
Insights = sales by month, trips, reports, expenses, taxes. `STAGE_STATUSES` in `src/lib/format.ts` maps stages to statuses.

@AGENTS.md

## Stack

- Next.js 16 (App Router, TypeScript, Turbopack, Cache Components on) on Vercel
- Supabase: Postgres + Auth (email + password per member) + Storage (`item-photos` bucket, private)
- Tailwind v4; theme tokens in `src/app/globals.css` (`bg`, `surface`, `fg`, `muted`, `border`, `accent`, `coral`, `danger`, `ok`)
- PWA: `src/app/manifest.ts`, `public/sw.js` (no page/data caching), icons in `public/icons` (`npm run icons`)

## Commands

- `npm run dev` / `npm run build` / `npm run lint` / `npm run typecheck`
- `npm run db:migrate`: applies `supabase/migrations/*.sql` once each (needs `SUPABASE_DB_URL`)
- `npm run add-member -- email "Name" [seller|admin] [--business "Name"]`: creates a login (and a new business it owns)
- `npm run set-password -- email`: prompts (hidden) and sets that member's password
- `npm run import -- "data/<file>.xlsx" [--apply --business "Name"]`: spreadsheet import; dry run writes `data/import-report.md`
- `npm run db:snapshot -- [name]` / `npm run db:restore -- <file> [--business "Name"] [--photos]`: save and put back app data
  (whole database, or reset one business)
  (`data/snapshots/`, gitignored; logins and the eBay connection are never touched)
- `npm test`: node:test suites in `tests/` (run with the react-server condition so `server-only` modules load)
- `npm run ai-eval -- [count] [model]`: prices N sold items with the listing prompt; report in `data/ai-eval.md`

## Layout

- `src/app/(app)/`: signed-in screens (Home pipeline, add, unlisted = Inventory, listed, items/[id] (+ /sell), outgoing,
  completed, insights, sold, sales/[id], trips, expenses, taxes (+ CSV export), reports, settings (+ /ebay), businesses,
  more = menu). `/ready` redirects to Inventory > Drafted. Server actions live in `actions.ts` beside each feature.
- `src/lib/data/`: server data helpers (lookups, lot-code generator `createSource`, tax summary).
- `src/lib/photo-upload.ts`: phone-side JPEG + thumbnail and retrying uploads to `item-photos/<itemId>/`.
- Report views and `tax_summary()` are in `supabase/migrations/20261013000001_phase1_reports.sql`.
- `src/lib/ai/`: prompts (defaults; editable copies live in `settings`), Gemini REST call, JSON schema, tolerant parsers
  for Copy Prompt answers, `suggestListing()` / `quickCheck()` (every run logged in `ai_runs`).
- `src/lib/ebay/`: `EbayClient` (rest + mock, chosen by `EBAY_ENV`), OAuth tokens (refresh token AES-GCM encrypted with
  `EBAY_TOKEN_KEY`), `sync.ts` (orders -> sales, finances -> actual fees/labels/refunds), `publish.ts` (Inventory API),
  `status.ts` (banners + background sync via `after()` when the last sync is >15 min old).
- API routes: `/api/ebay/connect|callback` (OAuth), `/api/ebay/account-deletion` (public, signature-verified),
  `/api/cron/ebay-sync` (Bearer `CRON_SECRET`; Vercel daily cron + `.github/workflows/ebay-sync.yml` every 15 min).

## Conventions

- **Never commit anything under `/data`**, the spreadsheet, exports, or credentials. `.env.local` holds secrets.
- Next 16 renamed middleware to `src/proxy.ts`. With Cache Components, anything reading cookies (auth, Supabase queries)
  must render inside `<Suspense>`. Every route folder under `(app)` has a `loading.tsx` (re-exporting `(app)/loading.tsx`);
  add one for each new route or instant-navigation validation errors appear. The nav reads `usePathname()` inside Suspense.
- **Businesses (workspaces):** every data table has `workspace_id`. The active business id lives in the `sa_ws` cookie and is
  sent as the `x-workspace-id` header by `createClient()`; RLS (`request_workspace()` + `can_access()`) limits every query to
  that business and new rows default to it, so user-client code never sets `workspace_id`. Code using
  `createAdminClient()` bypasses RLS and MUST filter/stamp `workspace_id` itself (eBay sync, tokens, cron, scripts).
  Photos live at `item-photos/<workspace_id>/<item_id>/...` (storage policy checks the first folder).
- Pages call `requireMember()` (`src/lib/auth.ts`) first; it returns the member, the active `workspace` and all
  `workspaces`. Admins (Doc) belong to every business; `/businesses` switches (`/api/workspace?id=`) and creates them.
- Upsert conflict targets include `workspace_id` (e.g. `workspace_id,key`, `workspace_id,name`).
- `createClient()` from `@/lib/supabase/server` acts as the user; `createAdminClient()` bypasses RLS and is for
  server jobs only (eBay tokens, cron, account deletion).
- Dates are her local (Las Vegas) dates: use `todayIso()` from `src/lib/dates.ts`, never `new Date()` in renders.
- Mutations: server actions return `ActionResult` via `attempt()` (`src/lib/form.ts`) and call `refresh()`.
- Unknown values are `null`, never 0 (cost, category, etc.). Money is `numeric(10,2)`.
- Net profit, days active and monthly totals are computed in views (`sales_view`, `items_view`, `monthly_summary`).
- Schema changes: add a new timestamped file in `supabase/migrations/`; never edit an applied one.
- Each business picks its eBay with settings `ebay_environment` (mock | sandbox | production, default `EBAY_ENV`) and
  `ebay_publishing`; read it with `ebayModeFor(workspaceId)` (`src/lib/ebay/mode.ts`). Real-eBay publishing needs the
  business switch AND `EBAY_WRITE_ENABLED=true`. Sandbox and production keys are separate (`*_SANDBOX` env vars), never mixed.
- All eBay calls go through `getEbayClient(env, workspaceId)`. Mock never writes her data
  (sync and publish are previews); sandbox sales are stored with `environment = 'sandbox'` and excluded by `sales_view`,
  so always read sales through `sales_view` (or filter `environment`). Taking a listed item down or selling it elsewhere
  calls `endListing()`, and edits on a listed item (price, title, condition, package size, photos; diffed by
  `diffForEbay()` in `src/lib/ebay/revise.ts`) call `reviseListing()`; both handle app-posted listings
  (Inventory API) and her Seller Hub listings (Trading API: ReviseFixedPriceItem / EndFixedPriceItem) via `items.ebay_item_id`.
  Photo add/delete/reorder saves first, then pushes (warns on failure); the item page's "Update eBay listing" re-sends all.
  eBay photo links are cached on `item_photos.ebay_picture_url`. Seller Hub listings keep photos she added on eBay itself.
- **Relist** (`relistItem()`, item page box; Listed > "Relist due", settings `relist_days`, default 180): always ends the
  old listing first, then reposts (app listings: `publishItem` on the same offer = new item number; Seller Hub:
  RelistFixedPriceItem). `syncListings()` follows a listing she relisted by hand in eBay (same unique SKU, new item
  number) and copies eBay's price into Sale Away (blank prices filled quietly; real changes logged as "Changed on eBay").
- **Listing queue** (`/queue`, `src/lib/queue.ts`): items from the photo inbox (title `BATCH_TITLE` until accepted) ->
  `suggestListing`. Items at or under settings `queue_quick_max` (default $20), KEEP and unflagged go to Quick send (accept + post in
  one tap); the rest to Review (item page).
- **Photo inbox** (`src/lib/inbox/`, top of `/queue`): Take photos (in-app camera) or Add photos -> JPEG on the phone -> kept in
  IndexedDB (`src/lib/outbox.ts`) until `/api/inbox/upload` confirms -> `inbox_photos` (waiting, in the order taken). Sort ->
  `sortPhotos` (product / note card / other) -> she checks -> `inbox_save_item` makes each item in one transaction from copies; or
  "These are all one item". Inbox originals are only purged 30 days after being used or removed (daily cron), never while waiting.
- Multi-photo Gemini calls use `numberImages` and check every photo was answered: unnumbered, the fast model miscounts.
- Manual "Mark listed" never posts; List on eBay does. Conditions come from the
  category's allowed list (Metadata API) via `conditionFor()`. `npm run ebay:sandbox-setup` prepares a fresh test seller.
- FLYP bridge: FLYP (her cross-lister) ends the eBay listing when an item sells on another site. `syncListings()` reads
  her live listings hourly (Trading API GetMyeBaySelling, works for Seller Hub listings), links them to items (backfills
  `ebay_item_id`, moves items listed elsewhere to Listed) and sets `items.ebay_ended_at` on listed items whose listing
  vanished without an eBay order -> "Sold somewhere else?" on Home / Listed / the item page. Flags only after a full read.
- **eBay first, Sale Away is the source of truth:** taking a listed item down, sending it back to inventory, and price/title
  edits call eBay BEFORE saving. If eBay refuses, nothing changes: `ebayProblem()` (`src/lib/ebay/errors.ts`) turns the error
  into a plain message + fix (`ErrorHelp` on `ActionResult`), shown by `<ActionError>` (Connect eBay / Text Doc the details);
  `<ForceCheckbox>` posts `ebay_skip` to save in Sale Away only. Selling elsewhere always saves the sale and warns instead.
- **SKUs are unique:** eBay treats a SKU as one product, and posting under a SKU it already knows rewrites that listing. Her
  custom labels repeat, so every app-posted SKU is her label + ` #<item number>` (`withItemNumber`), and publishing refuses
  if eBay already has a live offer for the SKU.
- **Store categories:** her eBay Store has its own categories (Women's > Tops, Holiday > Christmas, ...). Each post sends
  `storeCategoryNames` (eBay's form: "Holiday/Christmas", no leading slash): `items.ebay_store_category`, else
  `guessStoreCategory()` (`src/lib/store-category.ts`) from her Sale Away category, learning her picks in settings
  `store_category_map`. If eBay rejects it, the item still posts (under Other) and `ebay.store_category_rejected` is logged.
- AI listing model: `gemini-3.5-flash` with low thinking (the `gemini-flash-latest` alias became slow, 1-4+ minutes).
  `callGemini` hands over to the quick model after `mainTimeoutMs` (75s) so she always gets an answer.
- Clothing/shoe/bag `items.measurements` ([{name, value}] inches) are appended to the eBay description.
- Labels she buys on eBay are paid via PayPal, so eBay Finances never reports them: Outgoing's Shipped takes a label cost.
  Her $21.95 eBay Store fee is added as a monthly expense by the sync (`addStoreFees`, settings `auto_store_fee`).
- Every eBay write is logged to `activity_log`. Buyer names/addresses are scrubbed 30 days after shipping.
- AI goes through `suggestListing()`; it only fills fields. She accepts (item -> Ready to List); the AI never publishes.
