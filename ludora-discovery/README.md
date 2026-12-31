# Ludora

Collect Mexican online boardgame and tabletop store listings with the Brave Search API.

The collector searches Brave, deduplicates candidate store domains, fetches each store website, and stores dirty discovery records in Postgres with:

- `store_name`
- `canonical_domain`
- `website_url`
- `instagram_url`
- `facebook_url`
- `city`
- `state`
- `country`
- `store_logo`
- `status`
- `confidence`
- `source_queries`
- `evidence`

The filter is intentionally strict: accepted results must look like Mexican online stores that sell board games, tabletop games, card games, miniatures, or TCG products. Marketplaces, social-only pages, blogs, news, publishers, and event pages are excluded where possible.

## Quick Start

From `C:\PROJECTS\ludora\ludora-admin\ludora-discovery`:

```powershell
python .\scripts\collect_boardgame_stores_mx.py --query-scope expanded --verbose
```

The script reads `BRAVE_SEARCH_API_KEY`, `LUDORA_DATABASE_URL`, and BGG configuration from `.env` by default:

```text
BRAVE_SEARCH_API_KEY=your_brave_key_here
LUDORA_DATABASE_URL=postgresql://user:password@localhost:5432/ludora
BGG_API_TOKEN=your_bgg_token_here
BGG_API_BASE_URL=https://boardgamegeek.com/xmlapi2
```

You can still override them with environment variables, `--api-key`, or `--database-url`.

Database output:

```text
discovery_store_candidates
```

## Database Persistence

Use incremental patches in `..\database\patches` for existing databases. The shared `schema.sql` file is a snapshot/reference and is not the routine update mechanism.

Apply only the patch required by the change after explicit DDL/DML approval:

```powershell
psql "$env:LUDORA_DATABASE_URL" -f ..\database\patches\YYYYMMDD_NNN_description.sql
```

Store candidates are persisted by default. To also extract raw listing candidates from accepted store homepages:

```powershell
python .\scripts\collect_boardgame_stores_mx.py --collect-listings --listing-limit 100
```

The database path writes only dirty discovery tables. Curated `stores`, `items`, and `offers` are created by the admin workflow.

## Optional Discovery API

The admin service runs discovery operations locally by default. The HTTP API is kept for direct debugging and fallback testing with `LUDORA_DISCOVERY_RUNNER=http`.

Run the local operations API only when you need direct debugging or HTTP fallback testing:

```powershell
$env:PYTHONPATH='src'
python -m ludora.api --host 127.0.0.1 --port 8001
```

The API reads `BRAVE_SEARCH_API_KEY`, `LUDORA_DATABASE_URL`, and `BGG_API_TOKEN` from `.env` by default, matching the CLI. For local development you can point it at the admin-service env file if that is where the shared credentials live:

```powershell
python -m ludora.api --host 127.0.0.1 --port 8001 --env-file ..\ludora-admin-service\.env
```

Some stores block plain HTTP crawlers but allow a real browser session to read their product sitemap and product pages. Enable the browser-backed fallback before starting the API:

```powershell
$env:LUDORA_BROWSER_FETCH_ENABLED='true'
```

Moonlight discovery (`moonlightgamestore.com` and its `www` alias) uses a separate
plain HTTP request profile for sitemaps, homepage fallback, and product details.
Its default User-Agent is the deployed Chromium identity validated on 2026-10-11:
`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.7827.55 Safari/537.36`.
After validating a newer identity, set `LUDORA_MOONLIGHT_USER_AGENT` in the worker
environment or the discovery operation's `.env`/`env_file`; the environment takes
precedence. Do not append the collector identifier, which the site rejected.
This profile does not change other stores or Shopify Web Bot Auth.

Moonlight's crawl fails on HTTP 403 before attempting browser fallback or another
URL. It also fails on three consecutive observed connection refusals across
static and browser fetches; successful access resets the counter. The existing
failed-job path retains saved progress and marks coverage as interrupted. Product
request pacing remains at least three seconds, and browser rendering fallback
remains available for otherwise accessible pages.

Browser fallback uses the installed Chrome executable when available. You can override it with:

```powershell
$env:LUDORA_BROWSER_EXECUTABLE_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'
```

