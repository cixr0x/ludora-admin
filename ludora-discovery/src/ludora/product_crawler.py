from __future__ import annotations

import random
import re
import unicodedata
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from html import unescape
from typing import Protocol
from urllib.parse import urldefrag, urljoin, urlparse

from ludora.browser_fetch import fetch_product_detail_with_browser
from ludora.cancellation import CancellationToken, OperationCancelled, raise_if_cancelled
from ludora.el_duende_variants import InvalidVariantData, extract_el_duende_variants, is_el_duende_url
from ludora.hidralistico_discovery import (
    HidralisticoStoreApiFallback,
    discover_hidralistico_listing_candidates,
    is_hidralistico_store_url,
)
from ludora.item_classification import apply_item_classification
from ludora.listing_extraction import extract_listing_candidates
from ludora import mesa_errante, ml_affiliate
from ludora.models import DiscoveryItemCandidateRecord
from ludora.nalua_discovery import NALUA_CATALOG_PATH, discover_nalua_product_urls, is_nalua_store_url
from ludora.revilo_discovery import REVILO_CATALOG_PATH, discover_revilo_product_urls, is_revilo_store_url
from ludora.moonlight_discovery import MoonlightDiscoveryProfile, StoreDiscoveryAccessStopped, is_moonlight_store_url
from ludora.odoo_stock import LEGACY_ODOO_COMBINATION_PATH, inspect_odoo_stock_page
from ludora.discovery_pairs import discovery_url_pair
from ludora.product_detail_extraction import extract_product_detail_candidate, is_godaddy_product_url
from ludora.product_discovery_throttle import wait_for_discovery_delay
from ludora.shopify_storefront import (
    extract_shopify_storefront_candidate,
    fetch_shopify_storefront_product,
    parse_shopify_storefront_payload,
    shopify_graphql_error_messages,
    shopify_graphql_errors,
    shopify_graphql_is_throttled,
    shopify_discovery_product_from_payload,
    shopify_product_from_payload,
    shopify_product_handle,
    shopify_storefront_endpoint,
)
from ludora.sitemap_discovery import SiteProtectionBlocked, _looks_like_site_protection_challenge, discover_product_urls_from_sitemaps
from ludora.sku_identity import MissingSnapshotOffer, VariantReconciliationDeferred
from ludora.supervised_browser import BrowserFetchFailed
from ludora.trace import NullTraceLogger, TraceLogger
from ludora.update_sitemap import SITEMAP_MISSING, UpdateSitemapChecker
from ludora.webfetch import (
    DEFAULT_FETCH_MAX_ATTEMPTS,
    TRANSIENT_FETCH_STATUS_CODES,
    FetchResult,
    HostThrottleWait,
    PerHostRequestThrottle,
    fetch_html,
    fetch_json,
    fetch_with_transient_retries,
)
from ludora.yellow_rabbit_discovery import discover_yellow_rabbit_product_urls, is_yellow_rabbit_store_url


AMAZON_STORE_PLATFORMS = {"amazon", "amazon_brand"}


class RequestHeadersProvider(Protocol):
    def __call__(self, target_url: str, method: str = "GET") -> Mapping[str, str]:
        ...


STORE_UPDATE_MIN_INTERVAL_SECONDS = 2.0
STORE_UPDATE_JITTER_SECONDS = 1.0
STORE_UPDATE_FALLBACK_COOLDOWN_SECONDS = 30.0
AMAZON_UPDATE_STATIC_FETCH_ATTEMPTS = 1
AMAZON_UPDATE_BROWSER_FETCH_ATTEMPTS = 2
SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS = 3
SHOPIFY_DISCOVERY_THROTTLE_BACKOFF_SECONDS = (60.0, 300.0)
SHOPIFY_DISCOVERY_ERROR_SUMMARY_MAX_LENGTH = 1_200
SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH = 2_000
SHOPIFY_DISCOVERY_TRANSPORT_ERROR_MAX_LENGTH = 500
SHOPIFY_DISCOVERY_ERROR_TYPE_MAX_LENGTH = 100
SHOPIFY_DISCOVERY_SOURCE_URL_MAX_LENGTH = 2_000
SHOPIFY_DISCOVERY_HANDLE_MAX_LENGTH = 500
ASCII_LIGATURE_TRANSLATION = str.maketrans({"æ": "ae", "œ": "oe", "ß": "ss"})
GENERIC_TITLE_MATCH_TOKENS = {
    "base",
    "board",
    "card",
    "cards",
    "combo",
    "edicion",
    "edition",
    "expansion",
    "game",
    "juego",
    "pack",
    "standard",
}


class StoreItemSource(Protocol):
    store_id: int
    platform: str
    website_url: str


class ItemCandidateRepository(Protocol):
    def item_candidate_exists(self, store_id: int | None, source_url: str, source_url_origin: str | None = None,
                              identity_sku: str | None = None) -> bool:
        ...

    def sku_discovery_urls(self, store_id: int, discovered_urls: set[str] | None = None) -> dict[str, bool]:
        ...

    def reconcile_url_skus(
        self, variants: list[DiscoveryItemCandidateRecord], *,
        existing_record: DiscoveryItemCandidateRecord | None = None, lease_token: str | None = None,
        job_id: int | None = None, run_id: str = "", complete_snapshot: bool = True,
    ) -> tuple[list[DiscoveryItemCandidateRecord], DiscoveryItemCandidateRecord | None]:
        ...

    def discovery_url_exists(self, store_id: int | None, source_url: str, *, completed_only: bool = False) -> bool:
        ...

    def list_affiliate_sync_candidates(self, store_id: int) -> list[DiscoveryItemCandidateRecord]:
        ...

    def refresh_affiliate_listings(self, records: list[DiscoveryItemCandidateRecord]) -> int:
        ...

    def upsert_item_candidate(self, record: DiscoveryItemCandidateRecord) -> object | None:
        ...

    def observe_discovery_pair(self, store_id: int | None, discovered_url: str, target_url: str,
                               identity_sku: str | None = None) -> bool:
        ...

    def prepare_discovery_pair(self, record: DiscoveryItemCandidateRecord) -> object | None:
        ...

    def complete_discovery_pair(self, candidate_id: int, *, activate_if_ready: bool = False, non_boardgame_success: bool = False) -> bool:
        ...

    def get_completed_discovery_pair_id(self, store_id: int | None, discovered_url: str, target_url: str,
                                       identity_sku: str | None = None) -> int | None:
        ...

    def complete_item_update_redirect(self, existing_record: DiscoveryItemCandidateRecord, candidate_id: int, **kwargs: object) -> object:
        ...

    def mark_item_update_redirect_retryable(self, store_id: int | None, candidate_id: int, error: str) -> None:
        ...

    def list_confirmed_boardgame_item_candidates(
        self,
        limit: int | None = None,
        store_ids: list[int] | None = None,
        *,
        verified_sitemap_store_ids: tuple[int, ...] = (),
    ) -> list[DiscoveryItemCandidateRecord]:
        ...

    def list_store_item_discovery_sources(
        self,
        *,
        store_ids: list[int] | None = None,
    ) -> list[StoreItemSource]:
        ...

    def update_item_candidate_with_change_log(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        refreshed_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int,
        run_id: str,
        include_title: bool = True,
    ) -> object | None:
        ...

    def update_item_candidate_price_availability(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        refreshed_record: DiscoveryItemCandidateRecord,
        *,
        include_title: bool = True,
    ) -> object | None:
        ...

    def mark_item_candidate_inactive(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int | None = None,
        run_id: str | None = None,
    ) -> object | None:
        ...

    def mark_item_candidate_sitemap_missing(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int | None = None,
        run_id: str | None = None,
    ) -> bool | None:
        ...

    def update_store_item_update_progress(
        self,
        *,
        job_id: int,
        scanned_items: int,
        updated_items: int,
    ) -> None:
        ...


class ItemCandidateProcessor(Protocol):
    def process_candidate(self, candidate_id: int, record: DiscoveryItemCandidateRecord) -> None:
        ...


ItemClassifier = Callable[[DiscoveryItemCandidateRecord], DiscoveryItemCandidateRecord]
BeforeProductRequest = Callable[[str], None]
ItemTitleExtractor = Callable[[DiscoveryItemCandidateRecord], str]
ItemCandidateEnricher = Callable[
    [DiscoveryItemCandidateRecord, DiscoveryItemCandidateRecord],
    DiscoveryItemCandidateRecord,
]
ItemDetailExtractor = Callable[
    [str, str, int | None, str],
    DiscoveryItemCandidateRecord | None,
]


class ProductPageRemovedError(RuntimeError):
    pass


class TransientProductFetchError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        error_type: str | None = None,
        retry_after_seconds: float | None = None,
        status_code: int | None = None,
    ):
        super().__init__(message)
        self.error_type = error_type or type(self).__name__
        self.retry_after_seconds = retry_after_seconds
        self.status_code = status_code


class ProductDetailRejectedError(RuntimeError):
    pass


class ProductDetailRedirect(RuntimeError):
    """A fetched target must be processed independently of the tracked item."""

    def __init__(self, fetched: FetchResult):
        super().__init__(f"Product detail redirected to {fetched.url}")
        self.fetched = fetched


def _check_item_update_redirect(existing: DiscoveryItemCandidateRecord, fetched: FetchResult, platform: str) -> None:
    if not _is_redirected_product_url(existing.source_url, fetched.url):
        return
    if platform.strip().casefold() in AMAZON_STORE_PLATFORMS:
        from ludora.amazon_discovery import _asin_from_url

        original_asin = _asin_from_url(existing.source_url)
        if original_asin and original_asin == _asin_from_url(fetched.url):
            return
    raise ProductDetailRedirect(fetched)


@dataclass(frozen=True)
class SkuPage:
    """Offers observed together, with an explicit guarantee of membership when supported."""
    variants: list[DiscoveryItemCandidateRecord]
    complete_snapshot: bool = True


@dataclass(frozen=True)
class PreparedItemUpdateRedirect:
    candidate_id: int
    target_url: str
    activate_if_ready: bool = False
    non_boardgame_success: bool = False


def prepare_item_update_redirect(
    existing_record: DiscoveryItemCandidateRecord,
    fetched: FetchResult,
    repository: ItemCandidateRepository,
    *,
    platform: str,
    item_classifier: ItemClassifier,
    item_processor: ItemCandidateProcessor,
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    item_title_extractor: ItemTitleExtractor | None = None,
    before_request: BeforeProductRequest | None = None,
    on_reconciled_target: Callable[[str], None] | None = None,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
    lease_token: str | None = None,
    job_id: int | None = None,
    run_id: str = "",
) -> PreparedItemUpdateRedirect | DiscoveryItemCandidateRecord:
    """Use discovery extraction and processing, leaving visibility for finalization."""
    trace = trace_logger or NullTraceLogger()
    requested_url = urldefrag(existing_record.source_url).url
    trace.log("item_update.item.redirect.started", source_store_item_id=existing_record.store_item_id,
              source_url=requested_url, source_url_origin=existing_record.source_url_origin,
              final_url=urldefrag(fetched.url).url, target_store_item_id=None)
    candidate = None
    try:
        neutral = DiscoveryItemCandidateRecord(
            store_id=existing_record.store_id, source_url=urldefrag(fetched.url).url,
            source_listing_url=existing_record.source_listing_url, title="")

        def observe(fetched_target: FetchResult) -> None:
            target = urldefrag(fetched_target.url).url
            amazon_request = platform.strip().casefold() in AMAZON_STORE_PLATFORMS
            if not _valid_discovery_response(fetched_target, requested_url, amazon_detail_request=amazon_request):
                raise ProductDetailRejectedError(f"Redirect target was not a valid product page: {target}")
            if amazon_request:
                from ludora.amazon_discovery import _asin_from_url

                if not _asin_from_url(target):
                    raise ProductDetailRejectedError(f"Amazon redirect target has no ASIN: {target}")
            candidate_id = repository.get_completed_discovery_pair_id(existing_record.store_id, requested_url, target)
            if candidate_id is not None:
                raise ExistingDiscoveryPair(candidate_id=int(candidate_id), target_url=target)

        sku_target = is_el_duende_url(requested_url) and is_el_duende_url(fetched.url)
        if existing_record.identity_sku and not sku_target:
            raise ProductDetailRejectedError("Cannot verify the tracked SKU on an unsupported redirect target")
        keyed_targets = {}
        if sku_target and existing_record.store_id is not None and not existing_record.identity_sku:
            # A URL-only redirect to a known split page can have just one
            # remaining edition. Unkeyed destinations retain normal redirects.
            keyed_targets = {url: True for url, keyed in repository.sku_discovery_urls(
                existing_record.store_id, {neutral.source_url}).items() if keyed}
        try:
            candidate = _fetch_detail_candidate(
                listing_candidate=neutral,
                source_listing_url=neutral.source_listing_url or requested_url,
                platform=platform, browser_fetcher=browser_fetcher, initial_fetch=fetched,
                trace_logger=trace, cancellation_token=cancellation_token,
                before_request=before_request, on_resolved_discovery_response=observe,
                known_sku_urls=keyed_targets if sku_target else None,
                require_skus=bool(existing_record.identity_sku))
            if isinstance(candidate, SkuPage):
                for row in candidate.variants:
                    row.source_url_origin, row.source_url = discovery_url_pair(requested_url, row.source_url)
                    if row.source_url_origin is None:
                        raise ProductDetailRejectedError("Redirect target returned to the tracked source URL")
                    row.store_active = False
                prepared = prepare_sku_update(
                    existing_record, candidate, repository, item_classifier=item_classifier,
                    item_processor=item_processor, trace_logger=trace, cancellation_token=cancellation_token,
                    lease_token=lease_token, job_id=job_id, run_id=run_id)
                if on_reconciled_target is not None:
                    on_reconciled_target(candidate.variants[0].source_url)
                return prepared
        except ExistingDiscoveryPair as pair:
            return PreparedItemUpdateRedirect(pair.candidate_id, pair.target_url)
        if not candidate.title or candidate is neutral:
            raise ProductDetailRejectedError(f"No product details were extracted from redirect target: {fetched.url}")
        candidate.source_url_origin, candidate.source_url = discovery_url_pair(requested_url, candidate.source_url)
        candidate.store_active = False
        if candidate.source_url_origin is None:
            raise ProductDetailRejectedError("Redirect target returned to the tracked source URL")
        if platform.strip().casefold() in AMAZON_STORE_PLATFORMS and item_title_extractor is not None:
            extracted_title = item_title_extractor(candidate).strip()
            if extracted_title:
                candidate.original_title = candidate.title
                candidate.title = extracted_title
        result = prepare_discovery_candidate(
            candidate, repository, item_classifier=item_classifier, item_processor=item_processor,
            trace_logger=trace, cancellation_token=cancellation_token)
        candidate_id = getattr(result, "candidate_id", None)
        if candidate_id is None:
            raise RuntimeError("Redirect target persistence did not return a candidate ID")
        return PreparedItemUpdateRedirect(int(candidate_id), candidate.source_url,
                                         bool(getattr(result, "activate_if_ready", False)),
                                         not candidate.is_boardgame)
    except Exception as exc:
        # A failed candidate write may leave the connection in an aborted
        # transaction. Release it before trace and updater failure persistence.
        connection = getattr(repository, "connection", None)
        if connection is not None:
            connection.rollback()
        trace.log("item_update.item.redirect.failed", source_store_item_id=existing_record.store_item_id,
                  source_url=requested_url, source_url_origin=existing_record.source_url_origin,
                  final_url=getattr(candidate, "source_url", fetched.url),
                  target_store_item_id=getattr(candidate, "store_item_id", None), error=str(exc))
        raise


def finalize_item_update_redirect(repository: ItemCandidateRepository, existing_record: DiscoveryItemCandidateRecord,
                                  pair: PreparedItemUpdateRedirect, *, trace_logger: TraceLogger | None = None,
                                  cancellation_token: CancellationToken | None = None,
                                  **kwargs: object) -> object:
    trace = trace_logger or NullTraceLogger()
    fields = dict(source_store_item_id=existing_record.store_item_id, source_url=existing_record.source_url,
                  source_url_origin=existing_record.source_url_origin,
                  target_store_item_id=pair.candidate_id, final_url=pair.target_url)
    try:
        raise_if_cancelled(cancellation_token)
        result = repository.complete_item_update_redirect(
            existing_record, pair.candidate_id, target_url=pair.target_url,
            activate_if_ready=pair.activate_if_ready, non_boardgame_success=pair.non_boardgame_success, **kwargs)
    except Exception as exc:
        if pair.activate_if_ready:
            try:
                repository.mark_item_update_redirect_retryable(existing_record.store_id, pair.candidate_id, str(exc))
            except Exception as retry_error:
                trace.log("item_update.item.redirect.retry_state.failed", **fields, error=str(retry_error))
        trace.log("item_update.item.redirect.failed", **fields, error=str(exc))
        raise
    trace.log("item_update.item.redirect.completed", **fields, changed=bool(getattr(result, "changed", False)))
    return result


class StoreItemUpdateRecords(list[DiscoveryItemCandidateRecord]):
    def __init__(self, records: list[DiscoveryItemCandidateRecord] | None = None, *, updated_items: int = 0):
        super().__init__(records or [])
        self.updated_items = updated_items


def crawl_store_product_details(
    store_url: str,
    store_id: int | None,
    repository: ItemCandidateRepository,
    limit: int | None = None,
    browser_sitemap_fetch_enabled: bool = False,
    browser_fetch_enabled: bool | None = None,
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    item_classifier: ItemClassifier = apply_item_classification,
    item_processor: ItemCandidateProcessor | None = None,
    request_headers_provider: RequestHeadersProvider | None = None,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
    before_product_request: BeforeProductRequest | None = None,
    platform: str = "",
    moonlight_user_agent: str | None = None,
) -> list[DiscoveryItemCandidateRecord]:
    raise_if_cancelled(cancellation_token)
    normalized_platform = platform.strip().casefold()
    if normalized_platform != ml_affiliate.PLATFORM and mesa_errante.is_store_url(store_url):
        return _crawl_mesa_errante_inventory(
            store_id, repository, limit=limit, item_classifier=item_classifier, item_processor=item_processor,
            trace=trace_logger or NullTraceLogger(), cancellation_token=cancellation_token,
            before_request=before_product_request,
        )
    if normalized_platform == "shopify" and request_headers_provider is None:
        raise RuntimeError("Shopify discovery requires a Web Bot Auth signing provider")
    use_browser_fetch = browser_sitemap_fetch_enabled if browser_fetch_enabled is None else browser_fetch_enabled
    browser_sitemap_fallback_enabled = use_browser_fetch and normalized_platform != "shopify"
    trace = trace_logger or NullTraceLogger()
    access_profile = None
    if normalized_platform not in {"shopify", ml_affiliate.PLATFORM} and is_moonlight_store_url(store_url):
        access_profile = MoonlightDiscoveryProfile(user_agent=moonlight_user_agent, trace_logger=trace)
        request_headers_provider = access_profile.headers_for
    trace.log(
        "inventory.crawl.start",
        browser_fetch_enabled=use_browser_fetch,
        store_id=store_id,
        store_url=store_url,
    )
    if normalized_platform == ml_affiliate.PLATFORM:
        if limit is not None and limit <= 0:
            return []
        inventory = ml_affiliate.load_inventory(
            store_url, store_id, trace_logger=trace, before_request=before_product_request,
            cancellation_token=cancellation_token,
        )
        raise_if_cancelled(cancellation_token)
        existing = repository.list_affiliate_sync_candidates(store_id) if store_id is not None else []
        if not inventory.records and not existing:
            raise ml_affiliate.ListLoadError("Mercado Libre list contained no readable priced product cards")
        known = {row.store_sku for row in existing}
        updates = []
        for row in existing:
            raise_if_cancelled(cancellation_token)
            if row.store_active:
                refreshed = inventory.refresh(row)
                if refreshed is not None:
                    updates.append(refreshed)
        raise_if_cancelled(cancellation_token)
        applied = repository.refresh_affiliate_listings(updates) if updates else 0
        new_cards = [card for sku, card in inventory.records.items() if sku not in known]
        trace.log("ml_affiliate.sync.completed", store_id=store_id, refreshed=applied,
                  skipped=len(existing) - applied, new_candidates=len(new_cards),
                  complete_listing_ids=all(s.complete for s in inventory.lists.values()))
        return crawl_listing_candidates(
            new_cards[:limit], repository, source_listing_url="",
            item_classifier=item_classifier, item_processor=item_processor, platform=normalized_platform,
            trace_logger=trace, cancellation_token=cancellation_token,
        )
    if normalized_platform == "shopify" and is_yellow_rabbit_store_url(store_url):
        products = discover_yellow_rabbit_product_urls(
            fetcher=lambda url: fetch_html(url, include_http_error_status=True),
            store_id=store_id,
            trace_logger=trace,
            cancellation_token=cancellation_token,
        )
        if limit is not None:
            products = products[:max(0, limit)]
        listing_candidates = [
            DiscoveryItemCandidateRecord(
                store_id=store_id,
                source_url=product_url,
                source_listing_url=listing_url,
                title=_title_from_url(product_url),
            )
            for product_url, listing_url in products
        ]
        records = crawl_listing_candidates(
            listing_candidates, repository, source_listing_url=store_url, platform=platform,
            item_classifier=item_classifier, item_processor=item_processor,
            request_headers_provider=request_headers_provider, trace_logger=trace,
            cancellation_token=cancellation_token, before_product_request=before_product_request,
        )
        trace.log("inventory.crawl.completed", record_count=len(records), store_id=store_id, store_url=store_url)
        return records

    browser_session = None
    if browser_sitemap_fallback_enabled and browser_fetcher is None:
        from ludora.browser_fetch import create_discovery_browser_fetcher

        browser_session = create_discovery_browser_fetcher(trace_logger=trace,
                                                           cancellation_token=cancellation_token)
        browser_fetcher = browser_session.__enter__().fetch

    try:
        if is_hidralistico_store_url(store_url):
            trace.log("inventory.hidralistico_store_api.start", store_id=store_id, store_url=store_url)
            try:
                listing_candidates = discover_hidralistico_listing_candidates(
                    store_url,
                    store_id,
                    fetcher=lambda url: fetch_json(
                        url,
                        headers=request_headers_provider(url) if request_headers_provider is not None else None,
                        include_http_error_status=True,
                    ),
                    limit=limit,
                    trace_logger=trace,
                    cancellation_token=cancellation_token,
                    before_request=before_product_request,
                )
            except HidralisticoStoreApiFallback as exc:
                trace.log(
                    "inventory.hidralistico_store_api.fallback",
                    error=str(exc),
                    reason=exc.reason,
                    store_id=store_id,
                    store_url=store_url,
                )
            else:
                source_listing_url = listing_candidates[0].source_listing_url
                records = crawl_listing_candidates(
                    listing_candidates,
                    repository,
                    source_listing_url=source_listing_url,
                    browser_fetcher=browser_fetcher if use_browser_fetch else None,
                    item_classifier=item_classifier,
                    item_processor=item_processor,
                    request_headers_provider=request_headers_provider,
                    platform=platform,
                    trace_logger=trace,
                    cancellation_token=cancellation_token,
                    before_product_request=before_product_request,
                )
                trace.log(
                    "inventory.crawl.completed",
                    record_count=len(records),
                    store_id=store_id,
                    store_url=store_url,
                )
                return records

        catalog_path = None
        catalog_discoverer = None
        if normalized_platform != "shopify":
            if is_nalua_store_url(store_url):
                catalog_path, catalog_discoverer = NALUA_CATALOG_PATH, discover_nalua_product_urls
            elif is_revilo_store_url(store_url):
                catalog_path, catalog_discoverer = REVILO_CATALOG_PATH, discover_revilo_product_urls
        # Sitemap aliases must reach the numeric-ID merge before a result limit
        # is applied. Preserve zero-limit reads and unrelated store behavior.
        sitemap_limit = limit
        if catalog_discoverer is not None and limit is not None and limit > 0:
            sitemap_limit = None
        trace.log("inventory.sitemap_discovery.start", store_id=store_id, store_url=store_url)
        product_urls = discover_product_urls_from_sitemaps(
            store_url,
            browser_fetcher=browser_fetcher if browser_sitemap_fallback_enabled else None,
            browser_fallback_enabled=browser_sitemap_fallback_enabled,
            limit=sitemap_limit,
            request_headers_provider=request_headers_provider,
            trace_logger=trace,
            cancellation_token=cancellation_token,
            **({"access_profile": access_profile} if access_profile is not None else {}),
            platform=platform,
        )
        trace.log(
            "inventory.sitemap_discovery.completed",
            product_url_count=len(product_urls),
            store_id=store_id,
            store_url=store_url,
        )
        if catalog_discoverer is not None:
            product_urls = catalog_discoverer(
                store_url, sitemap_urls=product_urls,
                fetcher=lambda url: fetch_html(
                    url, headers=request_headers_provider(url) if request_headers_provider is not None else None,
                    include_http_error_status=True,
                ),
                browser_fetcher=browser_fetcher if browser_sitemap_fallback_enabled else None,
                browser_fallback_enabled=browser_sitemap_fallback_enabled,
                limit=limit, trace_logger=trace, cancellation_token=cancellation_token,
            )
        if normalized_platform == "shopify" and not product_urls:
            raise RuntimeError(f"Shopify sitemap discovery returned no product URLs: {store_url}")
        if product_urls or catalog_path is not None or (normalized_platform in {"prestashop", "jumpseller"} and limit is not None and limit < 1):
            source_listing_url = urljoin(store_url, catalog_path or "/sitemap.xml")
            listing_candidates = [
                DiscoveryItemCandidateRecord(
                    store_id=store_id,
                    source_url=product_url,
                    source_listing_url=source_listing_url,
                    title=_title_from_url(product_url),
                )
                for product_url in product_urls
            ]
        else:
            trace.log("inventory.listing_fetch.start", source_url=store_url, store_id=store_id)
            def fetch_listing(url: str) -> FetchResult | None:
                return fetch_html(
                    url,
                    headers=request_headers_provider(url) if request_headers_provider is not None else None,
                    include_http_error_status=True,
                )

            fetched_listing = fetch_with_transient_retries(
                store_url,
                (lambda url: access_profile.fetch(url, fetch_listing, fetch_method="static"))
                if access_profile else fetch_listing,
                trace_event="inventory.listing_fetch.http_error",
                trace_logger=trace,
                trace_fields={"fetch_method": "static", "store_id": store_id},
                cancellation_token=cancellation_token,
            )
            listing_failure_status_code = (
                fetched_listing.status_code
                if fetched_listing is not None and fetched_listing.status_code >= 400
                else None
            )
            if listing_failure_status_code is not None:
                fetched_listing = None
            if fetched_listing is None:
                status_suffix = (
                    f" (HTTP {listing_failure_status_code})" if listing_failure_status_code is not None else ""
                )
                raise RuntimeError(f"Failed to fetch store listing page: {store_url}{status_suffix}")
            trace.log("inventory.listing_fetch.completed", fetched_url=fetched_listing.url, store_id=store_id)

            source_listing_url = fetched_listing.url
            listing_candidates = extract_listing_candidates(
                html=fetched_listing.text,
                page_url=fetched_listing.url,
                store_id=store_id,
                limit=limit,
                platform=platform,
                store_url=store_url,
            )
            trace.log(
                "inventory.listing_extract.completed",
                listing_count=len(listing_candidates),
                source_listing_url=source_listing_url,
                store_id=store_id,
            )
            if normalized_platform == "woocommerce" and not listing_candidates:
                raise RuntimeError(f"WooCommerce discovery returned no product candidates: {store_url}")
            if normalized_platform == "wix" and not listing_candidates:
                raise RuntimeError(f"Wix discovery returned no product candidates: {store_url}")
            if normalized_platform == "odoo" and not listing_candidates:
                raise RuntimeError(f"Odoo discovery returned no product candidates: {store_url}")
            if normalized_platform == "prestashop" and not listing_candidates:
                raise RuntimeError(f"PrestaShop discovery returned no product candidates: {store_url}")
            if normalized_platform == "jumpseller" and not listing_candidates:
                raise RuntimeError(f"Jumpseller discovery returned no product candidates: {store_url}")

        records = crawl_listing_candidates(
            listing_candidates,
            repository,
            source_listing_url=source_listing_url,
            browser_fetcher=browser_fetcher if use_browser_fetch else None,
            item_classifier=item_classifier,
            item_processor=item_processor,
            request_headers_provider=request_headers_provider,
            platform=platform,
            trace_logger=trace,
            cancellation_token=cancellation_token,
            before_product_request=before_product_request,
            access_profile=access_profile,
        )
        trace.log("inventory.crawl.completed", record_count=len(records), store_id=store_id, store_url=store_url)
        return records
    finally:
        if browser_session is not None:
            browser_session.__exit__(None, None, None)