## Mercado Libre México affiliate lists

In Admin → Stores, set **Platform** to `ml_affiliate`. In **Website URL**, paste
one or more HTTPS links from **Compartir lista**, separated by commas.
Both `meli.la` share links and full México list links are supported.

```text
https://meli.la/FirstList, https://www.mercadolibre.com.mx/social/example/lists/second-list
```

The example uses placeholder links. Omit empty entries and use `%2C` for a
literal comma inside a URL. Admin trims spaces around each entry and keeps
the first copy of repeated links. A profile URL or individual product page
cannot serve as a list. A short link must resolve to an affiliate list.

All lists on the same store share one inventory. If a seller listing appears
on multiple lists, the first priced card in the configured order wins.
When a listing moves, the next successful update uses the new list and card
URL on the existing store item. Reuse the same store when replacing lists.
Items that already belong to other store IDs stay on those stores.

Mercado Libre's [affiliate obligations](https://www.mercadolibre.com.mx/ayuda/obligaciones-complementarias-afiliado_32818)
restrict automated data extraction. Confirm authorization before running the
provider against a live list. Configuring a store and enabling its jobs are
separate from installing the code.

Discovery and updates always run Playwright with headed Chrome or Chromium,
even when general browser fallback is off. Each uncached scan opens one
isolated, signed-out browser session for the lists and pages it needs.

On Linux, install the full browser with `python -m playwright install chromium`
and install the distribution's `xvfb` package. The browser worker starts its
own private Xvfb display and closes it after the scan. It needs neither
`xauth` nor a shared desktop. On Windows, Chrome opens on the local desktop.
If the display cannot start, the scan reports an error and leaves saved
offers unchanged. Other store types keep their existing browser settings.

The reader waits for a rendered price and keeps the original card links.
If Mercado Libre denies access or redirects to sign-in or verification, the
scan fails without changing saved offers. Check `ml_affiliate.list.failed`
in the trace for the error and any HTTP status. A browser session alone
does not guarantee access.

With automatic discovery enabled, Admin schedules Mercado Libre separately
at 01:00, 09:00 and 17:00 Mexico City time. Enable `discovery_active` and
disable `update_active` for a store using this schedule. The sync uses
discovery even when the continuous updater is disabled.

Each discovery run scans the configured lists once and uses the same snapshot
to refresh active existing offers and discover new cards. The refresh only
changes commercial data, list and product URLs, and refresh bookkeeping.
It records price changes in `store_item_price_history` and keeps reviewed
titles, classifications, listing status, catalog matches, and affiliate links.
Inactive records remain untouched. A current updater lease protects its offer.
Check the discovery trace event `ml_affiliate.sync.completed` for the number
of refreshed, skipped and new candidates. The discovery job counters count
new and retried candidates separately from refreshed offers.

Discovery sends new cards through the existing classifier and matcher. The
seller listing ID identifies an offer within a store. For catalog pages this is
the `wid` value, which can differ from the product ID in the path. Each offer
retains the card's full destination in `source_url`, including its query and
fragment. Only the matching list link goes in `source_listing_url`. Ludo Radar opens
the saved `affiliate_link` when valid and otherwise uses the card destination.
Refreshing a listing leaves its manually entered affiliate link untouched.

Manual updates scan all lists once per store during a job. The continuous
worker can stop at the first priced match and reuse list snapshots for up
to five minutes. Changing the URL set or order invalidates the store cache.
Both match current MXN prices by listing ID without opening product pages.

Discovery and both update paths treat every valid priced seller card as
`available` with availability source `ml_affiliate`, even when the card says
sold out or paused. Discovery and the update worker can mark an offer
`unavailable` only after a complete scan of every configured list confirms
its seller listing ID is missing. The previous source list must still match
a configured link or its resolved list. Replacing a list alone cannot retire
all the offers it used to contain. Updates preserve the last price, links
and last-seen time of a missing offer.
The listing stays active and eligible for later updates without sitemap
enrollment. A priced card with the same seller ID restores availability.