def crawl_listing_candidates(
    listing_candidates: list[DiscoveryItemCandidateRecord],
    repository: ItemCandidateRepository,
    *,
    source_listing_url: str,
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    item_classifier: ItemClassifier = apply_item_classification,
    item_processor: ItemCandidateProcessor | None = None,
    item_candidate_enricher: ItemCandidateEnricher | None = None,
    item_detail_extractor: ItemDetailExtractor | None = None,
    request_headers_provider: RequestHeadersProvider | None = None,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
    before_product_request: BeforeProductRequest | None = None,
    platform: str = "",
    access_profile: MoonlightDiscoveryProfile | None = None,
) -> list[DiscoveryItemCandidateRecord]:
    trace = trace_logger or NullTraceLogger()
    records: list[DiscoveryItemCandidateRecord] = []
    sku_urls: dict[int, dict[str, bool]] = {}
    visited: set[tuple[int | None, str]] = set()
    is_affiliate_list = platform.strip().casefold() == ml_affiliate.PLATFORM
    for listing_candidate in listing_candidates:
        raise_if_cancelled(cancellation_token)
        store_id = listing_candidate.store_id
        source_url = urldefrag(listing_candidate.source_url).url
        check_skus = is_el_duende_url(source_url)
        if check_skus:
            if (store_id, source_url) in visited:
                continue
            visited.add((store_id, source_url))
            if store_id is not None and store_id not in sku_urls:
                discovered_urls = {urldefrag(row.source_url).url for row in listing_candidates
                                   if row.store_id == store_id}
                sku_urls[store_id] = repository.sku_discovery_urls(store_id, discovered_urls)
        known_skus = sku_urls.get(store_id, {}) if check_skus else {}
        exists = (
            repository.discovery_url_exists(store_id, listing_candidate.source_url_origin, completed_only=True)
            if is_affiliate_list else repository.discovery_url_exists(store_id, listing_candidate.source_url)
        )
        if exists and source_url not in known_skus:
            trace.log(
                "inventory.candidate.skipped_existing",
                source_url=listing_candidate.source_url,
                store_id=listing_candidate.store_id,
                title=listing_candidate.title,
                stage="before_fetch",
            )
            continue
        trace.log(
            "inventory.candidate.list_card.start" if is_affiliate_list else "inventory.candidate.detail_fetch.start",
            source_url=listing_candidate.source_url,
            store_id=listing_candidate.store_id,
            title=listing_candidate.title,
        )
        try:
            if is_affiliate_list:
                detail_candidate = listing_candidate
            elif platform.strip().casefold() == "shopify":
                detail_candidate = _fetch_shopify_discovery_candidate(
                    listing_candidate,
                    source_listing_url=listing_candidate.source_listing_url or source_listing_url,
                    cancellation_token=cancellation_token,
                    trace_logger=trace,
                    before_product_request=before_product_request,
                    request_headers_provider=request_headers_provider,
                )
                if detail_candidate is None:
                    continue
                _observe_resolved_discovery_pair(repository, listing_candidate, detail_candidate.source_url, trace)
            else:
                detail_candidate = _fetch_detail_candidate(
                    listing_candidate=listing_candidate,
                    source_listing_url=listing_candidate.source_listing_url or source_listing_url,
                    platform=platform,
                    browser_fetcher=browser_fetcher,
                    item_detail_extractor=item_detail_extractor,
                    request_headers_provider=request_headers_provider,
                    trace_logger=trace,
                    cancellation_token=cancellation_token,
                    before_request=before_product_request,
                    on_resolved_discovery_response=lambda fetched: _observe_resolved_discovery_pair(
                        repository, listing_candidate, fetched.url, trace),
                    access_profile=access_profile,
                    known_sku_urls=known_skus,
                )
                if isinstance(detail_candidate, SkuPage):
                    raise_if_cancelled(cancellation_token)
                    variants = detail_candidate.variants
                    visited.add((store_id, variants[0].source_url))
                    pending, _ = repository.reconcile_url_skus(variants)
                    completed = {
                        row.store_sku for row in variants
                        if repository.observe_discovery_pair(store_id, source_url, row.source_url, row.identity_sku)
                    }
                    processed, _ = _process_sku_candidates(
                        [row for row in pending if row.store_sku not in completed], repository,
                        item_classifier=item_classifier, item_processor=item_processor, trace=trace,
                        cancellation_token=cancellation_token)
                    records.extend(processed)
                    continue
        except VariantReconciliationDeferred as exc:
            trace.log("inventory.candidate.sku_deferred", source_url=source_url, store_id=store_id, error=str(exc))
            continue
        except ExistingDiscoveryPair:
            continue
        except TransientProductFetchError as exc:
            fields: dict[str, object] = {
                "error": str(exc),
                "error_type": exc.error_type,
                "source_url": listing_candidate.source_url,
                "store_id": listing_candidate.store_id,
            }
            if exc.retry_after_seconds is not None:
                fields["retry_after_seconds"] = exc.retry_after_seconds
            if exc.status_code is not None:
                fields["status_code"] = exc.status_code
            trace.log("inventory.candidate.detail_fetch.skipped_transient", **fields)
            continue
        except BrowserFetchFailed as exc:
            trace.log(
                "inventory.candidate.detail_fetch.skipped_transient",
                error=str(exc),
                error_type=type(exc).__name__,
                source_url=listing_candidate.source_url,
                store_id=listing_candidate.store_id,
            )
            continue
        except ProductDetailRejectedError:
            continue
        if item_candidate_enricher is not None:
            detail_candidate = item_candidate_enricher(detail_candidate, listing_candidate)
        trace.log(
            "inventory.candidate.list_card.completed" if is_affiliate_list else "inventory.candidate.detail_fetch.completed",
            source_url=detail_candidate.source_url,
            store_id=detail_candidate.store_id,
            title=detail_candidate.title,
        )
        raise_if_cancelled(cancellation_token)
        try:
            upsert_result = prepare_discovery_candidate(
                detail_candidate, repository, item_classifier=item_classifier,
                item_processor=item_processor, trace_logger=trace, cancellation_token=cancellation_token)
        except VariantReconciliationDeferred as exc:
            if not is_affiliate_list:
                raise
            trace.log("inventory.candidate.listing_deferred", source_url=source_url, store_id=store_id, error=str(exc))
            continue
        candidate_id = getattr(upsert_result, "candidate_id", None)
        if candidate_id is not None:
            repository.complete_discovery_pair(
                int(candidate_id),
                activate_if_ready=bool(getattr(upsert_result, "activate_if_ready", False)),
                non_boardgame_success=not detail_candidate.is_boardgame,
            )
        records.append(detail_candidate)
    return records


def _is_sku_processing_error(exc: Exception) -> bool:
    return isinstance(exc, (ValueError, RuntimeError, OSError)) and not isinstance(
        exc, (OperationCancelled, SiteProtectionBlocked, StoreDiscoveryAccessStopped, VariantReconciliationDeferred))


def prepare_discovery_candidate(
    detail_candidate: DiscoveryItemCandidateRecord,
    repository: ItemCandidateRepository,
    *,
    item_classifier: ItemClassifier,
    item_processor: ItemCandidateProcessor | None,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
    isolate_sku_errors: bool = False,
) -> object | None:
    """Classify, persist a hidden discovery pair, and independently match it."""
    trace = trace_logger or NullTraceLogger()
    raise_if_cancelled(cancellation_token)
    try:
        item_classifier(detail_candidate)
    except Exception as exc:
        if not isolate_sku_errors or not _is_sku_processing_error(exc):
            raise
        trace.log("inventory.candidate.classification.failed", source_url=detail_candidate.source_url,
                  identity_sku=detail_candidate.identity_sku, candidate_id=detail_candidate.store_item_id,
                  error=str(exc))
        return None
    raise_if_cancelled(cancellation_token)
    trace.log(
        "inventory.candidate.classified",
        identity_sku=detail_candidate.identity_sku,
        category_confidence=detail_candidate.category_confidence,
        is_boardgame=detail_candidate.is_boardgame,
        source_url=detail_candidate.source_url,
        store_id=detail_candidate.store_id,
        title=detail_candidate.title,
    )
    upsert_result = repository.prepare_discovery_pair(detail_candidate)
    candidate_id = getattr(upsert_result, "candidate_id", None)
    trace.log(
        "inventory.candidate.upsert.completed",
        identity_sku=detail_candidate.identity_sku,
        candidate_id=candidate_id,
        created=getattr(upsert_result, "created", None),
        should_process=getattr(upsert_result, "should_process", None),
        source_url=detail_candidate.source_url,
        store_id=detail_candidate.store_id,
        title=detail_candidate.title,
    )
    if item_processor is not None and getattr(upsert_result, "should_process", False):
        trace.log(
            "inventory.candidate.process.start",
            identity_sku=detail_candidate.identity_sku,
            candidate_id=candidate_id,
            source_url=detail_candidate.source_url,
            store_id=detail_candidate.store_id,
            title=detail_candidate.title,
        )
        try:
            item_processor.process_candidate(int(getattr(upsert_result, "candidate_id")), detail_candidate)
        except Exception as exc:
            trace.log(
                "inventory.candidate.process.failed",
                identity_sku=detail_candidate.identity_sku,
                candidate_id=candidate_id,
                error=str(exc),
                source_url=detail_candidate.source_url,
                store_id=detail_candidate.store_id,
                title=detail_candidate.title,
            )
            if isolate_sku_errors and _is_sku_processing_error(exc):
                return None
            raise
        trace.log(
            "inventory.candidate.process.completed",
            identity_sku=detail_candidate.identity_sku,
            candidate_id=candidate_id,
            source_url=detail_candidate.source_url,
            store_id=detail_candidate.store_id,
            title=detail_candidate.title,
        )
    return upsert_result


def _process_sku_candidates(
    pending: list[DiscoveryItemCandidateRecord], repository: ItemCandidateRepository, *,
    item_classifier: ItemClassifier, item_processor: ItemCandidateProcessor | None,
    trace: TraceLogger, cancellation_token: CancellationToken | None,
    redirect_sku: str | None = None,
) -> tuple[list[DiscoveryItemCandidateRecord], PreparedItemUpdateRedirect | None]:
    """Run normal discovery per ID. Only the claimed redirect waits for finalization."""
    processed = []
    redirect = None
    if redirect_sku is not None:
        # Keep the interval between preparing the claimed pair and finalizing
        # its lease short, even if another edition takes a long time to match.
        pending = sorted(pending, key=lambda row: row.store_sku == redirect_sku)
    for row in pending:
        try:
            result = prepare_discovery_candidate(
                row, repository, item_classifier=item_classifier, item_processor=item_processor, trace_logger=trace,
                cancellation_token=cancellation_token, isolate_sku_errors=True)
        except VariantReconciliationDeferred as exc:
            trace.log("inventory.candidate.sku_deferred", source_url=row.source_url, store_id=row.store_id,
                      identity_sku=row.identity_sku, candidate_id=row.store_item_id, error=str(exc))
            continue
        if result is None:
            continue
        raise_if_cancelled(cancellation_token)
        candidate_id = int(getattr(result, "candidate_id"))
        activate = bool(getattr(result, "activate_if_ready", False))
        if redirect_sku is not None and row.store_sku == redirect_sku:
            redirect = PreparedItemUpdateRedirect(candidate_id, row.source_url, activate, not row.is_boardgame)
        else:
            repository.complete_discovery_pair(candidate_id, activate_if_ready=activate,
                                               non_boardgame_success=not row.is_boardgame)
        processed.append(row)
    return processed, redirect


def _crawl_mesa_errante_inventory(
    store_id: int | None,
    repository: ItemCandidateRepository,
    *,
    limit: int | None,
    item_classifier: ItemClassifier,
    item_processor: ItemCandidateProcessor | None,
    trace: TraceLogger,
    cancellation_token: CancellationToken | None,
    before_request: BeforeProductRequest | None,
) -> list[DiscoveryItemCandidateRecord]:
    if limit is not None and limit < 1:
        return []
    catalog = mesa_errante.load_catalog(store_id, trace_logger=trace, before_request=before_request,
                                       cancellation_token=cancellation_token)
    records: list[DiscoveryItemCandidateRecord] = []
    for offers in catalog.values():
        raise_if_cancelled(cancellation_token)
        if not offers[0].store_active:
            continue
        try:
            pending, _ = repository.reconcile_url_skus(offers, complete_snapshot=False)
        except VariantReconciliationDeferred as exc:
            trace.log("inventory.candidate.sku_deferred", store_id=store_id,
                      source_url=offers[0].source_url, error=str(exc))
            continue
        if limit is not None:
            # Reconcile the full page and cap only the offers entering matching.
            pending = pending[:limit - len(records)]
        processed, _ = _process_sku_candidates(
            pending, repository, item_classifier=item_classifier, item_processor=item_processor,
            trace=trace, cancellation_token=cancellation_token,
        )
        records.extend(processed)
        if limit is not None and len(records) >= limit:
            break
    return records


def prepare_sku_update(
    existing_record: DiscoveryItemCandidateRecord, page: SkuPage, repository: ItemCandidateRepository, *,
    item_classifier: ItemClassifier, item_processor: ItemCandidateProcessor,
    trace_logger: TraceLogger | None = None, cancellation_token: CancellationToken | None = None,
    lease_token: str | None = None, job_id: int | None = None, run_id: str = "",
) -> DiscoveryItemCandidateRecord | PreparedItemUpdateRedirect:
    trace = trace_logger or NullTraceLogger()
    raise_if_cancelled(cancellation_token)
    pending, refreshed = repository.reconcile_url_skus(
        page.variants, existing_record=existing_record, lease_token=lease_token, job_id=job_id, run_id=run_id,
        complete_snapshot=page.complete_snapshot,
    )
    target = page.variants[0].source_url
    redirected = _is_redirected_product_url(existing_record.source_url, target)
    redirect_sku = None
    if redirected and refreshed is None:
        # The destination can retain URL-only identity for a single proven
        # offer. Defer that exact offer until the original lease is finalized.
        redirect_sku = existing_record.identity_sku
        if redirect_sku is None and len(page.variants) == 1:
            redirect_sku = page.variants[0].store_sku
    processed, pair = _process_sku_candidates(
        pending, repository, item_classifier=item_classifier, item_processor=item_processor,
        trace=trace, cancellation_token=cancellation_token, redirect_sku=redirect_sku)
    trace.log("item_update.sku_page", source_url=target, store_item_id=existing_record.store_item_id,
              identity_sku=existing_record.identity_sku, offers=len(page.variants), processed=len(processed))
    if refreshed is not None:
        # Reconciliation has re-read and preserved the current review state
        # and may have explicitly hidden an unidentifiable legacy record.
        return refreshed
    if not page.complete_snapshot:
        raise MissingSnapshotOffer(f"Catalog did not contain variant {existing_record.identity_sku or existing_record.store_sku!r}")
    if pair is not None:
        return pair
    if redirected:
        completed = repository.get_completed_discovery_pair_id(
            existing_record.store_id, existing_record.source_url, target, existing_record.identity_sku)
        if completed is not None:
            return PreparedItemUpdateRedirect(completed, target)
    raise VariantReconciliationDeferred(f"Could not complete SKU refresh for {existing_record.store_item_id}")


def update_confirmed_store_item_details(
    repository: ItemCandidateRepository,
    limit: int | None = None,
    browser_fetch_enabled: bool = False,
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    cancellation_token: CancellationToken | None = None,
    job_id: int | None = None,
    run_id: str | None = None,
    store_ids: list[int] | None = None,
    item_title_extractor: ItemTitleExtractor | None = None,
    trace_logger: TraceLogger | None = None,
    request_throttle: PerHostRequestThrottle | None = None,
    request_headers_provider: RequestHeadersProvider | None = None,
    redirect_handler: Callable[..., PreparedItemUpdateRedirect | DiscoveryItemCandidateRecord] | None = None,
    sitemap_checker: UpdateSitemapChecker | None = None,
) -> StoreItemUpdateRecords:
    raise_if_cancelled(cancellation_token)
    trace = trace_logger or NullTraceLogger()
    verified_store_ids = sitemap_checker.verified_store_ids if sitemap_checker is not None else ()
    store_sources = repository.list_store_item_discovery_sources(store_ids=store_ids)
    recovery_options = {"verified_sitemap_store_ids": verified_store_ids} if verified_store_ids else {}
    update_candidates = list(repository.list_confirmed_boardgame_item_candidates(
        limit=limit, store_ids=store_ids, **recovery_options,
    ))
    # An update-enabled store can be excluded from the default discovery query.
    if not store_ids:
        loaded_store_ids = {source.store_id for source in store_sources}
        target_store_ids = {row.store_id for row in update_candidates if row.store_id is not None}
        missing_store_ids = sorted(target_store_ids - loaded_store_ids)
        if missing_store_ids:
            store_sources = [*store_sources, *repository.list_store_item_discovery_sources(store_ids=missing_store_ids)]
    store_platforms = {
        source.store_id: source.platform.strip().casefold()
        for source in store_sources
    }
    store_names = {
        source.store_id: str(getattr(source, "store_name", "")).strip() or f"Store {source.store_id}"
        for source in store_sources
    }
    store_urls = {
        source.store_id: getattr(source, "website_url", "")
        for source in store_sources
    }
    affiliate_lists = ml_affiliate.AffiliateListRefresher()
    mesa_catalog = mesa_errante.CatalogRefresher()
    resolved_request_throttle = request_throttle or PerHostRequestThrottle(
        minimum_interval_seconds=STORE_UPDATE_MIN_INTERVAL_SECONDS,
        jitter_seconds=STORE_UPDATE_JITTER_SECONDS,
        fallback_cooldown_seconds=STORE_UPDATE_FALLBACK_COOLDOWN_SECONDS,
    )
    browser_session = None
    if browser_fetch_enabled and browser_fetcher is None and any(
        store_platforms.get(row.store_id) != ml_affiliate.PLATFORM and not mesa_errante.is_store_url(row.source_url)
        for row in update_candidates
    ):
        from ludora.browser_fetch import BrowserTextFetcher

        browser_session = BrowserTextFetcher(trace_logger=trace)
        browser_fetcher = browser_session.__enter__().fetch

    try:
        records = StoreItemUpdateRecords()
        # Continuous claims are URL-scoped by the repository. Manual jobs may
        # receive all siblings, including an unavailable one before a live one.
        by_url: dict[tuple[int | None, str], DiscoveryItemCandidateRecord] = {}
        for row in update_candidates:
            if row.identity_sku:
                key = (row.store_id, row.source_url)
                previous = by_url.get(key)
                if previous is None or (previous.availability == "unavailable" and row.availability != "unavailable"):
                    by_url[key] = row
        if by_url:
            update_candidates = [row for row in update_candidates if not row.identity_sku
                                 or by_url[(row.store_id, row.source_url)] is row]
        trace.log(
            "item_update.candidates.loaded",
            browser_fetch_enabled=browser_fetch_enabled,
            candidate_count=len(update_candidates),
            message=f"Loaded {len(update_candidates)} store items to update",
            selected_store_ids=store_ids or [],
        )
        # The repository returns candidates oldest-first by refreshed_date. Keep
        # the older half ahead of the newer half while varying order within each.
        older_pool_size = (len(update_candidates) + 1) // 2
        older_candidates = update_candidates[:older_pool_size]
        newer_candidates = update_candidates[older_pool_size:]
        random.shuffle(older_candidates)
        random.shuffle(newer_candidates)
        update_candidates = [*older_candidates, *newer_candidates]
        trace.log(
            "item_update.pools.prepared",
            message=(
                f"Prepared normal update pool with {len(older_candidates)} older and "
                f"{len(newer_candidates)} newer items"
            ),
            newer_items=len(newer_candidates),
            older_items=len(older_candidates),
            total_items=len(update_candidates),
        )

        cooldown_candidates: list[DiscoveryItemCandidateRecord] = []
        retry_candidates: list[DiscoveryItemCandidateRecord] = []
        failed_catalog_stores: set[int | None] = set()
        update_store_ids = {row.store_id for row in update_candidates}
        reconciled_targets: set[tuple[int | None, str]] = set()
        # Later pool entries reference lists populated during the earlier passes.
        candidate_pools = (
            ("normal", update_candidates, True),
            ("cooldown", cooldown_candidates, True),
            ("retry", retry_candidates, False),
        )
        for pool_name, candidate_pool, defer_transient_failures in candidate_pools:
            trace.log(
                "item_update.pool.started",
                item_count=len(candidate_pool),
                message=f"Starting {pool_name} pool with {len(candidate_pool)} items",
                pool=pool_name,
            )
            for item_index, existing_record in enumerate(candidate_pool, start=1):
                raise_if_cancelled(cancellation_token)
                if existing_record.store_id in failed_catalog_stores:
                    continue
                if (existing_record.store_id, urldefrag(existing_record.source_url).url) in reconciled_targets:
                    continue
                platform = store_platforms.get(existing_record.store_id, "").strip().casefold()
                is_affiliate_list = platform == ml_affiliate.PLATFORM
                uses_mesa_catalog = mesa_errante.is_store_url(existing_record.source_url)
                uses_catalog = is_affiliate_list or uses_mesa_catalog
                item_trace_fields = _store_item_trace_fields(
                    existing_record,
                    platform=platform,
                    store_name=store_names.get(existing_record.store_id, f"Store {existing_record.store_id}"),
                    pool=pool_name,
                    pool_item_count=len(candidate_pool),
                    pool_item_index=item_index,
                )
                if pool_name == "normal":
                    cooldown_remaining = resolved_request_throttle.cooldown_remaining(existing_record.source_url)
                    if cooldown_remaining > 0.0:
                        cooldown_candidates.append(existing_record)
                        trace.log(
                            "item_update.item.cooldown.deferred",
                            **item_trace_fields,
                            cooldown_remaining_seconds=cooldown_remaining,
                            cooldown_pool_size=len(cooldown_candidates),
                            message=(
                                f"Store host is cooling down for {cooldown_remaining:g} more seconds; "
                                "processing other stores first"
                            ),
                        )
                        continue
                sitemap_membership = sitemap_checker.contains(
                    existing_record.store_id,
                    existing_record.source_url,
                    store_url=store_urls.get(existing_record.store_id, ""),
                    platform=platform,
                    cancellation_token=cancellation_token,
                ) if sitemap_checker is not None and not uses_catalog else None
                if sitemap_membership is False:
                    raise_if_cancelled(cancellation_token)
                    try:
                        changed = repository.mark_item_candidate_sitemap_missing(
                            existing_record, job_id=job_id, run_id=run_id,
                        )
                    except VariantReconciliationDeferred as exc:
                        trace.log("item_update.item.sku_deferred", **item_trace_fields, error=str(exc))
                        changed = None
                    records.updated_items += int(bool(changed))
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    trace.log(
                        "item_update.item.sitemap_missing", **item_trace_fields,
                        reason=SITEMAP_MISSING, applied=changed is not None, changed=bool(changed),
                        scanned_items=len(records), updated_items=records.updated_items,
                    )
                    continue
                if existing_record.availability == "unavailable" and sitemap_membership is None and not uses_catalog:
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    trace.log(
                        "item_update.item.skipped", **item_trace_fields,
                        reason="sitemap_unverified",
                        message="Skipped product request while verified sitemap membership is unavailable",
                        scanned_items=len(records), updated_items=records.updated_items,
                    )
                    continue
                request_waiter = lambda url: _wait_for_store_update_request(
                    resolved_request_throttle,
                    url,
                    trace=trace,
                    trace_fields=item_trace_fields,
                    cancellation_token=cancellation_token,
                )
                trace.log(
                    "item_update.item.fetch.started",
                    **item_trace_fields,
                    message=(
                        f"Checking affiliate list for {existing_record.store_sku}" if is_affiliate_list
                        else f"Fetching product {existing_record.title or existing_record.source_url} "
                             f"from {item_trace_fields['store_name']}"
                    ),
                )
                try:
                    item_request_headers_provider = (
                        request_headers_provider if platform == "shopify" else None
                    )
                    try:
                        if is_affiliate_list:
                            refreshed_record = affiliate_lists.refresh(
                                existing_record, store_urls.get(existing_record.store_id) or existing_record.source_listing_url,
                                trace_logger=trace, before_request=request_waiter, cancellation_token=cancellation_token,
                            )
                        elif uses_mesa_catalog:
                            refreshed_record = refresh_confirmed_store_item_candidate(
                                existing_record, platform=platform, mesa_catalog=mesa_catalog,
                                trace_logger=trace, before_request=request_waiter, cancellation_token=cancellation_token,
                            )
                        else:
                            refreshed_record = _fetch_detail_candidate(
                                listing_candidate=existing_record,
                                source_listing_url=existing_record.source_listing_url or existing_record.source_url,
                                platform=platform,
                                browser_fetcher=browser_fetcher if browser_fetch_enabled else None,
                                detect_removed=True,
                                trace_logger=trace,
                                cancellation_token=cancellation_token,
                                before_request=request_waiter,
                                request_headers_provider=item_request_headers_provider,
                            )
                    except ProductDetailRedirect as redirect:
                        refreshed_record = redirect.fetched
                    reconciled = isinstance(refreshed_record, (FetchResult, SkuPage))
                    if reconciled:
                        if redirect_handler is None:
                            from ludora.operations import create_item_update_redirect_handler

                            redirect_handler = create_item_update_redirect_handler(repository)
                        refreshed_record = redirect_handler(
                            existing_record, refreshed_record, platform=platform,
                            browser_fetcher=browser_fetcher if browser_fetch_enabled else None,
                            before_request=request_waiter, trace_logger=trace,
                            item_title_extractor=item_title_extractor, cancellation_token=cancellation_token,
                            on_reconciled_target=lambda url: reconciled_targets.add((existing_record.store_id, url)),
                            job_id=job_id, run_id=run_id or "")
                    if isinstance(refreshed_record, PreparedItemUpdateRedirect):
                        update_result = finalize_item_update_redirect(
                            repository, existing_record, refreshed_record, job_id=job_id, run_id=run_id,
                            trace_logger=trace, cancellation_token=cancellation_token)
                        if getattr(update_result, "changed", False):
                            records.updated_items += 1
                        records.append(existing_record)
                        _persist_store_item_update_progress(repository, job_id, records)
                        continue
                except ml_affiliate.ListLoadError as exc:
                    failed_catalog_stores.add(existing_record.store_id)
                    trace.log("item_update.store.list_failed", **item_trace_fields, error=str(exc),
                              message="Cannot read affiliate list, skipping this store for this run")
                    if failed_catalog_stores == update_store_ids:
                        raise
                    continue
                except mesa_errante.CatalogError as exc:
                    failed_catalog_stores.add(existing_record.store_id)
                    trace.log("item_update.store.catalog_failed", **item_trace_fields, error=str(exc),
                              status_code=exc.status_code,
                              message="Cannot read La Mesa Errante catalog, skipping this store for this run")
                    if failed_catalog_stores == update_store_ids:
                        raise
                    continue
                except MissingSnapshotOffer as exc:
                    trace.log("item_update.item.failed", **item_trace_fields, reason="missing_snapshot_offer",
                              error=str(exc), error_type=type(exc).__name__)
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    continue
                except ml_affiliate.MissingListCard as exc:
                    trace.log("item_update.item.skipped", **item_trace_fields, reason="missing_list_card", error=str(exc))
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    continue
                except VariantReconciliationDeferred as exc:
                    trace.log("item_update.item.sku_deferred", **item_trace_fields, error=str(exc))
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    continue
                except TransientProductFetchError as exc:
                    if exc.status_code == 429:
                        cooldown_seconds = resolved_request_throttle.start_cooldown(
                            existing_record.source_url,
                            exc.retry_after_seconds,
                        )
                        trace.log(
                            "item_update.store.cooldown.started",
                            **item_trace_fields,
                            cooldown_seconds=cooldown_seconds,
                            message=(
                                f"Store returned HTTP 429; cooling down the host for "
                                f"{cooldown_seconds:g} seconds"
                            ),
                            retry_after_seconds=exc.retry_after_seconds,
                            status_code=exc.status_code,
                        )
                    if not defer_transient_failures:
                        trace.log(
                            "item_update.item.failed",
                            **item_trace_fields,
                            error=str(exc),
                            error_type=type(exc).__name__,
                            message=f"Product update failed in retry pool: {exc}",
                        )
                        raise
                    retry_candidates.append(existing_record)
                    trace.log(
                        "item_update.item.deferred",
                        **item_trace_fields,
                        error=str(exc),
                        error_type=type(exc).__name__,
                        message=(
                            "Store rate limited the product; it was moved to the retry pool "
                            "without blocking other stores"
                            if exc.status_code == 429
                            else "Product failed after fetch retries and was moved to the retry pool"
                        ),
                        retry_pool_size=len(retry_candidates),
                        status_code=exc.status_code,
                    )
                    continue
                except ProductPageRemovedError as exc:
                    if run_id and job_id is None:
                        raise ValueError("job id is required to log update changes")
                    trace.log(
                        "item_update.item.removed",
                        **item_trace_fields,
                        message=f"Product page was removed; marking the store item unavailable: {exc}",
                        reason=str(exc),
                    )
                    try:
                        update_result = repository.mark_item_candidate_inactive(
                            existing_record,
                            job_id=job_id,
                            run_id=run_id,
                        )
                    except VariantReconciliationDeferred as deferred:
                        trace.log("item_update.item.sku_deferred", **item_trace_fields, error=str(deferred))
                        records.append(existing_record)
                        _persist_store_item_update_progress(repository, job_id, records)
                        continue
                    if getattr(update_result, "changed", False):
                        records.updated_items += 1
                    existing_record.availability = "unavailable"
                    existing_record.availability_source = "product_page_unavailable"
                    records.append(existing_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                    trace.log(
                        "item_update.item.completed",
                        **item_trace_fields,
                        changed=bool(getattr(update_result, "changed", False)),
                        message="Store item marked unavailable",
                        scanned_items=len(records),
                        updated_items=records.updated_items,
                    )
                    continue
                except Exception as exc:
                    trace.log(
                        "item_update.item.failed",
                        **item_trace_fields,
                        error=str(exc),
                        error_type=type(exc).__name__,
                        message=f"Product update failed: {exc}",
                    )
                    raise
                raise_if_cancelled(cancellation_token)
                try:
                    if not reconciled and not is_affiliate_list:
                        _prepare_refreshed_titles(
                            existing_record,
                            refreshed_record,
                            platform=platform,
                            item_title_extractor=item_title_extractor,
                        )
                        _preserve_confirmed_item_state(refreshed_record, existing_record)
                    if run_id:
                        if job_id is None:
                            raise ValueError("job id is required to log update changes")
                        update_result = repository.update_item_candidate_with_change_log(
                            existing_record,
                            refreshed_record,
                            job_id=job_id,
                            run_id=run_id,
                        )
                        if getattr(update_result, "changed", False):
                            records.updated_items += 1
                    else:
                        update_result = repository.update_item_candidate_price_availability(
                            existing_record,
                            refreshed_record,
                        )
                        if getattr(update_result, "changed", False):
                            records.updated_items += 1
                    records.append(refreshed_record)
                    _persist_store_item_update_progress(repository, job_id, records)
                except Exception as exc:
                    trace.log(
                        "item_update.item.failed",
                        **item_trace_fields,
                        error=str(exc),
                        error_type=type(exc).__name__,
                        message=f"Product update failed while processing or persisting details: {exc}",
                    )
                    raise
                trace.log(
                    "item_update.item.completed",
                    **item_trace_fields,
                    changed=bool(getattr(update_result, "changed", False)),
                    message=(
                        "Store item updated"
                        if getattr(update_result, "changed", False)
                        else "Store item checked; no tracked values changed"
                    ),
                    original_title=refreshed_record.original_title,
                    resolved_title=refreshed_record.title,
                    scanned_items=len(records),
                    updated_items=records.updated_items,
                )
            trace.log(
                "item_update.pool.completed",
                item_count=len(candidate_pool),
                message=f"Completed {pool_name} pool",
                pool=pool_name,
                cooldown_pool_size=len(cooldown_candidates),
                retry_pool_size=len(retry_candidates),
                scanned_items=len(records),
                updated_items=records.updated_items,
            )
        return records
    finally:
        if browser_session is not None:
            browser_session.__exit__(None, None, None)


def _persist_store_item_update_progress(
    repository: ItemCandidateRepository,
    job_id: int | None,
    records: StoreItemUpdateRecords,
) -> None:
    if job_id is None:
        return
    repository.update_store_item_update_progress(
        job_id=job_id,
        scanned_items=len(records),
        updated_items=records.updated_items,
    )


def refresh_confirmed_store_item_candidate(
    existing_record: DiscoveryItemCandidateRecord,
    *,
    platform: str,
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    cancellation_token: CancellationToken | None = None,
    item_title_extractor: ItemTitleExtractor | None = None,
    trace_logger: TraceLogger | None = None,
    before_request: Callable[[str], None] | None = None,
    request_headers_provider: RequestHeadersProvider | None = None,
    on_successful_page_fetch: Callable[[str], None] | None = None,
    mesa_catalog: mesa_errante.CatalogRefresher | None = None,
) -> DiscoveryItemCandidateRecord | SkuPage:
    """Fetch one product URL without persisting it. Verified shared pages stay grouped.

    ``on_successful_page_fetch`` observes redirect-resolved HTML page fetches only.
    Shopify Storefront GraphQL refreshes do not invoke it.
    """

    normalized_platform = platform.strip().casefold()
    if normalized_platform == ml_affiliate.PLATFORM:
        return ml_affiliate.AffiliateListRefresher().refresh(
            existing_record, existing_record.source_listing_url, trace_logger=trace_logger,
            before_request=before_request, cancellation_token=cancellation_token,
        )
    if mesa_errante.is_store_url(existing_record.source_url):
        offers = (mesa_catalog or mesa_errante.CatalogRefresher()).refresh(
            existing_record, trace_logger=trace_logger, before_request=before_request,
            cancellation_token=cancellation_token,
        )
        return SkuPage(offers, complete_snapshot=False)
    if normalized_platform == "shopify":
        refreshed_record = _fetch_confirmed_shopify_storefront_candidate(
            existing_record,
            source_listing_url=existing_record.source_listing_url or existing_record.source_url,
            cancellation_token=cancellation_token,
            trace_logger=trace_logger,
            before_request=before_request,
            request_headers_provider=request_headers_provider,
        )
    else:
        refreshed_record = _fetch_detail_candidate(
            listing_candidate=existing_record,
            source_listing_url=existing_record.source_listing_url or existing_record.source_url,
            platform=platform,
            browser_fetcher=browser_fetcher,
            detect_removed=True,
            trace_logger=trace_logger,
            cancellation_token=cancellation_token,
            before_request=before_request,
            request_headers_provider=request_headers_provider,
            on_successful_page_fetch=on_successful_page_fetch,
            static_fetch_max_attempts=(
                AMAZON_UPDATE_STATIC_FETCH_ATTEMPTS
                if normalized_platform in AMAZON_STORE_PLATFORMS
                else DEFAULT_FETCH_MAX_ATTEMPTS
            ),
            amazon_browser_fetch_max_attempts=AMAZON_UPDATE_BROWSER_FETCH_ATTEMPTS,
        )
    raise_if_cancelled(cancellation_token)
    if isinstance(refreshed_record, SkuPage):
        return refreshed_record
    _prepare_refreshed_titles(
        existing_record,
        refreshed_record,
        platform=platform,
        item_title_extractor=item_title_extractor,
    )
    _preserve_confirmed_item_state(refreshed_record, existing_record)
    return refreshed_record


def _fetch_shopify_discovery_candidate(
    listing_candidate: DiscoveryItemCandidateRecord,
    *,
    source_listing_url: str,
    cancellation_token: CancellationToken | None,
    trace_logger: TraceLogger | None,
    before_product_request: BeforeProductRequest | None,
    request_headers_provider: RequestHeadersProvider | None,
) -> DiscoveryItemCandidateRecord | None:
    trace = trace_logger or NullTraceLogger()
    diagnostic_source_url = _bounded_shopify_diagnostic(
        listing_candidate.source_url,
        SHOPIFY_DISCOVERY_SOURCE_URL_MAX_LENGTH,
    )
    try:
        endpoint = shopify_storefront_endpoint(listing_candidate.source_url)
        handle = shopify_product_handle(listing_candidate.source_url)
    except ValueError as exc:
        raise RuntimeError(
            f"Invalid Shopify product URL {diagnostic_source_url}: {exc}"
        ) from exc

    trace_fields: dict[str, object] = {
        "fetch_method": "shopify_storefront_graphql",
        "graphql_endpoint": endpoint,
        "product_handle": _bounded_shopify_diagnostic(
            handle,
            SHOPIFY_DISCOVERY_HANDLE_MAX_LENGTH,
        ),
        "store_id": listing_candidate.store_id,
    }
    trace.log(
        "item_discovery.candidate.shopify_graphql.started",
        **trace_fields,
        message="Fetching Shopify discovery candidate through Storefront GraphQL",
        source_url=diagnostic_source_url,
    )

    last_fetch: FetchResult | None = None

    def fetch_product(_: str) -> FetchResult:
        nonlocal last_fetch
        last_fetch = _bounded_shopify_fetch_result(
            fetch_shopify_storefront_product(
                listing_candidate.source_url,
                request_headers_provider=request_headers_provider,
                before_request=(
                    (lambda: before_product_request(listing_candidate.source_url))
                    if before_product_request is not None
                    else None
                ),
            )
        )
        return last_fetch

    for attempt in range(1, SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS + 1):
        fetched = fetch_with_transient_retries(
            endpoint,
            fetch_product,
            trace_event="item_discovery.candidate.shopify_graphql.http_error",
            trace_logger=trace,
            trace_fields=trace_fields,
            cancellation_token=cancellation_token,
            ambiguous_failure_attempts=DEFAULT_FETCH_MAX_ATTEMPTS,
            max_attempts=DEFAULT_FETCH_MAX_ATTEMPTS,
            trace_attempts=True,
            immediate_return_status_codes={429},
        )
        raise_if_cancelled(cancellation_token)

        if fetched is None:
            error = last_fetch.error if last_fetch is not None and last_fetch.error else "No response was returned"
            error_type = last_fetch.error_type if last_fetch is not None and last_fetch.error_type else "NoResponse"
            message = _bounded_shopify_diagnostic(
                "Shopify Storefront GraphQL request failed after "
                f"{DEFAULT_FETCH_MAX_ATTEMPTS} attempts for {diagnostic_source_url}: "
                f"{error_type}: {error}",
                SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
            )
            trace.log(
                "item_discovery.candidate.shopify_graphql.failed",
                **trace_fields,
                attempt=attempt,
                error=error,
                error_type=error_type,
                max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                message=message,
                source_url=diagnostic_source_url,
            )
            raise TransientProductFetchError(message) from None

        response_excerpt = _shopify_response_excerpt(fetched.text)
        if fetched.status_code == 429:
            throttled = True
            message = _bounded_shopify_diagnostic(
                f"Shopify Storefront GraphQL returned HTTP 429 for {diagnostic_source_url}"
                f"; response: {response_excerpt}",
                SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
            )
            graphql_error_messages: list[str] = []
        elif fetched.status_code >= 400:
            message = _bounded_shopify_diagnostic(
                f"Shopify Storefront GraphQL returned HTTP {fetched.status_code} "
                f"for {diagnostic_source_url}; response: {response_excerpt}",
                SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
            )
            trace.log(
                "item_discovery.candidate.shopify_graphql.failed",
                **trace_fields,
                attempt=attempt,
                error=message,
                max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                message=message,
                response_excerpt=response_excerpt,
                source_url=diagnostic_source_url,
                status_code=fetched.status_code,
            )
            if fetched.status_code in TRANSIENT_FETCH_STATUS_CODES:
                raise TransientProductFetchError(
                    message,
                    retry_after_seconds=fetched.retry_after_seconds,
                    status_code=fetched.status_code,
                )
            raise RuntimeError(message)
        else:
            try:
                payload = parse_shopify_storefront_payload(fetched.text)
            except ValueError as exc:
                error = _bounded_shopify_diagnostic(
                    exc,
                    SHOPIFY_DISCOVERY_TRANSPORT_ERROR_MAX_LENGTH,
                )
                message = _bounded_shopify_diagnostic(
                    f"Invalid Shopify Storefront GraphQL response for {diagnostic_source_url}: {error}",
                    SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                )
                trace.log(
                    "item_discovery.candidate.shopify_graphql.failed",
                    **trace_fields,
                    attempt=attempt,
                    error=error,
                    error_type=type(exc).__name__,
                    max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                    message=message,
                    response_excerpt=response_excerpt,
                    source_url=diagnostic_source_url,
                    status_code=fetched.status_code,
                )
                raise RuntimeError(message) from exc

            graphql_errors = shopify_graphql_errors(payload)
            graphql_error_messages = shopify_graphql_error_messages(graphql_errors)
            throttled = shopify_graphql_is_throttled(graphql_errors)
            if graphql_errors and not throttled:
                error_summary = _bounded_shopify_diagnostic(
                    "; ".join(graphql_error_messages),
                    SHOPIFY_DISCOVERY_ERROR_SUMMARY_MAX_LENGTH,
                )
                message = _bounded_shopify_diagnostic(
                    f"Shopify Storefront GraphQL returned errors for {diagnostic_source_url}: "
                    f"{error_summary}",
                    SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                )
                trace.log(
                    "item_discovery.candidate.shopify_graphql.failed",
                    **trace_fields,
                    attempt=attempt,
                    error=error_summary,
                    error_count=len(graphql_errors),
                    error_type="GraphQLError",
                    graphql_errors=graphql_error_messages,
                    max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                    message=message,
                    response_excerpt=response_excerpt,
                    source_url=diagnostic_source_url,
                    status_code=fetched.status_code,
                    throttled=False,
                )
                raise RuntimeError(message)
            if throttled:
                error_summary = _bounded_shopify_diagnostic(
                    "; ".join(graphql_error_messages) or "Shopify Storefront GraphQL throttled",
                    SHOPIFY_DISCOVERY_ERROR_SUMMARY_MAX_LENGTH,
                )
                message = _bounded_shopify_diagnostic(
                    f"Shopify Storefront GraphQL returned throttling errors for "
                    f"{diagnostic_source_url}: {error_summary}",
                    SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                )
            else:
                try:
                    product = shopify_discovery_product_from_payload(payload)
                except ValueError as exc:
                    message = _bounded_shopify_diagnostic(
                        exc,
                        SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                    )
                    trace.log(
                        "item_discovery.candidate.shopify_graphql.failed",
                        **trace_fields,
                        attempt=attempt,
                        error=message,
                        error_type=type(exc).__name__,
                        max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                        message=message,
                        response_excerpt=response_excerpt,
                        source_url=diagnostic_source_url,
                        status_code=fetched.status_code,
                    )
                    raise RuntimeError(message) from exc
                if product is None:
                    message = _bounded_shopify_diagnostic(
                        "Shopify Storefront GraphQL did not return a published product for "
                        f"handle {trace_fields['product_handle']}: {diagnostic_source_url}",
                        SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                    )
                    trace.log(
                        "item_discovery.candidate.shopify_graphql.not_found",
                        **trace_fields,
                        attempt=attempt,
                        max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                        message=message,
                        source_url=diagnostic_source_url,
                        status_code=fetched.status_code,
                    )
                    return None
                try:
                    candidate = extract_shopify_storefront_candidate(
                        product,
                        product_url=listing_candidate.source_url,
                        source_listing_url=source_listing_url,
                        store_id=listing_candidate.store_id,
                    )
                except ValueError as exc:
                    error = _bounded_shopify_diagnostic(
                        exc,
                        SHOPIFY_DISCOVERY_TRANSPORT_ERROR_MAX_LENGTH,
                    )
                    message = _bounded_shopify_diagnostic(
                        "Failed to normalize Shopify Storefront GraphQL product "
                        f"{trace_fields['product_handle']}: {error}",
                        SHOPIFY_DISCOVERY_FAILURE_MESSAGE_MAX_LENGTH,
                    )
                    trace.log(
                        "item_discovery.candidate.shopify_graphql.failed",
                        **trace_fields,
                        attempt=attempt,
                        error=error,
                        error_type=type(exc).__name__,
                        max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                        message=message,
                        response_excerpt=response_excerpt,
                        source_url=diagnostic_source_url,
                        status_code=fetched.status_code,
                    )
                    raise RuntimeError(message) from exc
                trace.log(
                    "item_discovery.candidate.shopify_graphql.completed",
                    **trace_fields,
                    attempt=attempt,
                    availability=candidate.availability,
                    currency=candidate.currency,
                    final_url=fetched.url,
                    max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                    price=candidate.price,
                    product_gid=str(product.get("id") or ""),
                    source_url=diagnostic_source_url,
                    status_code=fetched.status_code,
                )
                return candidate

        if throttled:
            trace.log(
                "item_discovery.candidate.shopify_graphql.throttled",
                **trace_fields,
                attempt=attempt,
                graphql_errors=graphql_error_messages,
                max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                message=message,
                response_excerpt=response_excerpt,
                source_url=diagnostic_source_url,
                status_code=fetched.status_code,
            )
            if attempt >= SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS:
                raise TransientProductFetchError(
                    message,
                    retry_after_seconds=fetched.retry_after_seconds,
                    status_code=429,
                )
            retry_in_seconds = (
                fetched.retry_after_seconds
                if fetched.retry_after_seconds is not None
                else SHOPIFY_DISCOVERY_THROTTLE_BACKOFF_SECONDS[attempt - 1]
            )
            trace.log(
                "item_discovery.candidate.shopify_graphql.retry_scheduled",
                **trace_fields,
                attempt=attempt,
                graphql_errors=graphql_error_messages,
                max_attempts=SHOPIFY_DISCOVERY_MAX_THROTTLE_ATTEMPTS,
                retry_in_seconds=retry_in_seconds,
                response_excerpt=response_excerpt,
                source_url=diagnostic_source_url,
                status_code=fetched.status_code,
            )
            wait_for_discovery_delay(retry_in_seconds, cancellation_token)

    raise RuntimeError("Shopify Storefront GraphQL discovery retry loop ended unexpectedly")


def _fetch_confirmed_shopify_storefront_candidate(
    existing_record: DiscoveryItemCandidateRecord,
    *,
    source_listing_url: str,
    cancellation_token: CancellationToken | None,
    trace_logger: TraceLogger | None,
    before_request: Callable[[str], None] | None,
    request_headers_provider: RequestHeadersProvider | None,
) -> DiscoveryItemCandidateRecord:
    trace = trace_logger or NullTraceLogger()
    try:
        endpoint = shopify_storefront_endpoint(existing_record.source_url)
        handle = shopify_product_handle(existing_record.source_url)
    except ValueError as exc:
        raise RuntimeError(
            f"Invalid Shopify product URL {existing_record.source_url}: {exc}"
        ) from exc

    trace_fields: dict[str, object] = {
        "fetch_method": "shopify_storefront_graphql",
        "graphql_endpoint": endpoint,
        "product_handle": handle,
        "store_id": existing_record.store_id,
        "store_item_id": existing_record.store_item_id,
        "store_item_title": existing_record.title,
    }
    trace.log(
        "item_update.item.shopify_graphql.started",
        **trace_fields,
        message="Fetching confirmed Shopify product through Storefront GraphQL",
        source_url=existing_record.source_url,
    )

    last_fetch: FetchResult | None = None

    def fetch_product(_: str) -> FetchResult:
        nonlocal last_fetch
        if before_request is not None:
            before_request(endpoint)
        last_fetch = fetch_shopify_storefront_product(
            existing_record.source_url,
            request_headers_provider=request_headers_provider,
        )
        return last_fetch

    fetched = fetch_with_transient_retries(
        endpoint,
        fetch_product,
        trace_event="item_update.item.shopify_graphql.http_error",
        trace_logger=trace,
        trace_fields=trace_fields,
        cancellation_token=cancellation_token,
        ambiguous_failure_attempts=DEFAULT_FETCH_MAX_ATTEMPTS,
        max_attempts=DEFAULT_FETCH_MAX_ATTEMPTS,
        trace_attempts=True,
        immediate_return_status_codes={429},
    )
    raise_if_cancelled(cancellation_token)

    if fetched is None:
        error = last_fetch.error if last_fetch is not None and last_fetch.error else "No response was returned"
        error_type = (
            last_fetch.error_type
            if last_fetch is not None and last_fetch.error_type
            else "NoResponse"
        )
        message = (
            "Shopify Storefront GraphQL request failed after "
            f"{DEFAULT_FETCH_MAX_ATTEMPTS} attempts for {existing_record.source_url}: "
            f"{error_type}: {error}"
        )
        trace.log(
            "item_update.item.shopify_graphql.failed",
            **trace_fields,
            error=error,
            error_type=error_type,
            message=message,
            source_url=existing_record.source_url,
        )
        raise TransientProductFetchError(message)

    if fetched.status_code >= 400:
        response_excerpt = _shopify_response_excerpt(fetched.text)
        details = f"; response: {response_excerpt}" if response_excerpt else ""
        message = (
            f"Shopify Storefront GraphQL returned HTTP {fetched.status_code} "
            f"for {existing_record.source_url}{details}"
        )
        trace.log(
            "item_update.item.shopify_graphql.failed",
            **trace_fields,
            error=message,
            message=message,
            response_excerpt=response_excerpt,
            retry_after_seconds=fetched.retry_after_seconds,
            source_url=existing_record.source_url,
            status_code=fetched.status_code,
        )
        if fetched.status_code in TRANSIENT_FETCH_STATUS_CODES:
            raise TransientProductFetchError(
                message,
                retry_after_seconds=fetched.retry_after_seconds,
                status_code=fetched.status_code,
            )
        raise RuntimeError(message)

    try:
        payload = parse_shopify_storefront_payload(fetched.text)
    except ValueError as exc:
        message = f"Invalid Shopify Storefront GraphQL response for {existing_record.source_url}: {exc}"
        trace.log(
            "item_update.item.shopify_graphql.failed",
            **trace_fields,
            error=str(exc),
            error_type=type(exc).__name__,
            message=message,
            response_excerpt=_shopify_response_excerpt(fetched.text),
            source_url=existing_record.source_url,
            status_code=fetched.status_code,
        )
        raise TransientProductFetchError(message, status_code=fetched.status_code) from exc

    graphql_errors = shopify_graphql_errors(payload)
    if graphql_errors:
        error_messages = shopify_graphql_error_messages(graphql_errors)
        error_summary = "; ".join(error_messages)
        throttled = shopify_graphql_is_throttled(graphql_errors)
        message = (
            f"Shopify Storefront GraphQL returned errors for {existing_record.source_url}: "
            f"{error_summary}"
        )
        trace.log(
            "item_update.item.shopify_graphql.failed",
            **trace_fields,
            error=error_summary,
            error_count=len(graphql_errors),
            graphql_errors=error_messages,
            message=message,
            source_url=existing_record.source_url,
            status_code=fetched.status_code,
            throttled=throttled,
        )
        if throttled:
            raise TransientProductFetchError(message, status_code=429)
        raise RuntimeError(message)

    product = shopify_product_from_payload(payload)
    if product is None:
        message = (
            "Shopify Storefront GraphQL did not return a published product for "
            f"handle {handle}: {existing_record.source_url}"
        )
        trace.log(
            "item_update.item.shopify_graphql.not_found",
            **trace_fields,
            message=message,
            source_url=existing_record.source_url,
            status_code=fetched.status_code,
        )
        raise ProductPageRemovedError(message)

    try:
        refreshed_record = extract_shopify_storefront_candidate(
            product,
            product_url=existing_record.source_url,
            source_listing_url=source_listing_url,
            store_id=existing_record.store_id,
        )
    except ValueError as exc:
        message = f"Failed to normalize Shopify Storefront GraphQL product {handle}: {exc}"
        trace.log(
            "item_update.item.shopify_graphql.failed",
            **trace_fields,
            error=str(exc),
            error_type=type(exc).__name__,
            message=message,
            source_url=existing_record.source_url,
            status_code=fetched.status_code,
        )
        raise RuntimeError(message) from exc

    refreshed_record = _apply_listing_fallbacks(refreshed_record, existing_record)
    _preserve_shopify_unavailable_metadata(refreshed_record, existing_record)
    trace.log(
        "item_update.item.shopify_graphql.completed",
        **trace_fields,
        availability=refreshed_record.availability,
        currency=refreshed_record.currency,
        final_url=fetched.url,
        message="Confirmed Shopify product refreshed through Storefront GraphQL",
        price=refreshed_record.price,
        product_gid=str(product.get("id") or ""),
        source_url=existing_record.source_url,
        status_code=fetched.status_code,
    )
    return refreshed_record


def _shopify_response_excerpt(value: str, *, limit: int = 500) -> str:
    normalized = " ".join(value.split())
    return normalized if len(normalized) <= limit else f"{normalized[:limit]}..."


def _bounded_shopify_diagnostic(value: object, max_length: int) -> str:
    normalized = " ".join(str(value).split())
    if len(normalized) <= max_length:
        return normalized
    if max_length <= 3:
        return normalized[:max_length]
    return f"{normalized[:max_length - 3]}..."


def _bounded_shopify_fetch_result(fetched: FetchResult) -> FetchResult:
    return FetchResult(
        url=fetched.url,
        text=fetched.text,
        status_code=fetched.status_code,
        retry_after_seconds=fetched.retry_after_seconds,
        error=(
            _bounded_shopify_diagnostic(
                fetched.error,
                SHOPIFY_DISCOVERY_TRANSPORT_ERROR_MAX_LENGTH,
            )
            if fetched.error
            else fetched.error
        ),
        error_type=(
            _bounded_shopify_diagnostic(
                fetched.error_type,
                SHOPIFY_DISCOVERY_ERROR_TYPE_MAX_LENGTH,
            )
            if fetched.error_type
            else fetched.error_type
        ),
    )


def _preserve_shopify_unavailable_metadata(
    refreshed_record: DiscoveryItemCandidateRecord,
    existing_record: DiscoveryItemCandidateRecord,
) -> None:
    for field_name in (
        "publisher",
        "description",
        "language",
        "language_source",
        "language_evidence",
        "image_url",
        "store_sku",
    ):
        if not getattr(refreshed_record, field_name):
            setattr(refreshed_record, field_name, getattr(existing_record, field_name))

    if refreshed_record.item_type == "unknown":
        refreshed_record.item_type = existing_record.item_type
    for field_name in (
        "min_players",
        "max_players",
        "min_minutes",
        "max_minutes",
        "min_age",
    ):
        if getattr(refreshed_record, field_name) is None:
            setattr(refreshed_record, field_name, getattr(existing_record, field_name))

    refreshed_record.raw_payload = {
        **existing_record.raw_payload,
        **refreshed_record.raw_payload,
    }


def _wait_for_store_update_request(
    throttle: PerHostRequestThrottle,
    source_url: str,
    *,
    trace: TraceLogger,
    trace_fields: Mapping[str, object],
    cancellation_token: CancellationToken | None,
) -> None:
    def log_wait(wait: HostThrottleWait) -> None:
        wait_label = "rate-limit cooldown" if wait.reason == "cooldown" else "request pacing"
        trace.log(
            "item_update.store.throttle.wait",
            **dict(trace_fields),
            host=wait.host,
            message=f"Waiting {wait.delay_seconds:g} seconds for store {wait_label}",
            reason=wait.reason,
            wait_seconds=wait.delay_seconds,
        )

    throttle.wait_before_request(
        source_url,
        cancellation_token,
        on_wait=log_wait,
    )


def _fetch_detail_candidate(
    listing_candidate: DiscoveryItemCandidateRecord,
    source_listing_url: str,
    platform: str = "",
    browser_fetcher: Callable[[str], FetchResult | None] | None = None,
    item_detail_extractor: ItemDetailExtractor | None = None,
    detect_removed: bool = False,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
    before_request: Callable[[str], None] | None = None,
    request_headers_provider: RequestHeadersProvider | None = None,
    on_successful_page_fetch: Callable[[str], None] | None = None,
    static_fetch_max_attempts: int = DEFAULT_FETCH_MAX_ATTEMPTS,
    amazon_browser_fetch_max_attempts: int = 1,
    on_resolved_discovery_response: Callable[[FetchResult], None] | None = None,
    initial_fetch: FetchResult | None = None,
    access_profile: MoonlightDiscoveryProfile | None = None,
    known_sku_urls: Mapping[str, bool] | None = None,
    require_skus: bool = False,
) -> DiscoveryItemCandidateRecord | SkuPage:
    trace = trace_logger or NullTraceLogger()
    amazon_detail_request = platform.strip().casefold() in AMAZON_STORE_PLATFORMS
    store_item_update_request = detect_removed
    odoo_update = store_item_update_request and platform.strip().casefold() == "odoo"
    amazon_detail_validation_failed = False
    amazon_browser_failure: dict[str, object] | None = None
    browser_failure: dict[str, object] | None = None
    fetched_detail = initial_fetch if initial_fetch is not None else _fetch_static_product_detail(
        listing_candidate.source_url,
        detect_removed=detect_removed,
        trace_logger=trace,
        trace_fields=(
            {
                "platform": platform,
                "store_id": listing_candidate.store_id,
                "store_item_id": listing_candidate.store_item_id,
                "store_item_title": listing_candidate.title,
            }
            if detect_removed
            else None
        ),
        cancellation_token=cancellation_token,
        before_request=before_request,
        immediate_return_status_codes={429} if store_item_update_request else (),
        request_headers_provider=request_headers_provider,
        max_attempts=static_fetch_max_attempts,
        access_profile=access_profile,
    )
    static_connection_refused = access_profile is not None and access_profile.last_fetch_refused
    _handle_removed_product_detail(
        fetched_detail, listing_candidate, detect_removed=detect_removed, trace=trace,
    )
    if detect_removed and fetched_detail is not None and fetched_detail.status_code < 400:
        _check_item_update_redirect(listing_candidate, fetched_detail, platform)
    if (
        fetched_detail is not None
        and fetched_detail.status_code < 400
        and on_successful_page_fetch is not None
    ):
        on_successful_page_fetch(fetched_detail.url)
    last_failure_status_code = (
        fetched_detail.status_code if fetched_detail is not None and fetched_detail.status_code >= 400 else None
    )
    last_failure_retry_after_seconds = (
        fetched_detail.retry_after_seconds if last_failure_status_code is not None and fetched_detail is not None else None
    )
    explicitly_throttled = store_item_update_request and last_failure_status_code == 429
    static_fetch_failed = fetched_detail is None or last_failure_status_code is not None
    if last_failure_status_code is not None:
        fetched_detail = None
    if fetched_detail is not None and _looks_like_site_protection_challenge(fetched_detail.text):
        fetched_detail = None
        static_fetch_failed = True
    if fetched_detail is not None and amazon_detail_request and not _validate_amazon_detail_fetch(
        fetched_detail,
        listing_candidate.source_url,
        fetch_method="static",
        trace=trace,
    ):
        fetched_detail = None
        static_fetch_failed = True
        amazon_detail_validation_failed = True

    invalid_redirect_target = False
    resolved_discovery_response = None
    # El Duende identity is not known until the final page has been decoded.
    # Its ordinary single-product responses still reach the final observer.
    observe_early = on_resolved_discovery_response if not is_el_duende_url(listing_candidate.source_url) else None
    if not detect_removed and fetched_detail is not None:
        invalid_redirect_target = not _valid_discovery_response(fetched_detail, listing_candidate.source_url, amazon_detail_request=amazon_detail_request)
        if invalid_redirect_target:
            fetched_detail = None
            static_fetch_failed = True
        elif observe_early is not None and (_has_product_page_evidence(fetched_detail.text) or amazon_detail_request):
            observe_early(fetched_detail)
            resolved_discovery_response = fetched_detail

    invalid_variants = None

    def extract(response: FetchResult) -> DiscoveryItemCandidateRecord | SkuPage | None:
        # Static and browser responses follow exactly the same validation. A
        # partial table may retry in the browser, never via a listing fallback.
        nonlocal invalid_variants
        try:
            return _extract_fetched_detail_candidate(
                fetched_detail=response, listing_candidate=listing_candidate,
                source_listing_url=source_listing_url, platform=platform,
                item_detail_extractor=item_detail_extractor, known_sku_urls=known_sku_urls,
                require_skus=require_skus, updating=detect_removed,
                allow_variants=initial_fetch is None or known_sku_urls is not None,
            )
        except InvalidVariantData as exc:
            invalid_variants = exc
            trace.log("inventory.candidate.invalid_variants", source_url=response.url, error=str(exc),
                      store_id=listing_candidate.store_id, store_item_id=listing_candidate.store_item_id)
            return None

    detail_candidate = extract(fetched_detail) if fetched_detail is not None else None
    if isinstance(detail_candidate, SkuPage):
        return detail_candidate

    detail_page = fetched_detail

    if browser_fetcher is not None and not explicitly_throttled and (
        fetched_detail is None or _should_retry_detail_with_browser(
            detail_candidate, listing_candidate, platform=platform, check_title_overlap=detect_removed
        )
    ):
        trace.log(
            "item_update.item.browser_fetch.started" if detect_removed else "inventory.candidate.browser_fetch.started",
            message="Retrying product detail with browser rendering",
            platform=platform,
            source_url=listing_candidate.source_url,
            store_id=listing_candidate.store_id,
            store_item_id=listing_candidate.store_item_id,
        )
        if amazon_detail_request:
            fetched_detail, amazon_browser_failure = _fetch_amazon_update_detail_with_browser(
                listing_candidate.source_url,
                browser_fetcher,
                before_request=before_request,
                max_attempts=amazon_browser_fetch_max_attempts,
                on_successful_page_fetch=on_successful_page_fetch,
                on_page_response=(
                    lambda fetched: _check_item_update_redirect(listing_candidate, fetched, platform)
                    if detect_removed and _removed_product_page_reason(fetched) is None else None
                ),
                store_id=listing_candidate.store_id,
                store_item_id=listing_candidate.store_item_id,
                trace=trace,
                trace_event=(
                    "item_update.item.browser_fetch.invalid"
                    if detect_removed
                    else "inventory.candidate.browser_fetch.invalid"
                ),
            )
            amazon_detail_validation_failed = fetched_detail is None
            browser_status = amazon_browser_failure.get("status_code") if amazon_browser_failure else None
            if isinstance(browser_status, int) and browser_status >= 400:
                last_failure_status_code = browser_status
        else:
            if detect_removed:
                if before_request is not None:
                    before_request(listing_candidate.source_url)
                fetched_detail = browser_fetcher(listing_candidate.source_url)
            else:
                def fetch_browser_detail(url: str) -> FetchResult | None:
                    return fetch_product_detail_with_browser(
                        browser_fetcher, url, before_navigation=before_request,
                        cancellation_token=cancellation_token,
                    )

                fetched_detail = (
                    access_profile.fetch(listing_candidate.source_url, fetch_browser_detail,
                                         fetch_method="browser", failure_fetcher=browser_fetcher)
                    if access_profile else fetch_browser_detail(listing_candidate.source_url)
                )
                if fetched_detail is None:
                    fetcher_owner = getattr(browser_fetcher, "__self__", None)
                    last_failure = getattr(fetcher_owner, "last_failure", None)
                    if isinstance(last_failure, Mapping):
                        browser_failure = dict(last_failure)
        _handle_removed_product_detail(
            fetched_detail, listing_candidate, detect_removed=detect_removed, trace=trace,
        )
        if detect_removed and fetched_detail is not None and fetched_detail.status_code < 400:
            _check_item_update_redirect(listing_candidate, fetched_detail, platform)
        if (
            not amazon_detail_request
            and fetched_detail is not None
            and fetched_detail.status_code < 400
            and on_successful_page_fetch is not None
        ):
            on_successful_page_fetch(fetched_detail.url)
        if fetched_detail is not None and fetched_detail.status_code >= 400:
            last_failure_status_code = fetched_detail.status_code
            last_failure_retry_after_seconds = fetched_detail.retry_after_seconds
            trace.log(
                "inventory.candidate.detail_fetch.http_error",
                attempt=1,
                fetch_method="browser",
                max_attempts=1,
                retry_after_seconds=fetched_detail.retry_after_seconds,
                retry_in_seconds=0.0,
                source_url=listing_candidate.source_url,
                status_code=fetched_detail.status_code,
                will_retry=False,
            )
            fetched_detail = None
        if fetched_detail is not None and _looks_like_site_protection_challenge(fetched_detail.text):
            fetched_detail = None
        if not detect_removed and fetched_detail is not None:
            invalid_redirect_target = not _valid_discovery_response(fetched_detail, listing_candidate.source_url, amazon_detail_request=amazon_detail_request)
            if invalid_redirect_target:
                fetched_detail = None
            elif observe_early is not None and (_has_product_page_evidence(fetched_detail.text) or amazon_detail_request):
                observe_early(fetched_detail)
                resolved_discovery_response = fetched_detail
        if fetched_detail is not None:
            trace.log(
                "item_update.item.browser_fetch.completed"
                if detect_removed
                else "inventory.candidate.browser_fetch.completed",
                final_url=fetched_detail.url,
                message="Browser-rendered product detail fetched successfully",
                source_url=listing_candidate.source_url,
                status_code=fetched_detail.status_code,
                store_id=listing_candidate.store_id,
                store_item_id=listing_candidate.store_item_id,
            )
            browser_detail_candidate = extract(fetched_detail)
            if isinstance(browser_detail_candidate, SkuPage):
                return browser_detail_candidate
            if browser_detail_candidate is not None:
                detail_candidate = browser_detail_candidate
                detail_page = fetched_detail
                static_fetch_failed = False

        if initial_fetch is not None and fetched_detail is None:
            # A redirect was handed off to discovery extraction, but this is
            # still an update attempt. Preserve browser HTTP failures so the
            # caller applies its usual retry and per-store cooldown policy.
            static_fetch_failed = True

    if not detect_removed and invalid_redirect_target and fetched_detail is None:
        raise ProductDetailRejectedError(f"Redirect target was not a valid product page: {listing_candidate.source_url}")

    if static_fetch_failed and fetched_detail is None:
        status_suffix = f" (HTTP {last_failure_status_code})" if last_failure_status_code is not None else ""
        amazon_browser_failure_suffix = (
            f"; {_format_amazon_browser_failure(amazon_browser_failure)}"
            if amazon_browser_failure
            else ""
        )
        browser_error = str((browser_failure or {}).get("error") or "").strip()
        browser_error_type = str((browser_failure or {}).get("error_type") or "").strip()
        browser_failure_suffix = (
            f"; browser fallback {browser_error_type}: {browser_error}"
            if browser_error_type and browser_error
            else ""
        )
        if (
            last_failure_status_code in TRANSIENT_FETCH_STATUS_CODES
            or static_connection_refused
            or (access_profile is not None and access_profile.last_fetch_refused)
            or amazon_detail_validation_failed
            or browser_error_type == "TimeoutError"
            or (not detect_removed and browser_error_type and browser_error_type != "BrowserFetchUnavailable")
        ):
            raise TransientProductFetchError(
                (
                    f"Failed to fetch product detail page: {listing_candidate.source_url}"
                    f"{status_suffix}{amazon_browser_failure_suffix}{browser_failure_suffix}"
                ),
                error_type=browser_error_type or None,
                retry_after_seconds=last_failure_retry_after_seconds,
                status_code=last_failure_status_code,
            )
        raise RuntimeError(
            f"Failed to fetch product detail page: {listing_candidate.source_url}"
            f"{status_suffix}{amazon_browser_failure_suffix}{browser_failure_suffix}"
        )

    if invalid_variants is not None:
        raise TransientProductFetchError(
            f"Could not verify SKU offers for {listing_candidate.source_url}: {invalid_variants}",
            status_code=last_failure_status_code, retry_after_seconds=last_failure_retry_after_seconds,
        )
    if detail_candidate is None:
        if odoo_update and detail_page is not None and inspect_odoo_stock_page(detail_page.text).advertises_stock:
            raise TransientProductFetchError(f"No Odoo product details were extracted: {listing_candidate.source_url}")
        if not detect_removed and fetched_detail is not None and _is_redirected_product_url(listing_candidate.source_url, fetched_detail.url):
            raise ProductDetailRejectedError(f"No product details were extracted from redirect target: {fetched_detail.url}")
        listing_candidate.source_listing_url = source_listing_url
        return listing_candidate

    rejection_reason = _detail_rejection_reason(
        detail_candidate, listing_candidate, platform=platform, check_title_overlap=detect_removed
    )
    if detect_removed and rejection_reason == "title_mismatch":
        trace.log(
            "item_update.item.detail.title_mismatch_accepted",
            detail_title=detail_candidate.title,
            listing_title=listing_candidate.title,
            message="Product detail title changed; accepting it as a tracked store item update",
            reason=rejection_reason,
            source_url=listing_candidate.source_url,
        )
        rejection_reason = ""
    if rejection_reason:
        trace.log(
            "item_update.item.detail.rejected"
            if detect_removed
            else "inventory.candidate.detail_fetch.rejected",
            detail_sku=detail_candidate.store_sku,
            detail_title=detail_candidate.title,
            listing_sku=listing_candidate.store_sku,
            listing_title=listing_candidate.title,
            message=f"Parsed product detail was rejected: {rejection_reason}",
            reason=rejection_reason,
            source_url=listing_candidate.source_url,
        )
        raise ProductDetailRejectedError(
            f"Parsed product detail rejected ({rejection_reason}): {listing_candidate.source_url}"
        )

    if odoo_update and detail_page is not None:
        availability = _fetch_odoo_availability(
            detail_page,
            has_structured_availability=detail_candidate.availability_source == "json_ld_offer",
            before_request=before_request,
            cancellation_token=cancellation_token,
        )
        if availability is not None:
            detail_candidate.availability = availability
            detail_candidate.availability_source = "odoo_combination_info"
    detail_candidate = _apply_listing_fallbacks(detail_candidate, listing_candidate)
    if not detect_removed and fetched_detail is not None:
        detail_candidate.source_url_origin, detail_candidate.source_url = discovery_url_pair(listing_candidate.source_url, fetched_detail.url)
        if on_resolved_discovery_response is not None and fetched_detail is not resolved_discovery_response:
            on_resolved_discovery_response(fetched_detail)
    return detail_candidate


def _fetch_odoo_availability(
    product_page: FetchResult,
    *,
    has_structured_availability: bool,
    before_request: Callable[[str], None] | None,
    cancellation_token: CancellationToken | None,
) -> str | None:
    page = inspect_odoo_stock_page(product_page.text)
    requires_stock_response = page.advertises_stock and not has_structured_availability
    if page.selection is None:
        if requires_stock_response:
            raise TransientProductFetchError(
                f"Odoo product page did not expose a default product selection: {product_page.url}"
            )
        return None

    for path in page.combination_paths:
        endpoint = urljoin(product_page.url, path)
        legacy = path == LEGACY_ODOO_COMBINATION_PATH
        raise_if_cancelled(cancellation_token)
        if before_request is not None:
            before_request(endpoint)
        response = fetch_json(
            endpoint,
            data=page.selection.request_data(legacy=legacy),
            headers={"Referer": product_page.url},
            include_http_error_status=True,
        )
        raise_if_cancelled(cancellation_token)
        if response is None:
            raise TransientProductFetchError(f"Odoo stock lookup returned no JSON response: {product_page.url}")
        if response.url != endpoint:
            raise TransientProductFetchError(
                f"Odoo stock lookup redirected away from the endpoint: {product_page.url}"
            )
        if response.status_code in {404, 405}:
            continue
        if not 200 <= response.status_code < 300:
            failure = response.error_type or "network error"
            if response.status_code:
                failure = f"HTTP {response.status_code}"
            raise TransientProductFetchError(
                f"Odoo stock lookup failed ({failure}): {product_page.url}",
                error_type=response.error_type,
                status_code=response.status_code or None,
                retry_after_seconds=response.retry_after_seconds,
            )
        try:
            availability = page.selection.availability_from_response(response.text)
        except ValueError as exc:
            raise TransientProductFetchError(f"{exc}: {product_page.url}") from exc
        if availability is None and requires_stock_response:
            raise TransientProductFetchError(f"Odoo stock response omitted advertised stock: {product_page.url}")
        return availability

    if requires_stock_response:
        raise TransientProductFetchError(
            f"Odoo stock lookup found no supported route for advertised stock: {product_page.url}"
        )
    return None


def _validate_amazon_detail_fetch(
    fetched_detail: FetchResult,
    source_url: str,
    *,
    fetch_method: str,
    trace: TraceLogger,
) -> bool:
    # Imported lazily because amazon_discovery imports the repository and
    # processor protocols defined in this module.
    from ludora.amazon_discovery import _amazon_detail_page_diagnostics, _asin_from_url

    diagnostics = _amazon_detail_page_diagnostics(
        fetched_detail,
        expected_asin=_asin_from_url(source_url),
    )
    if diagnostics["valid"]:
        return True

    trace.log(
        "inventory.candidate.detail_fetch.invalid",
        fetch_method=fetch_method,
        source_url=source_url,
        **{key: value for key, value in diagnostics.items() if key != "valid"},
    )
    return False


def _fetch_amazon_update_detail_with_browser(
    source_url: str,
    browser_fetcher: Callable[[str], FetchResult | None],
    *,
    before_request: Callable[[str], None] | None,
    max_attempts: int,
    on_successful_page_fetch: Callable[[str], None] | None,
    store_id: int | None,
    store_item_id: int | None,
    trace: TraceLogger,
    trace_event: str,
    on_page_response: Callable[[FetchResult], None] | None = None,
) -> tuple[FetchResult | None, dict[str, object] | None]:
    from ludora.amazon_discovery import (
        _amazon_detail_page_diagnostics,
        _asin_from_url,
        _reset_amazon_browser_context,
    )

    attempts = max(1, max_attempts)
    expected_asin = _asin_from_url(source_url)
    last_diagnostics: dict[str, object] | None = None
    for attempt in range(1, attempts + 1):
        if before_request is not None:
            before_request(source_url)
        fetched_detail = browser_fetcher(source_url)
        if fetched_detail is not None and fetched_detail.status_code < 400 and on_page_response is not None:
            on_page_response(fetched_detail)
        if (
            fetched_detail is not None
            and fetched_detail.status_code < 400
            and on_successful_page_fetch is not None
        ):
            on_successful_page_fetch(fetched_detail.url)
        if fetched_detail is None:
            fetcher_owner = getattr(browser_fetcher, "__self__", browser_fetcher)
            browser_failure = getattr(fetcher_owner, "last_failure", None)
            last_diagnostics = {
                "error": str((browser_failure or {}).get("error") or "No response was returned"),
                "error_type": str((browser_failure or {}).get("error_type") or "NoResponse"),
                "expected_asin": expected_asin,
                "expected_asin_present": False,
                "final_url": str((browser_failure or {}).get("final_url") or ""),
                "page_title": "",
                "product_title_present": False,
                "reason": "fetch_failed",
                "status_code": None,
            }
        else:
            if fetched_detail.status_code in {404, 410, 429}:
                return fetched_detail, None
            diagnostics = _amazon_detail_page_diagnostics(
                fetched_detail,
                expected_asin=expected_asin,
            )
            if diagnostics["valid"]:
                return fetched_detail, None
            last_diagnostics = {
                key: value
                for key, value in diagnostics.items()
                if key != "valid"
            }
            last_diagnostics["html_bytes"] = len((fetched_detail.text or "").encode("utf-8"))

        will_retry = attempt < attempts
        trace.log(
            trace_event,
            attempt=attempt,
            max_attempts=attempts,
            source_url=source_url,
            store_id=store_id,
            store_item_id=store_item_id,
            will_retry=will_retry,
            **last_diagnostics,
        )
        if will_retry:
            _reset_amazon_browser_context(
                browser_fetcher,
                attempt=attempt,
                source_url=source_url,
                store_id=store_id,
                trace=trace,
                trace_event_prefix=trace_event.removesuffix(".invalid"),
            )

    return None, last_diagnostics


def _format_amazon_browser_failure(diagnostics: Mapping[str, object]) -> str:
    details = [f"browser fallback {diagnostics.get('reason') or 'failed'}"]
    status_code = diagnostics.get("status_code")
    if status_code is not None:
        details.append(f"status={status_code}")
    html_bytes = diagnostics.get("html_bytes")
    if html_bytes is not None:
        details.append(f"html_bytes={html_bytes}")
    error = str(diagnostics.get("error") or "").strip()
    error_type = str(diagnostics.get("error_type") or "").strip()
    if error:
        details.append(f"error={error_type + ': ' if error_type else ''}{error}")
    page_title = str(diagnostics.get("page_title") or "").strip()
    if page_title:
        details.append(f"page_title={page_title}")
    if diagnostics.get("expected_asin_present") is False:
        details.append("expected_asin_present=false")
    final_url = str(diagnostics.get("final_url") or "").strip()
    if final_url:
        details.append(f"final_url={final_url}")
    return "; ".join(details)


def _extract_refresh_detail_candidate(
    *,
    fetched_detail: FetchResult,
    listing_candidate: DiscoveryItemCandidateRecord,
    source_listing_url: str,
    platform: str,
) -> DiscoveryItemCandidateRecord | None:
    from ludora.demon_discovery import extract_demon_product_detail_candidate, is_demon_store_url

    if is_demon_store_url(listing_candidate.source_url):
        return extract_demon_product_detail_candidate(
            page_html=fetched_detail.text,
            product_url=fetched_detail.url,
            store_id=listing_candidate.store_id,
            source_listing_url=source_listing_url,
        )
    if platform.strip().casefold() in AMAZON_STORE_PLATFORMS:
        # Imported lazily because amazon_discovery reuses the repository and processor
        # protocols defined in this module.
        from ludora.amazon_discovery import _extract_amazon_detail_candidate

        return _extract_amazon_detail_candidate(
            html=fetched_detail.text,
            product_url=listing_candidate.source_url,
            store_id=listing_candidate.store_id,
            source_listing_url=source_listing_url,
            search_title=listing_candidate.title,
        )

    return extract_product_detail_candidate(
        html=fetched_detail.text,
        product_url=fetched_detail.url,
        store_id=listing_candidate.store_id,
        source_listing_url=source_listing_url,
    )


def _extract_fetched_detail_candidate(
    *,
    fetched_detail: FetchResult,
    listing_candidate: DiscoveryItemCandidateRecord,
    source_listing_url: str,
    platform: str,
    item_detail_extractor: ItemDetailExtractor | None,
    known_sku_urls: Mapping[str, bool] | None = None,
    require_skus: bool = False,
    updating: bool = False,
    allow_variants: bool = True,
) -> DiscoveryItemCandidateRecord | SkuPage | None:
    if item_detail_extractor is not None:
        detail = item_detail_extractor(
            fetched_detail.text,
            fetched_detail.url,
            listing_candidate.store_id,
            source_listing_url,
        )
    else:
        detail = _extract_refresh_detail_candidate(
            fetched_detail=fetched_detail,
            listing_candidate=listing_candidate,
            source_listing_url=source_listing_url,
            platform=platform,
        )
    if not allow_variants or not is_el_duende_url(listing_candidate.source_url):
        return detail
    origin, target = discovery_url_pair(listing_candidate.source_url, fetched_detail.url)
    known = known_sku_urls or {}
    keyed = bool(require_skus or listing_candidate.identity_sku or known.get(target) or known.get(origin or target))
    base = detail or DiscoveryItemCandidateRecord(listing_candidate.store_id, target, "",
                                                  source_listing_url=source_listing_url)
    variants = extract_el_duende_variants(fetched_detail.text, base)
    if not variants:
        if keyed:
            raise InvalidVariantData("Missing verified offers for a SKU-based URL")
        return detail
    if len(variants) == 1 and not keyed:
        # Ordinary URLs remain URL-only. A verified raw SKU change needs a
        # comparison with historical SKUs before applying the new price.
        old_sku = listing_candidate.store_sku.strip()
        verified_sku = variants[0].store_sku
        mismatch = updating and old_sku and (verified_sku != old_sku or verified_sku != base.store_sku.strip())
        if target not in known and origin not in known and not mismatch:
            return detail
        variants[0].identity_sku = None
        variants[0].title = variants[0].original_title = base.title or variants[0].title
    for row in variants:
        row.source_url = target
        row.source_url_origin = origin
    return SkuPage(variants)


def _fetch_static_product_detail(
    source_url: str,
    *,
    detect_removed: bool,
    trace_logger: TraceLogger | None = None,
    trace_fields: Mapping[str, object] | None = None,
    cancellation_token: CancellationToken | None = None,
    before_request: Callable[[str], None] | None = None,
    immediate_return_status_codes: Collection[int] = (),
    request_headers_provider: RequestHeadersProvider | None = None,
    max_attempts: int = DEFAULT_FETCH_MAX_ATTEMPTS,
    access_profile: MoonlightDiscoveryProfile | None = None,
) -> FetchResult | None:
    resolved_trace_fields = {"fetch_method": "static", **dict(trace_fields or {})}
    resolved_headers_provider = request_headers_provider
    if resolved_headers_provider is None:
        from ludora.demon_discovery import demon_request_headers, is_demon_store_url

        if is_demon_store_url(source_url):
            resolved_headers_provider = demon_request_headers

    def fetch_detail(url: str) -> FetchResult | None:
        if before_request is not None:
            before_request(url)
        def fetch_static(target: str) -> FetchResult | None:
            return fetch_html(
                target,
                headers=resolved_headers_provider(target) if resolved_headers_provider is not None else None,
                include_http_error_status=True,
            )

        return access_profile.fetch(url, fetch_static, fetch_method="static") if access_profile else fetch_static(url)

    return fetch_with_transient_retries(
        source_url,
        fetch_detail,
        trace_event=(
            "item_update.item.fetch.http_error"
            if detect_removed
            else "inventory.candidate.detail_fetch.http_error"
        ),
        trace_logger=trace_logger,
        trace_fields=resolved_trace_fields,
        cancellation_token=cancellation_token,
        ambiguous_failure_attempts=2 if detect_removed else 1,
        max_attempts=max_attempts,
        trace_attempts=detect_removed,
        immediate_return_status_codes=immediate_return_status_codes,
    )


def _store_item_trace_fields(
    record: DiscoveryItemCandidateRecord,
    *,
    platform: str,
    store_name: str,
    pool: str,
    pool_item_count: int,
    pool_item_index: int,
) -> dict[str, object]:
    return {
        "platform": platform,
        "pool": pool,
        "pool_item_count": pool_item_count,
        "pool_item_index": pool_item_index,
        "source_url": record.source_url,
        "store_id": record.store_id,
        "store_item_id": record.store_item_id,
        "store_item_title": record.title,
        "store_name": store_name,
    }


def _removed_product_page_reason(
    fetched_detail: FetchResult | None, *, refresh_source_url: str = "",
) -> str | None:
    if fetched_detail is None:
        return None
    if fetched_detail.status_code == 404:
        return "http_404"
    if fetched_detail.status_code == 410:
        return "http_410"
    if fetched_detail.status_code == 403 and urlparse(refresh_source_url).hostname == "juegamas.mx":
        return "http_403"
    if _looks_like_removed_product_page(fetched_detail.text):
        return "soft_404"
    return None


def _handle_removed_product_detail(
    fetched_detail: FetchResult | None,
    listing_candidate: DiscoveryItemCandidateRecord,
    *,
    detect_removed: bool,
    trace: TraceLogger,
) -> None:
    removal_reason = _removed_product_page_reason(
        fetched_detail,
        refresh_source_url=listing_candidate.source_url if detect_removed else "",
    )
    if removal_reason is None or fetched_detail is None:
        return
    removal_description = (
        f"HTTP {fetched_detail.status_code}"
        if removal_reason.startswith("http_")
        else "an explicit not-found page"
    )
    if detect_removed:
        raise ProductPageRemovedError(
            f"Product detail page returned {removal_description}: {listing_candidate.source_url}"
        )

    trace.log(
        "inventory.candidate.detail_fetch.skipped_removed",
        final_url=fetched_detail.url,
        listing_title=listing_candidate.title,
        message=f"Skipping catalog candidate because its product detail returned {removal_description}",
        reason=removal_reason,
        source_url=listing_candidate.source_url,
        status_code=fetched_detail.status_code,
        store_id=listing_candidate.store_id,
    )
    raise ProductDetailRejectedError(
        f"Product detail skipped ({removal_description}): {listing_candidate.source_url}"
    )


def _is_redirected_product_url(source_url: str, final_url: str) -> bool:
    return urldefrag(source_url).url != urldefrag(final_url).url


class ExistingDiscoveryPair(Exception):
    """A validated URL pair has already completed discovery processing."""

    def __init__(self, *, candidate_id: int = 0, target_url: str = ""):
        self.candidate_id = candidate_id
        self.target_url = target_url


def _observe_resolved_discovery_pair(repository: ItemCandidateRepository, listing_candidate: DiscoveryItemCandidateRecord, final_url: str, trace: TraceLogger) -> None:
    origin, target = discovery_url_pair(listing_candidate.source_url, final_url)
    discovered = origin or target
    if repository.observe_discovery_pair(listing_candidate.store_id, discovered, target):
        trace.log("inventory.candidate.skipped_existing", source_url=target, source_url_origin=origin, store_id=listing_candidate.store_id, title=listing_candidate.title)
        raise ExistingDiscoveryPair()


def _has_product_page_evidence(html: str) -> bool:
    # Inspect document identity without running detail/AI extraction. JSON-LD
    # Product lists remain broad candidates; downstream extraction validates them.
    from ludora.product_detail_extraction import ProductDetailParser, _extract_json_ld_product

    parser = ProductDetailParser("")
    parser.feed(html)
    product = _extract_json_ld_product(parser.json_ld_scripts)
    if product and str(product.get("name") or "").strip():
        return True
    title_present = bool(parser.h1_parts or parser.title_parts or parser.meta.get("og:title", "").strip())
    if not title_present:
        return False
    if parser.meta.get("og:type", "").casefold() in {"product", "og:product"}:
        return True
    return bool(re.search(r"(?:product_title|product-title|itemtype\s*=\s*['\"]https?://schema\.org/Product|id\s*=\s*['\"]productTitle|data-product-id|single_add_to_cart_button|productAddToCart)", html, re.IGNORECASE))


def _valid_discovery_response(fetched: FetchResult, discovered_url: str, *, amazon_detail_request: bool) -> bool:
    try:
        parsed = urlparse(fetched.url)
        valid_url = parsed.scheme.casefold() in {"http", "https"} and bool(parsed.hostname)
    except ValueError:
        valid_url = False
    if not valid_url:
        return False
    return amazon_detail_request or not _is_redirected_product_url(discovered_url, fetched.url) or _has_product_page_evidence(fetched.text)


def _looks_like_removed_product_page(html: str) -> bool:
    headings = re.findall(r"<(?:title|h1)\b[^>]*>(.*?)</(?:title|h1)>", html, flags=re.IGNORECASE | re.DOTALL)
    normalized_headings = []
    for heading in headings:
        text = re.sub(r"<[^>]+>", " ", unescape(heading))
        normalized = _normalize_ascii_text(text)
        normalized_headings.append(" ".join(normalized.split()))

    not_found_phrases = (
        "page not found",
        "product not found",
        "pagina no encontrada",
        "producto no encontrado",
        "this page does not exist",
        "esta pagina no existe",
        "product is no longer available",
        "producto ya no esta disponible",
    )
    return any(
        heading in {"404", "410", "error - 404", "error - 410"}
        or any(phrase in heading for phrase in not_found_phrases)
        for heading in normalized_headings
    )


def _apply_listing_fallbacks(
    detail_candidate: DiscoveryItemCandidateRecord,
    listing_candidate: DiscoveryItemCandidateRecord,
) -> DiscoveryItemCandidateRecord:
    preserve_listing_price = not _is_amazon_without_direct_buy_option(detail_candidate)
    if preserve_listing_price and not detail_candidate.raw_price:
        detail_candidate.raw_price = listing_candidate.raw_price
    if preserve_listing_price and not detail_candidate.price:
        detail_candidate.price = listing_candidate.price
        detail_candidate.price_source = listing_candidate.price_source
    if detail_candidate.availability == "unknown":
        detail_candidate.availability = listing_candidate.availability
        detail_candidate.availability_source = listing_candidate.availability_source
    if not detail_candidate.image_url:
        detail_candidate.image_url = listing_candidate.image_url
    return detail_candidate


def _is_amazon_without_direct_buy_option(record: DiscoveryItemCandidateRecord) -> bool:
    amazon_payload = record.raw_payload.get("amazon")
    return (
        record.availability == "out_of_stock"
        and isinstance(amazon_payload, dict)
        and amazon_payload.get("has_add_to_cart") is False
        and amazon_payload.get("has_buy_now") is False
    )


def _should_retry_detail_with_browser(
    detail_candidate: DiscoveryItemCandidateRecord | None,
    listing_candidate: DiscoveryItemCandidateRecord,
    *,
    platform: str = "",
    check_title_overlap: bool = False,
) -> bool:
    if (
        detail_candidate is not None
        and is_godaddy_product_url(detail_candidate.source_url)
        and detail_candidate.availability == "unknown"
    ):
        # GoDaddy detail metadata can be present before the purchase controls
        # hydrate; valid title/price alone does not confirm stock.
        return True
    return bool(
        _detail_rejection_reason(
            detail_candidate, listing_candidate, platform=platform, check_title_overlap=check_title_overlap
        )
    )


def _detail_rejection_reason(
    detail_candidate: DiscoveryItemCandidateRecord | None,
    listing_candidate: DiscoveryItemCandidateRecord,
    *,
    platform: str = "",
    check_title_overlap: bool = False,
) -> str:
    if detail_candidate is None:
        return "missing_detail_candidate"

    title = detail_candidate.title.strip()
    if not title:
        return "missing_detail_title"
    if "website uses cookies" in title.casefold():
        return "cookie_consent_title"

    listing_sku = listing_candidate.store_sku.strip().casefold()
    detail_sku = detail_candidate.store_sku.strip().casefold()
    normalized_platform = platform.strip().casefold()
    identity_sku = listing_sku
    if normalized_platform in AMAZON_STORE_PLATFORMS and not identity_sku:
        # Amazon fetch validation already requires the ASIN from the requested URL
        # to be present in the returned page. Reuse it for title-independent identity.
        from ludora.amazon_discovery import _asin_from_url

        identity_sku = _asin_from_url(listing_candidate.source_url).casefold()

    if identity_sku and detail_sku and identity_sku != detail_sku:
        return "store_sku_mismatch"
    if (
        normalized_platform in AMAZON_STORE_PLATFORMS
        and identity_sku
        and detail_sku
        and identity_sku == detail_sku
    ):
        return ""

    if not check_title_overlap:
        return ""

    listing_tokens = _significant_listing_tokens(listing_candidate)
    detail_tokens = _significant_text_tokens(title)
    if not listing_tokens or not detail_tokens:
        return ""
    meaningful_overlap = (listing_tokens & detail_tokens) - GENERIC_TITLE_MATCH_TOKENS
    return "title_mismatch" if not meaningful_overlap else ""


def _significant_listing_tokens(listing_candidate: DiscoveryItemCandidateRecord) -> set[str]:
    path_slug = urlparse(listing_candidate.source_url).path.rstrip("/").rsplit("/", 1)[-1]
    source_title = listing_candidate.original_title or listing_candidate.title
    return _significant_text_tokens(f"{source_title} {path_slug}")


def _significant_text_tokens(value: str) -> set[str]:
    normalized = _normalize_ascii_text(value)
    ignored = {
        "product",
        "products",
        "producto",
        "productos",
        "tienda",
        "ols",
        "www",
        "com",
        "mx",
        "xn",
        "para",
        "con",
        "the",
    }
    return {token for token in re.findall(r"[a-z0-9]+", normalized) if len(token) >= 3 and token not in ignored}


def _normalize_ascii_text(value: str) -> str:
    casefolded = value.casefold().translate(ASCII_LIGATURE_TRANSLATION)
    return unicodedata.normalize("NFKD", casefolded).encode("ascii", "ignore").decode("ascii")


def _title_from_url(product_url: str) -> str:
    path = urlparse(product_url).path.rstrip("/")
    slug = path.rsplit("/", 1)[-1]
    return " ".join(part for part in slug.replace("-", " ").split() if part)


def _prepare_refreshed_titles(
    existing_record: DiscoveryItemCandidateRecord,
    refreshed_record: DiscoveryItemCandidateRecord,
    *,
    platform: str,
    item_title_extractor: ItemTitleExtractor | None,
) -> None:
    source_title = (refreshed_record.original_title or refreshed_record.title).strip()
    existing_source_title = (existing_record.original_title or existing_record.title).strip()
    refreshed_record.original_title = source_title

    if source_title == existing_source_title:
        refreshed_record.title = existing_record.title
        return

    if platform.strip().casefold() not in AMAZON_STORE_PLATFORMS:
        refreshed_record.title = source_title
        return

    if item_title_extractor is None:
        raise RuntimeError("Amazon title extractor is required when the original product title changes")

    # Imported lazily because amazon_discovery imports the protocols in this module.
    from ludora.amazon_discovery import _apply_item_title_extractor

    refreshed_record.title = source_title
    _apply_item_title_extractor(refreshed_record, item_title_extractor)


def _preserve_confirmed_item_state(
    refreshed_record: DiscoveryItemCandidateRecord,
    existing_record: DiscoveryItemCandidateRecord,
) -> None:
    refreshed_record.store_id = existing_record.store_id
    refreshed_record.source_url = existing_record.source_url
    refreshed_record.source_url_origin = existing_record.source_url_origin
    refreshed_record.store_item_id = existing_record.store_item_id
    refreshed_record.item_id = existing_record.item_id
    refreshed_record.listing_status = existing_record.listing_status
    refreshed_record.store_active = existing_record.store_active
    refreshed_record.is_boardgame = True
    refreshed_record.is_boardgame_confirmed = True
    refreshed_record.category_confidence = existing_record.category_confidence
    refreshed_record.classification_reasons = list(existing_record.classification_reasons)