The reader waits for the list's pagination controls when the reported total
exceeds the number of cards on the page. It follows enabled **Siguiente**
links within the same list and stops at a disabled final link. Check
`ml_affiliate.list.loaded` for the page and product counts. Only
`complete_listing_ids=true` can establish absence. The reported `totalItems`
must stay consistent across pages and match the number of distinct seller
IDs, with every card identifiable. For an empty list, the same page metadata
object must contain the matching `listId`, a zero `totalItems` count and an
empty `polycards` array. Missing or conflicting data leaves unmatched offers unchanged.
An unpriced card counts toward ID coverage but leaves that offer's price and
stock unchanged. A `partial` scan can still refresh the priced cards it read.

Mercado Libre documents commissions on purchases made through a
[shared list](https://www.mercadolibre.com.mx/ayuda/porcentaje-pago-afiliados_27913).
Attribution when a visitor opens a copied card destination directly is
unverified. An outbound click in Ludo Radar only confirms navigation.

## Chocita continuous item updates

The continuous updater uses Chocita's public WooCommerce Store API for stores
whose database `canonical_domain` is exactly `chocitajuegos.com`, platform is
`woocommerce`, and product source URL has the exact HTTPS Chocita origin. Other
stores keep their existing refresh flow. The adapter is not tied to a particular
numeric store ID.

A claimed item starts one targeted request to `/wp-json/wc/store/v1/products`
with up to 100 product slugs, `per_page=100`, and only the price/stock/identity
fields. The targets are the claimed product plus the oldest eligible existing
store items, excluding competing active non-rejected representatives of the same
source URL and items still in failure backoff or leased elsewhere. Inactive
direct or completed redirect history sharing a target URL does not compete with
its active representative. Slugs select API results; only an exact returned
`permalink` matching a unique requested source URL establishes product identity.
The encoded request URL is limited to 8,000 bytes, so unusually long slugs can
reduce the batch size. There is no catalog page scan or inline HTTP retry.

Each response is cached within that worker session for at most ten minutes,
with a maximum of 100 targets. Entries are scoped by store ID, store item ID, and
exact source URL, consumed once, and discarded on a new batch or worker restart.
Missing or invalid targets also have bounded negative entries. Each subsequent
item still obtains its own normal lease and completes through the existing
timestamp, scheduling, failure-counter and change-log paths. The adapter changes
only price, currency, stock, and their source fields; titles, images, SKU, catalog
associations, confirmation and listing visibility are preserved.

Supported products are purchasable simple products with an explicit null price
range, a positive current `prices.price`, MXN currency, integer minor unit 0–2,
and explicit boolean stock state. The current price, including sale pricing, is
normalized using that minor unit. Missing, duplicate, malformed, ranged, variable,
or unsupported results fail the affected attempt without overwriting product
values or deactivating it. API failures never fall back to HTML, browser, or AI.
HTTP 429 retains its status and `Retry-After` and follows the existing store
cooldown and item retry policy; cached results are invalidated.

Actual API request starts are spaced at least 15 seconds apart. Cache hits do
not wait. An early cache miss can hold the shared worker for at most the remaining
15-second pacing interval plus one HTTP request (the normal 20-second timeout),
then other stores continue. Trace events under `item_update.item.woocommerce_batch`
include the batch ID, request URL, cache hit and snapshot age, together with the
current item/attempt context.

This pacing is local to the continuous worker session. Discovery is a separate
process and retains its current behavior; its requests do not share this throttle.
The existing cooldown is respected and is not reset by enabling the adapter. No
database migration or immediate catalog refresh is required to deploy this code.

## Verified sitemap checks before item updates

Both continuous and manual item updates can check a store's product coverage
before requesting a product. The default empty configuration disables the check.
To enroll a store, compare the sitemap's full URL tree against an independent
catalog source and verify that it includes current products, including
out-of-stock products and the source URL forms stored in Ludora. Set the store ID,
the verified sitemap root, and a conservative coverage floor in the worker
environment or the discovery operation's env file. Keep the JSON on one line.

```dotenv
LUDORA_VERIFIED_UPDATE_SITEMAPS='{"123":{"url":"https://store.example/sitemap.xml","min_urls":100}}'
```

`min_urls` is a lower bound on distinct same-store page paths after URL alias
normalization. For Shopify, it counts each normalized product handle once plus
distinct normalized nonproduct paths. A Shopify sitemap with no recognizable
product handles leaves the usual product update path available.

A usable snapshot requires a complete tree of same-store HTTP(S) XML responses
on standard ports. Missing children, malformed or empty XML, unsafe redirects,
coverage below the floor, and request or traversal limits all leave the usual
product update path available. A well-formed sitemap above the floor can
still omit live products. Recheck
coverage against the independent catalog whenever the store changes how it
publishes product URLs. Shopify URL variants use the same product handle as
the refresh request.

The worker caches a fresh snapshot for up to ten minutes and a failed load for
30 seconds. Reload failures discard expired snapshots. If the collection
deadline expires while a request is still running, the updater falls back and
ignores the late result. Each process allows one sitemap load at a time.
The admin service reads enrollment for scheduling on startup. The manual
updater and continuous worker read enrollment when their run or session starts.

A confirmed miss skips the product request and marks the offer unavailable and
hidden with `availability_source=sitemap_missing`. The updater records the reason
and changed fields in the existing logs. Active unavailable offers at enrolled
stores stay eligible for manual updates and the daily schedule. The updater
requests their product pages when a verified snapshot confirms they are still
listed. If verification is temporarily unavailable, it retries on a later run.
A page that still reports removal keeps the offer unavailable and eligible for
the next daily schedule.

Chocita's continuous lookahead excludes confirmed misses and reserves product
retries for unavailable offers until their own claims. If a store's coverage
changes, remove its enrollment and restart the admin service and continuous
worker. Previously hidden rows stay hidden after disabling the check.
Identify affected offers from the update logs and verify their current state.
Public visibility is read-only in the admin UI. Restoring availability and
visibility requires a separately approved data repair.

## Product-detail pacing and Shopify discovery

Product-detail requests are globally start-paced at three seconds across a discovery process. The throttle spans every store in a batch and also applies to retry attempts.

Discovery still enumerates listings, sitemaps, and Amazon search pages to find new URLs. Before requesting a product, it skips any URL already recorded for that store as either `source_url` or `source_url_origin`, including pending, failed, inactive, and unclassified rows. URL identity is exact after fragment removal; HTTP and HTTPS remain distinct. Early skips emit `inventory.candidate.skipped_existing` (or `amazon_inventory.candidate.skipped_existing`) with `stage=before_fetch` and perform no classification, matching, or persistence. New URLs retain post-fetch redirect validation and pair reconciliation. Existing item refreshes remain the updater's responsibility.

Shopify discovery normally enumerates product URLs from the sitemap. Yellow Rabbit (`yellowrabbit.mx` and its `www` alias) enumerates the paginated public Juegos de Mesa collection followed by the Board Game product-type listing. It keeps each canonical product URL once with the first listing page that showed it, and a listing fetch or parse failure stops the store crawl. All Shopify stores fetch new product details through signed Storefront GraphQL only. A null Shopify product is skipped and logged. A failed store does not stop the remaining stores in the batch, but any store failure causes the parent batch to fail after all stores have run.

For stores marked `jumpseller`, discovery recognizes product entries by their
Jumpseller sitemap priority `0.8`, including root-level product slugs. Homepage,
category, and content entries have different priorities and remain excluded.
The existing sitemap/index traversal and optional `robots.txt` sources support
split sitemaps. If these yield no products, homepage fallback reads same-store
product links from `product-block` cards, using image alt text when a heading
is truncated. URLs are validated, cleaned, and deduplicated before entering
the existing detail, classification, and matching pipeline. This behavior is
platform-specific; other platforms retain their existing URL recognition.
Themes with different sitemap metadata or card markup need separate support;
homepage fallback does not walk category pagination or guarantee full catalog
coverage. An unlimited or positive-limit crawl with no candidates fails
explicitly. A zero limit or a crawl whose candidates all already exist can
complete successfully with zero saved records.

Two stores use domain-specific catalog discovery because their public storefronts do not expose compatible product sitemaps:

- `demonjuegosdemesa.com` walks the storefront's `scpp`/`spage` catalog pages with browser request headers, recognizes root-level product URLs, and reads product identity, price, SKU, and availability from schema.org microdata. Blank source product cards are traced and left unpersisted.
- `diadejuegos.mx` reads category IDs from the public sitemap page, walks the theme's paginated `diadjuegoscms` catalog endpoint, deduplicates category overlap by PrestaShop product ID, and treats the endpoint's explicit price and stock as authoritative over unrelated product-page text.

Nalua (`naluajuegos.com` and `www.naluajuegos.com`) and Revilo Games
(`revilogames.com.mx` and `www.revilogames.com.mx`) combine sitemap URLs with
every page of their complete catalogs: `/2-inicio` for Nalua and `/6-todos` for
Revilo. For non-Shopify discovery, catalog traversal runs even when the sitemap
already contains products, following same-catalog `rel="next"` links while
preserving `?page=`. Revilo's `artículo(s)` pagination counts and Nalua's
`productos` counts are validated separately. When standard sitemap paths yield
no products, discovery reads same-store `Sitemap:` directives from optional
`robots.txt`, including nested indexes with duplicate/cycle guards. Numeric-ID
`.html` product routes are recognized at the root and under product categories;
this recognition is restricted to these stores' exact hosts and excludes
non-product routes and invalid URL authorities.

Catalog URLs take precedence over sitemap aliases of the same PrestaShop product
ID, and sitemap-only IDs still enter the normal detail pipeline. Catalog traces
record each page's count, advertised total, enumerated total, and merged sitemap
count. Missing pages, invalid pagination, repeated products, and coverage
mismatches fail the run; a requested limit emits an explicit partial-coverage
trace. Traversal is bounded at 500 pages. Enumeration performs no product-detail,
AI, or repository work. A read-only URL probe can call
`ludora.nalua_discovery.discover_nalua_product_urls("https://naluajuegos.com/")`
or `ludora.revilo_discovery.discover_revilo_product_urls("https://revilogames.com.mx/")`
with an in-memory trace logger. Each store retains its own catalog trace prefix.
PrestaShop discovery fails explicitly when sitemap and homepage fallback produce
no candidates; an intentional zero limit remains an empty successful result.

Item discovery uses the AI classifier by default. It calls the private loopback CodexAPI `/responses` endpoint, stores the returned reasoning in `classification_reasons`, and fails the discovery run if the classifier request or response contract fails. The OpenAI-compatible request format is transport-only; do not add an official OpenAI Responses or Chat Completions fallback. The classifier itself runs inside the Python discovery operation as the intentional existing direct CodexAPI caller:

```text
AI_ENABLED_CLASSIFIER=true
CODEX_API_BASE_URL=http://127.0.0.1:3001/v1
CODEX_CLASSIFIER_MODEL=gpt-6.1-terra
```

`OPENAI_BASE_URL` and `OPENAI_CLASSIFIER_MODEL` are legacy loopback compatibility aliases only. Set `AI_ENABLED_CLASSIFIER=false` to use the older heuristic classifier.

Amazon store item discovery calls the admin-service AI endpoint to normalize Amazon product titles before saving `store_items`. The route is `POST /admin/ai/amazon-title-extractions`, and it uses the shared admin-service AI configuration described in `..\docs\ai-api-flow.md`.

Discovery-to-admin calls use `LUDORA_ADMIN_API_URL` plus the `X-Ludora-Internal-Token` header sourced from `LUDORA_INTERNAL_API_TOKEN`. Normal local admin-service runs generate this token and pass it to the Python subprocess automatically. If an internal admin call fails, discovery raises the error so the run is marked failed instead of silently storing partial data.

Amazon supports two platform modes:

- `amazon`: `website_url` is an Amazon Stores page. Discovery builds the store search URL from the page ID.
- `amazon_brand`: `website_url` is an Amazon search URL such as `https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming`. Discovery crawls up to 5 result pages and only stores detail pages whose Amazon `Marca` value matches the configured store `name`.

Item embeddings use the official OpenAI embeddings endpoint only. CodexAPI does not support embeddings, so `CODEX_API_BASE_URL` and its legacy aliases are not used for embedding runs; configure `OPENAI_API_KEY=<embeddings only>` and `OPENAI_EMBEDDING_MODEL=text-embedding-3-small`.

For new AI-backed discovery tasks, add the prompt and CodexAPI client to admin-service, expose an admin endpoint, and call that endpoint from Python. The direct Python classifier is the existing intentional CodexAPI caller; embeddings remain official-OpenAI-only by design. AI BGG matching is owned by admin-service: it checks local and BGG cache candidates first, validates any CodexAPI decision against a BGG thing, records the verified title association in the cache, and then performs the normal BGG import.

Classifier results with `LIKELY_NON_BOARDGAME` and confidence greater than `60` are auto-confirmed as not boardgames.

Available endpoints:

```text
GET  /health
POST /operations/store-discovery-runs
POST /operations/stores/{store_id}/item-discovery-runs
POST /operations/item-update-runs
POST /operations/item-embedding-runs
POST /operations/store-discovery-runs/{run_id}/cancel
GET  /operations/store-discovery-runs/latest
GET  /operations/store-discovery-runs/{run_id}
```

## Product-discovery coordinator

Scheduled and manual all-store item-discovery runs select stores with automatic discovery enabled (`stores.discovery_active`). An operator can target a store explicitly even when its automatic discovery is disabled. One product-discovery job may run at a time across batch and single-store entry points; a second product-discovery start is rejected with HTTP `409`.

This product-discovery lock is independent from the continuous item-update lock. Discovery and continuous item updates may run concurrently.

To also export the old CSV/JSON files for manual inspection:

```powershell
python .\scripts\collect_boardgame_stores_mx.py --export-files --output-dir data
```

When `--export-files` is enabled, audit files include every discovered candidate domain that reached enrichment, including rejected domains and the rejection reasons. Use them to understand why a store you expected did not make the final dataset.

Preview the search queries without spending API credits:

```powershell
python .\scripts\collect_boardgame_stores_mx.py --dry-run-queries --query-scope core
```

For broader coverage:

```powershell
python .\scripts\collect_boardgame_stores_mx.py --query-scope full --pages 10 --verbose
```

That uses more Brave requests. Brave Web Search supports up to 20 results per request and offsets up to 9, so `--pages 10` is the broadest setting per query. `expanded` is the default balance between coverage and API usage.

## Options

```text
--query-scope core|expanded|full
--max-queries N
--count N
--pages N
--output-dir data
--env-file .env
--request-delay 1.1
--website-delay 0.3
--max-enrichment-pages 3
--include-low-confidence
--database-url postgresql://...
--collect-listings
--listing-limit 100
--export-files
--dry-run-queries
--verbose
```

## Development

Run tests:

```powershell
python -m unittest discover -s tests -v
```

Optional editable install:

```powershell
python -m pip install -e .
ludora-collect-stores --dry-run-queries
```

Estimate whether a flat reference image appears inside a larger or perspective-distorted candidate image:

```powershell
$env:PYTHONPATH='src'
python -m ludora.image_similarity .\reference-cover.jpg .\product-photo.jpg
```

The command prints the same `sift_homography_v1` JSON result used by the admin service. Its `score` is a calibratable `0..100` signal rather than a probability or a built-in match threshold.

## Spanish Cover Asset Workflow

Use the cover asset helper when a scraped store image has the right Spanish box art but needs a manual crop/perspective edit.

Stage the source image and open it in GIMP:

```powershell
python .\scripts\cover_asset_workflow.py stage "https://store.example/game-box.jpg" --name "Catan Piratas y Exploradores" --s3-prefix "covers/es" --open-editor
```

Export the corrected flat cover from GIMP to the printed `edited.png` path. Then create the final WebP:

```powershell
python .\scripts\cover_asset_workflow.py finish ".\output\cover-assets\catan-piratas-y-exploradores" --public-base-url "https://cdn.example.com" --copy-url
```

To upload to S3 during `finish`, configure:

```text
LUDORA_COVER_S3_BUCKET=your-bucket
LUDORA_COVER_S3_PREFIX=covers/es
LUDORA_COVER_PUBLIC_BASE_URL=https://cdn.example.com
```

Then run:

```powershell
python .\scripts\cover_asset_workflow.py finish ".\output\cover-assets\catan-piratas-y-exploradores" --upload --copy-url
```
# ludora-search
# ludora-discovery
