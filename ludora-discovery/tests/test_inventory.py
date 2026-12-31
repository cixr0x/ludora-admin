import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, call, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.browser_fetch import BrowserTextFetcher
from ludora.cancellation import CancellationToken, OperationCancelled
from ludora.database import ItemCandidateUpsertResult
from ludora.inventory import collect_store_inventory, update_confirmed_store_items
from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_crawler import (
    ProductDetailRedirect,
    ProductDetailRejectedError,
    ProductPageRemovedError,
    TransientProductFetchError,
    _fetch_detail_candidate,
    _looks_like_removed_product_page,
    _should_retry_detail_with_browser,
    _significant_text_tokens,
    crawl_store_product_details,
    refresh_confirmed_store_item_candidate,
    update_confirmed_store_item_details,
)
from ludora.webfetch import FetchResult, PerHostRequestThrottle


class RetryBrowserResponse:
    def __init__(self, url, text, *, content_type="text/html;charset=utf-8"):
        self.url = url
        self._text = text
        self.headers = {"content-type": content_type}
        self.status = 200

    def text(self):
        return self._text


class RetryBrowserPage:
    def __init__(self, response, rendered_html_by_read, *, on_first_content=None):
        self.url = response.url
        self.response = response
        self.rendered_html_by_read = list(rendered_html_by_read)
        self.on_first_content = on_first_content
        self.content_reads = 0
        self.goto_count = 0
        self.wait_timeouts = []
        self.closed = False

    def goto(self, _url, wait_until, timeout):
        self.goto_count += 1
        if wait_until != "domcontentloaded" or timeout != 30_000:
            raise AssertionError("Unexpected browser navigation arguments")
        return self.response

    def content(self):
        if self.content_reads == 0 and self.on_first_content is not None:
            self.on_first_content()
        index = min(self.content_reads, len(self.rendered_html_by_read) - 1)
        self.content_reads += 1
        return self.rendered_html_by_read[index]

    def wait_for_timeout(self, timeout):
        self.wait_timeouts.append(timeout)

    def wait_for_load_state(self, state, timeout):
        return None

    def wait_for_function(self, expression, arg, timeout):
        return None

    def close(self):
        self.closed = True


class RetryBrowserContext:
    def __init__(self, pages):
        self.pages = list(pages)

    def new_page(self):
        return self.pages.pop(0)


class FakeRepository:
    def __init__(
        self,
        upsert_result=None,
        existing_urls=None,
        confirmed_items=None,
        update_change_log_results=None,
        store_platforms=None,
    ):
        self.item_records = []
        self.upsert_result = upsert_result
        self.existing_urls = set(existing_urls or [])
        self.exists_checks = []
        self.confirmed_items = list(confirmed_items or [])
        self.confirmed_items_limit = None
        self.confirmed_items_store_ids = None
        self.update_change_log_calls = []
        self.update_change_log_results = list(update_change_log_results or [])
        self.price_availability_update_calls = []
        self.inactive_update_calls = []
        self.progress_updates = []
        self.store_platforms = dict(store_platforms or {})
        self.discovery_source_store_ids = None

    def item_candidate_exists(self, store_id, source_url):
        self.exists_checks.append((store_id, source_url))
        return (store_id, source_url) in self.existing_urls

    def discovery_url_exists(self, store_id, source_url):
        return self.item_candidate_exists(store_id, source_url)

    def observe_discovery_pair(self, store_id, discovered_url, target_url):
        return self.item_candidate_exists(store_id, target_url) if discovered_url == target_url else False

    def prepare_discovery_pair(self, record):
        return self.upsert_item_candidate(record)

    def complete_discovery_pair(self, candidate_id, *, activate_if_ready=False, non_boardgame_success=False):
        return True

    def upsert_item_candidate(self, record):
        self.item_records.append(record)
        return self.upsert_result

    def list_confirmed_boardgame_item_candidates(self, limit=None, store_ids=None):
        self.confirmed_items_limit = limit
        self.confirmed_items_store_ids = store_ids
        return self.confirmed_items

    def list_store_item_discovery_sources(self, *, store_ids=None):
        self.discovery_source_store_ids = store_ids
        selected_store_ids = store_ids if store_ids is not None else self.store_platforms
        return [
            SimpleNamespace(store_id=store_id, platform=self.store_platforms.get(store_id, ""))
            for store_id in selected_store_ids
        ]

    def update_item_candidate_with_change_log(
        self,
        existing_record,
        refreshed_record,
        *,
        job_id,
        run_id,
        include_title=True,
    ):
        self.update_change_log_calls.append((existing_record, refreshed_record, job_id, run_id, include_title))
        self.item_records.append(refreshed_record)
        if self.update_change_log_results:
            return self.update_change_log_results.pop(0)
        return ItemCandidateUpsertResult(candidate_id=101, listing_status="LISTED", item_id=refreshed_record.item_id, should_process=False)

    def update_item_candidate_price_availability(self, existing_record, refreshed_record, *, include_title=True):
        self.price_availability_update_calls.append((existing_record, refreshed_record, include_title))
        self.item_records.append(refreshed_record)
        return ItemCandidateUpsertResult(candidate_id=101, listing_status="LISTED", item_id=refreshed_record.item_id, should_process=False)

    def mark_item_candidate_inactive(self, existing_record, *, job_id=None, run_id=None):
        self.inactive_update_calls.append((existing_record, job_id, run_id))
        existing_record.availability = "unavailable"
        self.item_records.append(existing_record)
        return ItemCandidateUpsertResult(
            candidate_id=existing_record.store_item_id or 101,
            listing_status=existing_record.listing_status,
            item_id=existing_record.item_id,
            should_process=False,
            changed=True,
        )

    def update_store_item_update_progress(self, *, job_id, scanned_items, updated_items):
        self.progress_updates.append((job_id, scanned_items, updated_items))


class FakeItemProcessor:
    def __init__(self):
        self.processed = []

    def process_candidate(self, candidate_id, record):
        self.processed.append((candidate_id, record))


class FakeTraceLogger:
    def __init__(self):
        self.events = []

    def log(self, event, **fields):
        self.events.append((event, fields))


class InventoryTests(unittest.TestCase):
    def setUp(self):
        interval_patcher = patch("ludora.product_crawler.STORE_UPDATE_MIN_INTERVAL_SECONDS", 0.0)
        jitter_patcher = patch("ludora.product_crawler.STORE_UPDATE_JITTER_SECONDS", 0.0)
        interval_patcher.start()
        jitter_patcher.start()
        self.addCleanup(interval_patcher.stop)
        self.addCleanup(jitter_patcher.stop)

    def test_title_tokens_expand_common_ligatures_before_ascii_folding(self):
        self.assertEqual(
            _significant_text_tokens("Æterna Œuvre Straße"),
            {"aeterna", "oeuvre", "strasse"},
        )

    def test_removed_page_detector_recognizes_exact_error_status_headings(self):
        for heading in ("Error - 404", "Error - 410"):
            with self.subTest(heading=heading):
                self.assertTrue(_looks_like_removed_product_page(f"<h1>  {heading.upper()}  </h1>"))

    def test_discovery_does_not_retry_browser_for_unrelated_detail_title(self):
        listing = DiscoveryItemCandidateRecord(
            store_id=10,
            source_url="https://www.amigocalavera.mx/productos/arcs-en-espanol-combo/",
            title="(PREVENTA) ARCS en Español COMBO (Base+expansión Líderes+Pack Minaturas)",
        )
        detail = DiscoveryItemCandidateRecord(
            store_id=10,
            source_url=listing.source_url,
            title="SKS8810 Sleeve Kings Card Game (63.5x88mm) - 110 Pack - Standard 60micrones",
        )

        self.assertFalse(_should_retry_detail_with_browser(detail, listing))
        self.assertTrue(_should_retry_detail_with_browser(detail, listing, check_title_overlap=True))

    def test_discovery_records_static_redirect_and_continues_with_next_product(self):
        redirected_url = "https://example.mx/producto/old"
        target_url = "https://example.mx/product/new"
        valid_url = "https://example.mx/product/catan"
        html = '<script type="application/ld+json">{"@type":"Product","name":"Catan"}</script>'
        repository = FakeRepository()
        trace = FakeTraceLogger()

        def fetch_detail(url, **_kwargs):
            return FetchResult(url=target_url if url == redirected_url else url, text=html)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[redirected_url, valid_url],
        ), patch("ludora.product_crawler.fetch_html", side_effect=fetch_detail):
            records = crawl_store_product_details("https://example.mx/", 12, repository, trace_logger=trace)

        self.assertEqual([record.source_url for record in records], [target_url, valid_url])
        self.assertEqual([record.source_url_origin for record in records], [redirected_url, None])
        self.assertEqual([record.source_url for record in repository.item_records], [target_url, valid_url])
        self.assertEqual(
            [fields for event, fields in trace.events if event == "inventory.candidate.detail_fetch.skipped_redirect"],
            [],
        )

    def test_discovery_rejects_nonproduct_browser_redirect_before_detail_extraction(self):
        requested_url = "https://example.mx/producto/old"
        target_url = "https://example.mx/product/new"
        listing = DiscoveryItemCandidateRecord(store_id=12, source_url=requested_url, title="Old")
        trace = FakeTraceLogger()
        challenge = "<html><title>One moment</title><script>window.location.reload()</script></html>"

        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=requested_url, text=challenge)):
            with self.assertRaises(ProductDetailRejectedError):
                _fetch_detail_candidate(
                    listing_candidate=listing,
                    source_listing_url="https://example.mx/sitemap.xml",
                    browser_fetcher=lambda _url: FetchResult(url=target_url, text="<h1>Wrong product</h1>"),
                    item_detail_extractor=lambda *_args: self.fail("Redirected HTML reached extraction"),
                    trace_logger=trace,
                )

        self.assertEqual(
            [fields for event, fields in trace.events if event == "inventory.candidate.detail_fetch.skipped_redirect"],
            [],
        )

    def test_discovery_accepts_fragment_only_final_url_change(self):
        requested_url = "https://example.mx/product/catan"
        listing = DiscoveryItemCandidateRecord(store_id=12, source_url=requested_url, title="Catan")
        html = '<script type="application/ld+json">{"@type":"Product","name":"Catan"}</script>'
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=requested_url + "#details", text=html)):
            detail = _fetch_detail_candidate(listing_candidate=listing, source_listing_url="https://example.mx/sitemap.xml")

        self.assertEqual(detail.title, "Catan")

    def test_discovery_accepts_translated_detail_title_without_browser_retry(self):
        requested_url = "https://example.mx/product/wandering-towers"
        listing = DiscoveryItemCandidateRecord(store_id=12, source_url=requested_url, title="Wandering Towers")
        html = '<script type="application/ld+json">{"@type":"Product","name":"Las Torres Errantes"}</script>'
        browser_fetcher = Mock(side_effect=AssertionError("Translated title must not trigger browser retry"))

        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=requested_url, text=html)):
            detail = _fetch_detail_candidate(
                listing_candidate=listing,
                source_listing_url="https://example.mx/sitemap.xml",
                browser_fetcher=browser_fetcher,
            )

        self.assertEqual(detail.title, "Las Torres Errantes")

    def test_amazon_discovery_accepts_valid_same_asin_redirects_from_static_and_browser_fetches(self):
        source_url = "https://www.amazon.com.mx/dp/B0TEST1234"
        final_url = "https://www.amazon.com.mx/Canonical/dp/B0TEST1234"
        detail_html = (
            '<span id="productTitle">Juego de Mesa Catan</span>'
            '<table><tr><th>ASIN</th><td>B0TEST1234</td></tr></table>'
        )
        listing = DiscoveryItemCandidateRecord(store_id=12, source_url=source_url, title="Catan")

        for platform in ("amazon", "amazon_brand"):
            for fetch_method in ("static", "browser"):
                with self.subTest(platform=platform, fetch_method=fetch_method):
                    trace = FakeTraceLogger()
                    static_result = FetchResult(url=final_url, text=detail_html) if fetch_method == "static" else None
                    browser_fetcher = (
                        (lambda _url: FetchResult(url=final_url, text=detail_html))
                        if fetch_method == "browser"
                        else None
                    )
                    with patch("ludora.product_crawler.fetch_html", return_value=static_result):
                        detail = _fetch_detail_candidate(
                            listing_candidate=listing,
                            source_listing_url="https://www.amazon.com.mx/sitemap.xml",
                            platform=platform,
                            browser_fetcher=browser_fetcher,
                            trace_logger=trace,
                        )

                    self.assertEqual(detail.source_url, final_url)
                    self.assertEqual(detail.source_url_origin, source_url)
                    self.assertEqual(detail.title, "Juego de Mesa Catan")
                    self.assertFalse(any(event == "inventory.candidate.detail_fetch.skipped_redirect" for event, _ in trace.events))

    def test_collect_store_inventory_prefers_sitemap_product_urls(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "description": "Juego de mesa para 3 a 4 jugadores.",
          "brand": {"name": "Devir"},
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ) as discover_product_urls, patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ) as fetch_html:
            records = collect_store_inventory("https://example.mx/", 12, repository)

        discover_product_urls.assert_called_once_with(
            "https://example.mx/",
            browser_fetcher=None,
            browser_fallback_enabled=False,
            limit=None,
            request_headers_provider=None,
            trace_logger=ANY,
            cancellation_token=None,
            platform="",
        )
        fetch_html.assert_called_once_with(
            "https://example.mx/products/catan",
            headers=None,
            include_http_error_status=True,
        )
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Catan")
        self.assertTrue(records[0].is_boardgame)
        self.assertFalse(records[0].is_boardgame_confirmed)
        self.assertEqual(repository.item_records[0].source_listing_url, "https://example.mx/sitemap.xml")

    def test_collect_store_inventory_matches_ligature_detail_title_to_sitemap_slug(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Æterna",
          "description": "Juego de mesa de estrategia para dos jugadores.",
          "image": "https://cdn.example.mx/aeterna.webp",
          "offers": {"price": "1250.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        product_url = "https://www.amigocalavera.mx/productos/aeterna/"
        repository = FakeRepository()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=detail_html),
        ):
            records = crawl_store_product_details("https://www.amigocalavera.mx/", 12, repository)

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Æterna")
        self.assertEqual(records[0].price, "1250.00")
        self.assertEqual(records[0].image_url, "https://cdn.example.mx/aeterna.webp")
        self.assertTrue(records[0].raw_payload)
        self.assertEqual(repository.item_records[0].title, "Æterna")

    def test_collect_store_inventory_falls_back_to_homepage_product_links(self):
        html = '<a href="/products/catan">Catan</a><span>$899 MXN</span>'
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "brand": {"name": "Devir"},
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[
                FetchResult(url="https://example.mx/", text=html),
                FetchResult(url="https://example.mx/products/catan", text=detail_html),
            ],
        ):
            records = collect_store_inventory("https://example.mx/", 12, repository)

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Catan")
        self.assertEqual(records[0].publisher, "Devir")
        self.assertEqual(repository.item_records[0].store_id, 12)
        self.assertEqual(repository.item_records[0].source_url, "https://example.mx/products/catan")
        self.assertEqual(repository.item_records[0].source_listing_url, "https://example.mx/")

    def test_collect_store_inventory_rejects_shopify_without_sitemap_product_urls(self):
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html"
        ) as fetch_html:
            with self.assertRaisesRegex(
                RuntimeError,
                "Shopify sitemap discovery returned no product URLs: https://example.mx/",
            ):
                collect_store_inventory(
                    "https://example.mx/",
                    12,
                    repository,
                    platform="shopify",
                    request_headers_provider=Mock(),
                )

        fetch_html.assert_not_called()

    def test_collect_store_inventory_rejects_woocommerce_without_product_candidates(self):
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/", text='<a href="/contacto">Contacto</a>'),
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "WooCommerce discovery returned no product candidates: https://example.mx/",
            ):
                collect_store_inventory(
                    "https://example.mx/",
                    12,
                    repository,
                    platform="woocommerce",
                )

        self.assertEqual(repository.item_records, [])

    def test_collect_store_inventory_rejects_wix_without_product_candidates(self):
        store_url = "https://geekystuff.example/"
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=store_url, text='<a href="/contacto">Contacto</a>'),
        ):
            with self.assertRaises(RuntimeError) as raised:
                collect_store_inventory(
                    store_url,
                    12,
                    repository,
                    platform="wix",
                )

        self.assertEqual(
            str(raised.exception),
            "Wix discovery returned no product candidates: https://geekystuff.example/",
        )
        self.assertEqual(repository.item_records, [])

    def test_collect_store_inventory_rejects_odoo_without_product_candidates(self):
        store_url = "https://ingenioz.com.mx/"
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=store_url, text='<a href="/contactus">Contacto</a>'),
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "Odoo discovery returned no product candidates: https://ingenioz.com.mx/",
            ):
                collect_store_inventory(
                    store_url,
                    12,
                    repository,
                    platform="odoo",
                )

        self.assertEqual(repository.item_records, [])

    def test_collect_store_inventory_rejects_shopify_without_signer_before_enumeration(self):
        repository = FakeRepository()

        with patch("ludora.inventory.crawl_store_product_details") as crawl_store_product_details:
            with self.assertRaisesRegex(
                RuntimeError,
                "Shopify discovery requires a Web Bot Auth signing provider",
            ):
                collect_store_inventory(
                    "https://example.mx/",
                    12,
                    repository,
                    platform="shopify",
                    request_headers_provider=None,
                )

        crawl_store_product_details.assert_not_called()

    def test_shopify_product_crawler_rejects_missing_signer_before_sitemap_enumeration(self):
        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
        ) as discover_product_urls_from_sitemaps:
            with self.assertRaisesRegex(
                RuntimeError,
                "Shopify discovery requires a Web Bot Auth signing provider",
            ):
                crawl_store_product_details(
                    "https://example.mx/",
                    12,
                    FakeRepository(),
                    platform="shopify",
                    request_headers_provider=None,
                )

        discover_product_urls_from_sitemaps.assert_not_called()

    def test_shopify_sitemap_discovery_never_uses_unsigned_browser_fallback(self):
        store_url = "https://example.mx/"
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository()
        browser_fetcher = Mock(
            return_value=FetchResult(
                url=f"{store_url}sitemap.xml",
                text=f"<urlset><url><loc>{product_url}</loc></url></urlset>",
            )
        )

        with patch("ludora.sitemap_discovery.fetch_sitemap_text", return_value=None), patch(
            "ludora.product_crawler.fetch_shopify_storefront_product",
            return_value=FetchResult(url="https://example.mx/graphql.json", text="{}"),
        ) as fetch_product:
            with self.assertRaisesRegex(
                RuntimeError,
                "Shopify sitemap discovery returned no product URLs: https://example.mx/",
            ):
                crawl_store_product_details(
                    store_url,
                    12,
                    repository,
                    platform="shopify",
                    browser_sitemap_fetch_enabled=True,
                    browser_fetcher=browser_fetcher,
                    request_headers_provider=Mock(),
                )

        browser_fetcher.assert_not_called()
        fetch_product.assert_not_called()

    def test_collect_store_inventory_raises_when_homepage_fetch_fails(self):
        repository = FakeRepository()

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[]), patch(
            "ludora.product_crawler.fetch_html",
            return_value=None,
        ):
            with self.assertRaisesRegex(RuntimeError, "Failed to fetch store listing page: https://example.mx/"):
                collect_store_inventory("https://example.mx/", 12, repository)

        self.assertEqual(repository.item_records, [])

    def test_collect_store_inventory_retries_transient_homepage_status_and_honors_retry_after(self):
        listing_html = '<a href="/products/catan">Catan</a><span>$899 MXN</span>'
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        store_url = "https://example.mx/"
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository()
        trace = FakeTraceLogger()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[],
        ), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[
                FetchResult(url=store_url, text="", status_code=503, retry_after_seconds=23.0),
                FetchResult(url=store_url, text=listing_html),
                FetchResult(url=product_url, text=detail_html),
            ],
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            records = collect_store_inventory(
                store_url,
                12,
                repository,
                trace_logger=trace,
            )

        self.assertEqual(len(records), 1)
        self.assertEqual(fetch_html.call_count, 3)
        wait_for_retry.assert_called_once_with(23.0, None)
        http_error_events = [fields for event, fields in trace.events if event == "inventory.listing_fetch.http_error"]
        self.assertEqual(len(http_error_events), 1)
        self.assertEqual(http_error_events[0]["status_code"], 503)
        self.assertEqual(http_error_events[0]["retry_in_seconds"], 23.0)
        self.assertTrue(http_error_events[0]["will_retry"])

    def test_collect_store_inventory_reports_homepage_status_after_retries_exhausted(self):
        store_url = "https://example.mx/"
        repository = FakeRepository()
        trace = FakeTraceLogger()
        unavailable = FetchResult(url=store_url, text="", status_code=503, retry_after_seconds=0.0)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[],
        ), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[unavailable, unavailable, unavailable],
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            with self.assertRaisesRegex(
                RuntimeError,
                r"Failed to fetch store listing page: https://example.mx/ \(HTTP 503\)",
            ):
                collect_store_inventory(
                    store_url,
                    12,
                    repository,
                    trace_logger=trace,
                )

        self.assertEqual(fetch_html.call_count, 3)
        self.assertEqual(wait_for_retry.call_count, 2)
        http_error_events = [fields for event, fields in trace.events if event == "inventory.listing_fetch.http_error"]
        self.assertEqual([event["status_code"] for event in http_error_events], [503, 503, 503])
        self.assertEqual([event["will_retry"] for event in http_error_events], [True, True, False])
        self.assertEqual(repository.item_records, [])

    def test_collect_store_inventory_routes_amazon_platform_to_amazon_crawler(self):
        repository = FakeRepository()
        expected_records = [DiscoveryItemCandidateRecord(store_id=12, source_url="https://www.amazon.com.mx/dp/B0DZL3YFC5", title="Catfe")]

        with patch("ludora.inventory.crawl_amazon_store_inventory", return_value=expected_records) as amazon_crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
                12,
                repository,
                platform="amazon",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        amazon_crawler.assert_called_once()
        self.assertEqual(amazon_crawler.call_args.args[:3], (
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            repository,
        ))

    def test_collect_store_inventory_forwards_product_callback_to_every_detail_crawler(self):
        repository = FakeRepository()
        callback = Mock()
        routes = [
            ("https://example.mx/", "custom", "crawl_store_product_details"),
            ("https://www.amazon.com.mx/stores/page/example", "amazon", "crawl_amazon_store_inventory"),
            ("https://www.amazon.com.mx/s?brand=example", "amazon_brand", "crawl_amazon_brand_inventory"),
            ("https://amukiri.mx/", "custom", "crawl_amukiri_inventory"),
            ("https://www.catitogames.com/", "custom", "crawl_catito_inventory"),
            ("https://demonjuegosdemesa.com/", "custom", "crawl_demon_inventory"),
            ("https://www.diadejuegos.mx/", "prestashop", "crawl_dia_d_inventory"),
        ]
        with patch("ludora.inventory.crawl_store_product_details", return_value=[]) as generic, patch(
            "ludora.inventory.crawl_amazon_store_inventory", return_value=[]
        ) as amazon, patch("ludora.inventory.crawl_amazon_brand_inventory", return_value=[]) as amazon_brand, patch(
            "ludora.inventory.crawl_amukiri_inventory", return_value=[]
        ) as amukiri, patch("ludora.inventory.crawl_catito_inventory", return_value=[]) as catito, patch(
            "ludora.inventory.crawl_demon_inventory", return_value=[]
        ) as demon, patch("ludora.inventory.crawl_dia_d_inventory", return_value=[]) as dia_d:
            crawlers = {
                "crawl_store_product_details": generic,
                "crawl_amazon_store_inventory": amazon,
                "crawl_amazon_brand_inventory": amazon_brand,
                "crawl_amukiri_inventory": amukiri,
                "crawl_catito_inventory": catito,
                "crawl_demon_inventory": demon,
                "crawl_dia_d_inventory": dia_d,
            }
            for store_url, platform, crawler_name in routes:
                collect_store_inventory(
                    store_url, 12, repository, platform=platform, before_product_request=callback
                )
                self.assertIs(crawlers[crawler_name].call_args.kwargs["before_product_request"], callback)

    def test_crawl_store_product_details_calls_product_callback_immediately_before_detail_fetch(self):
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository()
        calls = []

        def callback(url):
            calls.append(("callback", url))

        def fetcher(url, **_kwargs):
            calls.append(("fetch", url))
            return FetchResult(url=url, text='<script type="application/ld+json">{"@type":"Product","name":"Catan"}</script>')

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[product_url]), patch(
            "ludora.product_crawler.fetch_html", side_effect=fetcher
        ):
            crawl_store_product_details("https://example.mx/", 12, repository, before_product_request=callback)

        self.assertEqual(calls, [("callback", product_url), ("fetch", product_url)])

    def test_crawl_store_product_details_calls_product_callback_for_each_transient_retry(self):
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository()
        callback = Mock()
        detail_html = '<script type="application/ld+json">{"@type":"Product","name":"Catan"}</script>'
        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps", return_value=[product_url]), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[FetchResult(url=product_url, text="", status_code=503), FetchResult(url=product_url, text=detail_html)],
        ), patch("ludora.webfetch._wait_for_fetch_retry"):
            crawl_store_product_details("https://example.mx/", 12, repository, before_product_request=callback)

        self.assertEqual(callback.call_args_list, [((product_url,), {}), ((product_url,), {})])

    def test_collect_store_inventory_routes_amazon_brand_platform_to_brand_crawler(self):
        repository = FakeRepository()
        expected_records = [DiscoveryItemCandidateRecord(store_id=12, source_url="https://www.amazon.com.mx/dp/B0HASBRO01", title="Clue")]

        with patch("ludora.inventory.crawl_amazon_brand_inventory", return_value=expected_records) as brand_crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming",
                12,
                repository,
                platform="amazon_brand",
                store_name="Hasbro Gaming",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        brand_crawler.assert_called_once()
        self.assertEqual(brand_crawler.call_args.args[:3], (
            "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming",
            12,
            repository,
        ))
        self.assertEqual(brand_crawler.call_args.kwargs["brand_name"], "Hasbro Gaming")

    def test_collect_store_inventory_routes_catito_domain_to_custom_crawler(self):
        repository = FakeRepository()
        expected_records = [
            DiscoveryItemCandidateRecord(
                store_id=16,
                source_url="https://www.catitogames.com/product/catan",
                title="Catan",
            )
        ]

        with patch("ludora.inventory.crawl_catito_inventory", return_value=expected_records) as catito_crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://www.catitogames.com/",
                16,
                repository,
                platform="custom",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        catito_crawler.assert_called_once()
        self.assertEqual(
            catito_crawler.call_args.args[:3],
            ("https://www.catitogames.com/", 16, repository),
        )

    def test_collect_store_inventory_routes_amukiri_domain_to_custom_crawler(self):
        repository = FakeRepository()
        expected_records = [
            DiscoveryItemCandidateRecord(
                store_id=12,
                source_url="https://amukiri.mx/detalles/product/el-frutal",
                title="El Frutal",
            )
        ]

        with patch("ludora.inventory.crawl_amukiri_inventory", return_value=expected_records) as amukiri_crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://amukiri.mx/",
                12,
                repository,
                platform="custom",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        amukiri_crawler.assert_called_once()
        self.assertEqual(
            amukiri_crawler.call_args.args[:3],
            ("https://amukiri.mx/", 12, repository),
        )

    def test_collect_store_inventory_routes_demon_domain_to_custom_crawler(self):
        repository = FakeRepository()
        expected_records = [
            DiscoveryItemCandidateRecord(
                store_id=20,
                source_url="https://demonjuegosdemesa.com/Alpha/",
                title="Alpha",
            )
        ]

        with patch("ludora.inventory.crawl_demon_inventory", return_value=expected_records) as crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://demonjuegosdemesa.com/",
                20,
                repository,
                platform="custom",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        self.assertEqual(crawler.call_args.args[:3], ("https://demonjuegosdemesa.com/", 20, repository))

    def test_collect_store_inventory_routes_dia_d_domain_to_custom_crawler(self):
        repository = FakeRepository()
        expected_records = [
            DiscoveryItemCandidateRecord(
                store_id=21,
                source_url="https://www.diadejuegos.mx/familiares/141-mal-trago.html",
                title="MAL TRAGO",
            )
        ]

        with patch("ludora.inventory.crawl_dia_d_inventory", return_value=expected_records) as crawler, patch(
            "ludora.inventory.crawl_store_product_details"
        ) as generic_crawler:
            records = collect_store_inventory(
                "https://www.diadejuegos.mx/",
                21,
                repository,
                platform="prestashop",
            )

        self.assertEqual(records, expected_records)
        generic_crawler.assert_not_called()
        self.assertEqual(crawler.call_args.args[:3], ("https://www.diadejuegos.mx/", 21, repository))

    def test_collect_store_inventory_enables_browser_fetch_for_godaddy_platform(self):
        repository = FakeRepository()

        with patch("ludora.inventory.crawl_store_product_details", return_value=[]) as generic_crawler:
            collect_store_inventory(
                "https://avalonstore.com.mx/",
                12,
                repository,
                platform="godaddy_website_builder",
                browser_sitemap_fetch_enabled=False,
            )

        generic_crawler.assert_called_once()
        self.assertTrue(generic_crawler.call_args.kwargs["browser_sitemap_fetch_enabled"])

    def test_crawl_store_product_details_uses_browser_for_blocked_detail_page(self):
        challenge_html = """
        <!DOCTYPE html>
        <html>
          <head><title>One moment, please...</title></head>
          <body>
            <script>
              setTimeout(function(){ window.location.reload(); }, 5000);
            </script>
          </body>
        </html>
        """
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Exploding Kittens",
          "brand": {"name": "Exploding Kittens"},
          "offers": {"price": "499.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository()
        browser_fetched_urls = []

        def fake_browser_fetcher(url):
            browser_fetched_urls.append(url)
            return FetchResult(url=url, text=detail_html)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/producto/exploding-kittens/"],
        ) as discover_product_urls, patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/producto/exploding-kittens/", text=challenge_html),
        ):
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=fake_browser_fetcher,
            )

        discover_product_urls.assert_called_once_with(
            "https://example.mx/",
            browser_fetcher=fake_browser_fetcher,
            browser_fallback_enabled=True,
            limit=None,
            request_headers_provider=None,
            trace_logger=ANY,
            cancellation_token=None,
            platform="",
        )
        self.assertEqual(browser_fetched_urls, ["https://example.mx/producto/exploding-kittens/"])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Exploding Kittens")
        self.assertEqual(records[0].price, "499.00")

    def test_real_browser_detail_retry_paces_each_navigation_but_not_sitemap(self):
        store_url = "https://example.mx/"
        sitemap_url = f"{store_url}sitemap.xml"
        product_url = "https://example.mx/products/catan"
        challenge_html = (
            "<html><head><title>One moment</title></head>"
            "<body><script>window.location.reload()</script></body></html>"
        )
        detail_html = (
            '<script type="application/ld+json">'
            '{"@type":"Product","name":"Catan"}'
            "</script>"
        )
        sitemap_text = f"<urlset><url><loc>{product_url}</loc></url></urlset>"
        sitemap_page = RetryBrowserPage(
            RetryBrowserResponse(sitemap_url, sitemap_text, content_type="application/xml"),
            [sitemap_text],
        )
        detail_page = RetryBrowserPage(
            RetryBrowserResponse(product_url, detail_html),
            [challenge_html, challenge_html, detail_html],
        )
        browser_fetcher = BrowserTextFetcher()
        browser_fetcher._context = RetryBrowserContext([sitemap_page, detail_page])
        callback = Mock()

        def discover_from_sitemap(_store_url, *, browser_fetcher, **_kwargs):
            fetched_sitemap = browser_fetcher(sitemap_url)
            self.assertEqual(fetched_sitemap.text, sitemap_text)
            return [product_url]

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            side_effect=discover_from_sitemap,
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=challenge_html),
        ), patch(
            "ludora.browser_fetch.wait_for_discovery_delay",
        ):
            records = crawl_store_product_details(
                store_url,
                12,
                FakeRepository(),
                browser_sitemap_fetch_enabled=True,
                browser_fetcher=browser_fetcher.fetch,
                before_product_request=callback,
            )

        self.assertEqual(len(records), 1)
        self.assertEqual(sitemap_page.goto_count, 1)
        self.assertEqual(detail_page.goto_count, 3)
        self.assertEqual(callback.call_args_list, [call(product_url)] * 4)

    def test_real_browser_detail_retry_stops_before_next_navigation_when_cancelled(self):
        product_url = "https://example.mx/products/catan"
        challenge_html = (
            "<html><head><title>One moment</title></head>"
            "<body><script>window.location.reload()</script></body></html>"
        )
        detail_html = (
            '<script type="application/ld+json">'
            '{"@type":"Product","name":"Catan"}'
            "</script>"
        )
        cancellation_token = CancellationToken()
        detail_page = RetryBrowserPage(
            RetryBrowserResponse(product_url, detail_html),
            [challenge_html, challenge_html, detail_html],
            on_first_content=cancellation_token.cancel,
        )
        browser_fetcher = BrowserTextFetcher()
        browser_fetcher._context = RetryBrowserContext([detail_page])

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=challenge_html),
        ):
            with self.assertRaises(OperationCancelled):
                crawl_store_product_details(
                    "https://example.mx/",
                    12,
                    FakeRepository(),
                    browser_fetch_enabled=True,
                    browser_fetcher=browser_fetcher.fetch,
                    cancellation_token=cancellation_token,
                )

        self.assertEqual(detail_page.goto_count, 1)

    def test_crawl_store_product_details_uses_browser_when_static_detail_does_not_match_listing(self):
        static_html = """
        <html>
          <head>
            <title>7-Die Set Opaque Light Blue/white Chessex 25416</title>
            <meta name="description" content="Los dados opacos Chessex.">
          </head>
          <body>
            <h1>This website uses cookies.</h1>
          </body>
        </html>
        """
        rendered_html = """
        <html>
          <body>
            <h1>Catan</h1>
            <p>$850.00 MXN</p>
            <p>Almost Gone!</p>
            <p>Idioma: Espanol</p>
            <p>Jugadores: 3-4</p>
            <p>Duracion: 75 minutos</p>
            <p>Edad: 10+</p>
            <p>Editorial: Devir / Kosmos</p>
            <p>Un juego de mesa de comercio y desarrollo.</p>
          </body>
        </html>
        """
        product_url = "https://example.mx/tienda/ols/products/catan"
        repository = FakeRepository()
        browser_fetched_urls = []

        def fake_browser_fetcher(url):
            browser_fetched_urls.append(url)
            return FetchResult(url=url, text=rendered_html)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=static_html),
        ):
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=fake_browser_fetcher,
            )

        self.assertEqual(browser_fetched_urls, [product_url])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Catan")
        self.assertEqual(records[0].price, "850.00")
        self.assertEqual(records[0].min_players, 3)
        self.assertEqual(records[0].max_players, 4)
        self.assertTrue(records[0].is_boardgame)

    def test_crawl_store_product_details_uses_custom_item_classifier(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "description": "Juego de mesa para 3 a 4 jugadores."
        }
        </script>
        """
        repository = FakeRepository()
        classified_titles = []

        def classify_with_ai(record):
            classified_titles.append(record.title)
            record.is_boardgame = False
            record.is_boardgame_confirmed = False
            record.category_confidence = 0.22
            record.classification_reasons = ["AI classifier: the payload is not a standalone board game."]
            return record

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ):
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                item_classifier=classify_with_ai,
            )

        self.assertEqual(classified_titles, ["Catan"])
        self.assertEqual(len(records), 1)
        self.assertFalse(records[0].is_boardgame)
        self.assertEqual(records[0].category_confidence, 0.22)
        self.assertEqual(repository.item_records[0].classification_reasons[0], "AI classifier: the payload is not a standalone board game.")

    def test_crawl_store_product_details_propagates_classifier_errors(self):
        detail_html = """
        <script type="application/ld+json">
        {"@type": "Product", "name": "Catan"}
        </script>
        """
        repository = FakeRepository()

        def fail_classifier(record):
            raise RuntimeError("AI item classifier request failed: unavailable")

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ):
            with self.assertRaisesRegex(RuntimeError, "AI item classifier request failed"):
                crawl_store_product_details(
                    "https://example.mx/",
                    12,
                    repository,
                    item_classifier=fail_classifier,
                )

        self.assertEqual(repository.item_records, [])

    def test_crawl_store_product_details_raises_when_detail_fetch_fails(self):
        repository = FakeRepository()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=None,
        ):
            with self.assertRaisesRegex(RuntimeError, "Failed to fetch product detail page: https://example.mx/products/catan"):
                crawl_store_product_details("https://example.mx/", 12, repository)

        self.assertEqual(repository.item_records, [])

    def test_crawl_store_product_details_skips_browser_timeout_and_processes_later_candidate(self):
        timed_out_url = "https://example.mx/products/not-alone"
        valid_url = "https://example.mx/products/catan"
        valid_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository(
            ItemCandidateUpsertResult(
                candidate_id=701,
                listing_status="PENDING",
                item_id=None,
                should_process=True,
            )
        )
        processor = FakeItemProcessor()
        trace = FakeTraceLogger()

        class TimeoutBrowserFetcher:
            def __init__(self):
                self.last_failure = None
                self.fetched_urls = []

            def fetch(self, url):
                self.fetched_urls.append(url)
                self.last_failure = {
                    "error": "Page.goto: Timeout 30000ms exceeded.",
                    "error_type": "TimeoutError",
                    "final_url": "about:blank",
                    "timeout_ms": 30_000,
                    "url": url,
                }
                return None

        browser_fetcher = TimeoutBrowserFetcher()

        def fetch_detail(url, **_kwargs):
            if url == timed_out_url:
                return None
            return FetchResult(url=url, text=valid_html)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[timed_out_url, valid_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=fetch_detail,
        ):
            try:
                records = crawl_store_product_details(
                    "https://example.mx/",
                    12,
                    repository,
                    browser_fetch_enabled=True,
                    browser_fetcher=browser_fetcher.fetch,
                    item_processor=processor,
                    trace_logger=trace,
                )
            except RuntimeError as exc:
                self.fail(f"Transient browser timeout aborted discovery: {exc}")

        self.assertEqual([record.source_url for record in records], [valid_url])
        self.assertEqual([record.source_url for record in repository.item_records], [valid_url])
        self.assertEqual(
            [(candidate_id, record.source_url) for candidate_id, record in processor.processed],
            [(701, valid_url)],
        )
        self.assertEqual(browser_fetcher.fetched_urls, [timed_out_url])
        self.assertEqual(
            [
                fields
                for event, fields in trace.events
                if event == "inventory.candidate.detail_fetch.skipped_transient"
            ],
            [
                {
                    "error": (
                        "Failed to fetch product detail page: "
                        f"{timed_out_url}; browser fallback TimeoutError: "
                        "Page.goto: Timeout 30000ms exceeded."
                    ),
                    "error_type": "TimeoutError",
                    "source_url": timed_out_url,
                    "store_id": 12,
                }
            ],
        )

    def test_crawl_skips_browser_connection_error_and_processes_next_product(self):
        failed_url = "https://example.mx/products/reset"
        valid_url = "https://example.mx/products/catan"
        valid_html = '<script type="application/ld+json">{"@type":"Product","name":"Catan","offers":{"price":"899","priceCurrency":"MXN"}}</script>'
        repository = FakeRepository(ItemCandidateUpsertResult(
            candidate_id=701, listing_status="PENDING", item_id=None, should_process=False,
        ))
        trace = FakeTraceLogger()

        class ErrorBrowserFetcher:
            last_failure = None

            def fetch(self, url):
                self.last_failure = {"error": "net::ERR_CONNECTION_RESET", "error_type": "Error", "url": url}
                return None

        browser = ErrorBrowserFetcher()

        def static_fetch(url, **_kwargs):
            return None if url == failed_url else FetchResult(url=url, text=valid_html)

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps",
                   return_value=[failed_url, valid_url]), patch(
            "ludora.product_crawler.fetch_html", side_effect=static_fetch,
        ):
            records = crawl_store_product_details(
                "https://example.mx/", 12, repository, browser_fetch_enabled=True,
                browser_fetcher=browser.fetch, trace_logger=trace,
            )

        self.assertEqual([record.source_url for record in records], [valid_url])
        skipped = [fields for event, fields in trace.events
                   if event == "inventory.candidate.detail_fetch.skipped_transient"]
        self.assertEqual(len(skipped), 1)
        self.assertEqual(skipped[0]["error_type"], "Error")

    def test_crawl_store_product_details_retries_transient_http_status_and_honors_retry_after(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository()
        trace = FakeTraceLogger()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[
                FetchResult(
                    url=product_url,
                    text="",
                    status_code=503,
                    retry_after_seconds=179.0,
                ),
                FetchResult(url=product_url, text=detail_html),
            ],
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                trace_logger=trace,
            )

        self.assertEqual(len(records), 1)
        self.assertEqual(fetch_html.call_count, 2)
        wait_for_retry.assert_called_once_with(179.0, None)
        http_error_events = [fields for event, fields in trace.events if event == "inventory.candidate.detail_fetch.http_error"]
        self.assertEqual(
            http_error_events,
            [
                {
                    "attempt": 1,
                    "fetch_method": "static",
                    "max_attempts": 3,
                    "retry_after_seconds": 179.0,
                    "retry_in_seconds": 179.0,
                    "source_url": product_url,
                    "status_code": 503,
                    "will_retry": True,
                }
            ],
        )

    def test_crawl_skips_hard_browser_timeout_and_processes_later_product(self):
        from ludora.supervised_browser import BrowserFetchTimeout

        failed_url = "https://example.mx/products/stalled"
        valid_url = "https://example.mx/products/catan"
        valid_html = '<script type="application/ld+json">{"@type":"Product","name":"Catan","offers":{"price":"899","priceCurrency":"MXN"}}</script>'
        repository = FakeRepository(ItemCandidateUpsertResult(
            candidate_id=702, listing_status="PENDING", item_id=None, should_process=False,
        ))
        trace = FakeTraceLogger()

        def fetched(url, **_kwargs):
            return FetchResult(url=url, text=valid_html)

        original = _fetch_detail_candidate

        def fetch_candidate(*args, **kwargs):
            if kwargs["listing_candidate"].source_url == failed_url:
                raise BrowserFetchTimeout("two supervised attempts timed out")
            return original(*args, **kwargs)

        with patch("ludora.product_crawler.discover_product_urls_from_sitemaps",
                   return_value=[failed_url, valid_url]), patch(
            "ludora.product_crawler.fetch_html", side_effect=fetched,
        ), patch("ludora.product_crawler._fetch_detail_candidate", side_effect=fetch_candidate):
            records = crawl_store_product_details("https://example.mx/", 12, repository,
                                                  trace_logger=trace)

        self.assertEqual([record.source_url for record in records], [valid_url])
        skipped = [fields for event, fields in trace.events
                   if event == "inventory.candidate.detail_fetch.skipped_transient"]
        self.assertEqual(len(skipped), 1)
        self.assertEqual(skipped[0]["source_url"], failed_url)

    def test_crawl_store_product_details_skips_transient_http_status_and_processes_later_candidate(self):
        unavailable_url = "https://example.mx/products/unavailable"
        valid_url = "https://example.mx/products/catan"
        valid_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository(
            ItemCandidateUpsertResult(
                candidate_id=702,
                listing_status="PENDING",
                item_id=None,
                should_process=True,
            )
        )
        processor = FakeItemProcessor()
        trace = FakeTraceLogger()
        unavailable = FetchResult(url=unavailable_url, text="", status_code=503, retry_after_seconds=0.0)

        def fetch_detail(url, **_kwargs):
            if url == unavailable_url:
                return unavailable
            return FetchResult(url=url, text=valid_html)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[unavailable_url, valid_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=fetch_detail,
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            try:
                records = crawl_store_product_details(
                    "https://example.mx/",
                    12,
                    repository,
                    item_processor=processor,
                    trace_logger=trace,
                )
            except RuntimeError as exc:
                self.fail(f"Transient HTTP failure aborted discovery: {exc}")

        self.assertEqual(fetch_html.call_count, 4)
        self.assertEqual(wait_for_retry.call_count, 2)
        http_error_events = [fields for event, fields in trace.events if event == "inventory.candidate.detail_fetch.http_error"]
        self.assertEqual([event["status_code"] for event in http_error_events], [503, 503, 503])
        self.assertEqual([event["will_retry"] for event in http_error_events], [True, True, False])
        self.assertEqual([record.source_url for record in records], [valid_url])
        self.assertEqual([record.source_url for record in repository.item_records], [valid_url])
        self.assertEqual(
            [(candidate_id, record.source_url) for candidate_id, record in processor.processed],
            [(702, valid_url)],
        )
        self.assertEqual(
            [
                fields
                for event, fields in trace.events
                if event == "inventory.candidate.detail_fetch.skipped_transient"
            ],
            [
                {
                    "error": f"Failed to fetch product detail page: {unavailable_url} (HTTP 503)",
                    "error_type": "TransientProductFetchError",
                    "retry_after_seconds": 0.0,
                    "source_url": unavailable_url,
                    "status_code": 503,
                    "store_id": 12,
                }
            ],
        )

    def test_crawl_store_product_details_skips_removed_candidate_and_continues(self):
        removed_url = "https://example.mx/products/removed"
        valid_url = "https://example.mx/products/catan"
        detail_html = """
        <script type="application/ld+json">
        {"@type": "Product", "name": "Catan"}
        </script>
        """

        for status_code in (404, 410):
            with self.subTest(status_code=status_code):
                repository = FakeRepository()
                trace = FakeTraceLogger()

                def fetch_detail(url, **_kwargs):
                    if url == removed_url:
                        return FetchResult(url=url, text="", status_code=status_code)
                    return FetchResult(url=url, text=detail_html)

                with patch(
                    "ludora.product_crawler.discover_product_urls_from_sitemaps",
                    return_value=[removed_url, valid_url],
                ), patch(
                    "ludora.product_crawler.fetch_html",
                    side_effect=fetch_detail,
                ) as fetch_html:
                    records = crawl_store_product_details(
                        "https://example.mx/",
                        12,
                        repository,
                        trace_logger=trace,
                    )

                self.assertEqual(fetch_html.call_count, 2)
                self.assertEqual([record.title for record in records], ["Catan"])
                self.assertEqual([record.title for record in repository.item_records], ["Catan"])
                skipped_events = [
                    fields
                    for event, fields in trace.events
                    if event == "inventory.candidate.detail_fetch.skipped_removed"
                ]
                self.assertEqual(len(skipped_events), 1)
                self.assertEqual(skipped_events[0]["source_url"], removed_url)
                self.assertEqual(skipped_events[0]["status_code"], status_code)
                self.assertEqual(skipped_events[0]["reason"], f"http_{status_code}")

    def test_crawl_store_product_details_skips_soft_404_before_json_ld_extraction(self):
        removed_url = "https://imperio.example/producto/kinfire-chronicles-nights-fall/"
        valid_url = "https://imperio.example/producto/catan/"
        soft_404_html = """
        <html>
          <body>
            <h1>Error - 404</h1>
            <script type="application/ld+json">
            {
              "@type": "Product",
              "name": "Kinfire Chronicles: Night's Fall",
              "offers": {"price": "1499.00", "priceCurrency": "MXN"}
            }
            </script>
            <script type="application/ld+json">
            {"@type": "Product", "name": "Heat: Pedal to the Metal"}
            </script>
          </body>
        </html>
        """
        valid_html = """
        <script type="application/ld+json">
        {"@type": "Product", "name": "Catan"}
        </script>
        """
        repository = FakeRepository()
        trace = FakeTraceLogger()

        def fetch_detail(url, **_kwargs):
            if url == removed_url:
                return FetchResult(url=url, text=soft_404_html, status_code=200)
            return FetchResult(url=url, text=valid_html, status_code=200)

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[removed_url, valid_url],
        ), patch("ludora.product_crawler.fetch_html", side_effect=fetch_detail):
            records = crawl_store_product_details(
                "https://imperio.example/",
                12,
                repository,
                trace_logger=trace,
            )

        self.assertEqual([record.source_url for record in records], [valid_url])
        self.assertEqual([record.source_url for record in repository.item_records], [valid_url])
        skipped_events = [
            fields
            for event, fields in trace.events
            if event == "inventory.candidate.detail_fetch.skipped_removed"
        ]
        self.assertEqual(len(skipped_events), 1)
        self.assertEqual(skipped_events[0]["source_url"], removed_url)
        self.assertEqual(skipped_events[0]["status_code"], 200)
        self.assertEqual(skipped_events[0]["reason"], "soft_404")

    def test_fetch_detail_candidate_rejects_browser_soft_404_before_json_ld_extraction(self):
        product_url = "https://imperio.example/producto/kinfire-chronicles-nights-fall/"
        final_url = "https://imperio.example/error-404/"
        listing_candidate = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url=product_url,
            title="Kinfire Chronicles Night's Fall",
        )
        challenge_html = (
            "<html><head><title>One moment</title></head>"
            "<body><script>window.location.reload()</script></body></html>"
        )
        soft_404_html = """
        <html>
          <body>
            <h1>Error - 404</h1>
            <script type="application/ld+json">
            {"@type": "Product", "name": "Kinfire Chronicles: Night's Fall"}
            </script>
            <script type="application/ld+json">
            {"@type": "Product", "name": "Heat: Pedal to the Metal"}
            </script>
          </body>
        </html>
        """
        trace = FakeTraceLogger()

        def reject_extraction(*_args):
            self.fail("Soft-404 browser HTML reached product detail extraction")

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=challenge_html, status_code=200),
        ):
            with self.assertRaises(ProductDetailRejectedError):
                _fetch_detail_candidate(
                    listing_candidate=listing_candidate,
                    source_listing_url="https://imperio.example/sitemap.xml",
                    browser_fetcher=lambda _url: FetchResult(url=final_url, text=soft_404_html, status_code=200),
                    item_detail_extractor=reject_extraction,
                    trace_logger=trace,
                )

        skipped_events = [
            fields
            for event, fields in trace.events
            if event == "inventory.candidate.detail_fetch.skipped_removed"
        ]
        self.assertEqual(len(skipped_events), 1)
        self.assertEqual(skipped_events[0]["source_url"], product_url)
        self.assertEqual(skipped_events[0].get("final_url"), "https://imperio.example/error-404/")
        self.assertEqual(skipped_events[0]["status_code"], 200)
        self.assertEqual(skipped_events[0]["reason"], "soft_404")

    def test_crawl_store_product_details_skips_sitemap_candidate_when_parsed_detail_is_rejected(self):
        cookie_html = """
        <html>
          <head>
            <title>7-Die Set Opaque Light Blue/white Chessex 25416</title>
            <meta name="description" content="Los dados opacos Chessex.">
          </head>
          <body>
            <h1>This website uses cookies.</h1>
          </body>
        </html>
        """
        product_url = "https://example.mx/tienda/ols/products/the-resistance-avalon"
        repository = FakeRepository()
        trace = FakeTraceLogger()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=product_url, text=cookie_html),
        ):
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=lambda url: FetchResult(url=url, text=cookie_html),
                trace_logger=trace,
            )

        self.assertEqual(records, [])
        self.assertEqual(repository.item_records, [])
        rejected_events = [
            fields for event, fields in trace.events if event == "inventory.candidate.detail_fetch.rejected"
        ]
        self.assertEqual(len(rejected_events), 1)
        self.assertEqual(rejected_events[0]["listing_title"], "the resistance avalon")
        self.assertEqual(rejected_events[0]["source_url"], product_url)

    def test_crawl_store_product_details_processes_new_candidates_after_upsert(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "description": "Juego de mesa para 3 a 4 jugadores.",
          "offers": {"price": "899.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        repository = FakeRepository(
            ItemCandidateUpsertResult(candidate_id=101, listing_status="PENDING", item_id=None, should_process=True)
        )
        processor = FakeItemProcessor()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ):
            crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                item_processor=processor,
            )

        self.assertEqual(len(processor.processed), 1)
        self.assertEqual(processor.processed[0][0], 101)
        self.assertEqual(processor.processed[0][1].title, "Catan")

    def test_crawl_store_product_details_skips_processing_when_upsert_says_not_to_process(self):
        detail_html = """
        <script type="application/ld+json">
        {"@type": "Product", "name": "Catan"}
        </script>
        """
        repository = FakeRepository(
            ItemCandidateUpsertResult(candidate_id=102, listing_status="PENDING", item_id=None, should_process=False)
        )
        processor = FakeItemProcessor()

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=["https://example.mx/products/catan"],
        ), patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ):
            crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
                item_processor=processor,
            )

        self.assertEqual(processor.processed, [])

    def test_crawl_store_product_details_skips_existing_product_urls_before_fetch(self):
        product_url = "https://example.mx/products/catan"
        repository = FakeRepository(existing_urls={(12, product_url)})

        with patch(
            "ludora.product_crawler.discover_product_urls_from_sitemaps",
            return_value=[product_url],
        ), patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=product_url, text='<script type="application/ld+json">{"@type":"Product","name":"Catan"}</script>')) as fetch_html:
            records = crawl_store_product_details(
                "https://example.mx/",
                12,
                repository,
            )

        fetch_html.assert_not_called()
        self.assertEqual(records, [])
        self.assertEqual(repository.item_records, [])
        self.assertEqual(repository.exists_checks, [(12, product_url)])

    def test_update_confirmed_store_item_details_refreshes_confirmed_rows_with_price_availability_update(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan Nueva Edicion",
          "description": "Juego de mesa para 3 a 4 jugadores.",
          "image": "https://cdn.example.mx/catan-current.webp",
          "offers": {"price": "799.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            image_url="https://cdn.example.mx/catan-old.webp",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
            category_confidence=0.91,
            classification_reasons=["previously confirmed"],
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ) as fetch_html:
            records = update_confirmed_store_item_details(repository, limit=25)

        fetch_html.assert_called_once_with(
            "https://example.mx/products/catan",
            headers=None,
            include_http_error_status=True,
        )
        self.assertEqual(repository.confirmed_items_limit, 25)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Catan Nueva Edicion")
        self.assertEqual(records[0].original_title, "Catan Nueva Edicion")
        self.assertEqual(records[0].price, "799.00")
        self.assertEqual(records[0].image_url, "https://cdn.example.mx/catan-current.webp")
        self.assertEqual(len(repository.price_availability_update_calls), 1)
        self.assertEqual(repository.price_availability_update_calls[0][0], existing_record)
        self.assertTrue(repository.price_availability_update_calls[0][2])
        self.assertEqual(repository.item_records[0].item_id, 77)
        self.assertEqual(repository.item_records[0].listing_status, "LISTED")
        self.assertTrue(repository.item_records[0].is_boardgame)
        self.assertTrue(repository.item_records[0].is_boardgame_confirmed)
        self.assertEqual(repository.item_records[0].category_confidence, 0.91)
        self.assertEqual(repository.item_records[0].classification_reasons, ["previously confirmed"])
        self.assertEqual(repository.update_change_log_calls, [])

    def test_godaddy_refresh_retries_valid_static_product_without_stock_controls(self):
        url = "https://avalonstore.com.mx/tienda/ols/products/flip-7-liquid-death"
        existing = DiscoveryItemCandidateRecord(
            store_id=5, source_url=url, title="Flip 7 Liquid Death", availability="unknown",
        )
        static_html = '<h1>Flip 7 Liquid Death</h1><p>$189.00 MXN</p>'
        rendered_html = static_html + '<button data-aid="ADD_TO_CART" state="default">Add to Cart</button>'
        browser_fetcher = Mock(return_value=FetchResult(url=url, text=rendered_html))
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=url, text=static_html)):
            refreshed = refresh_confirmed_store_item_candidate(
                existing, platform="godaddy_website_builder", browser_fetcher=browser_fetcher,
            )
        browser_fetcher.assert_called_once_with(url)
        self.assertEqual(refreshed.price, "189.00")
        self.assertEqual(refreshed.availability, "available")
        self.assertEqual(refreshed.availability_source, "godaddy_product_stock")

    def test_godaddy_refresh_does_not_retry_when_static_stock_is_known(self):
        url = "https://example.mx/ols/products/flip-7"
        existing = DiscoveryItemCandidateRecord(store_id=5, source_url=url, title="Flip 7")
        html = '<h1>Flip 7</h1><p>$189.00</p><p data-aid="OUT_OF_STOCK">Out of Stock</p>'
        browser_fetcher = Mock()
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url=url, text=html)):
            refreshed = refresh_confirmed_store_item_candidate(
                existing, platform="godaddy_website_builder", browser_fetcher=browser_fetcher,
            )
        browser_fetcher.assert_not_called()
        self.assertEqual(refreshed.availability, "out_of_stock")

    def test_refresh_demon_item_uses_browser_headers_and_product_microdata(self):
        existing = DiscoveryItemCandidateRecord(
            store_id=20,
            source_url="https://demonjuegosdemesa.com/Dog-Park/",
            source_listing_url="https://demonjuegosdemesa.com/?scpp=100&spage=1",
            title="Dog Park",
            image_url="https://cdn.example.mx/dog-park-existing.webp",
            store_sku="6379021812874",
            is_boardgame=True,
            is_boardgame_confirmed=True,
            listing_status="LISTED",
        )
        page_html = """
        <html><body>
          <h2>WhatsApp al 5568041896</h2>
          <div itemtype="https://schema.org/Product" itemscope>
            <meta itemprop="name" content="Dog Park" />
            <meta itemprop="sku" content="6379021812874" />
            <div itemprop="offers" itemtype="https://schema.org/Offer" itemscope>
              <meta itemprop="priceCurrency" content="MXN" />
              <meta itemprop="price" content="980" />
              <link itemprop="availability" href="https://schema.org/InStock" />
            </div>
          </div>
        </body></html>
        """

        def fetcher(url, **kwargs):
            self.assertIn("Mozilla/5.0", kwargs["headers"]["User-Agent"])
            return FetchResult(url=url, text=page_html)

        with patch("ludora.product_crawler.fetch_html", side_effect=fetcher):
            refreshed = refresh_confirmed_store_item_candidate(existing, platform="custom")

        self.assertEqual(refreshed.title, "Dog Park")
        self.assertEqual(refreshed.store_sku, "6379021812874")
        self.assertEqual(refreshed.price, "980.00")
        self.assertEqual(refreshed.availability, "available")
        self.assertEqual(refreshed.image_url, "https://cdn.example.mx/dog-park-existing.webp")

    def test_update_confirmed_store_item_details_rejects_conflicting_store_sku(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "sku": "WRONG-SKU",
          "offers": {"price": "799.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            store_sku="CATAN-ES",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=existing_record.source_url, text=detail_html),
        ):
            with self.assertRaisesRegex(ProductDetailRejectedError, "store_sku_mismatch"):
                update_confirmed_store_item_details(repository)

        self.assertEqual(repository.price_availability_update_calls, [])
        self.assertEqual(repository.update_change_log_calls, [])
        self.assertEqual(repository.item_records, [])

    def test_continuous_refresh_hands_off_redirect_before_original_sku_validation(self):
        final_url = "https://example.mx/product/catan"
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan",
          "sku": "WRONG-SKU",
          "offers": {"price": "799.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            store_item_id=501,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            store_sku="CATAN-ES",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        final_urls = []

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=final_url, text=detail_html),
        ) as fetch_html:
            with self.assertRaises(ProductDetailRedirect) as redirect:
                refresh_confirmed_store_item_candidate(
                    existing_record,
                    platform="custom",
                    on_successful_page_fetch=final_urls.append,
                )

        fetch_html.assert_called_once()
        self.assertEqual(redirect.exception.fetched.url, final_url)
        self.assertEqual(redirect.exception.fetched.text, detail_html)
        self.assertEqual(existing_record.item_id, 77)
        self.assertEqual(final_urls, [])

    def test_continuous_refresh_does_not_report_unsuccessful_static_or_browser_fetches(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            store_item_id=501,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        final_url = "https://example.mx/product/catan"
        cases = (
            (
                "static",
                FetchResult(url=final_url, text="", status_code=404),
                None,
                "HTTP 404",
            ),
            (
                "browser",
                None,
                Mock(return_value=FetchResult(url=final_url, text="", status_code=410)),
                "HTTP 410",
            ),
        )

        for fetch_method, static_result, browser_fetcher, expected_error in cases:
            with self.subTest(fetch_method=fetch_method):
                final_urls = []
                with patch("ludora.product_crawler.fetch_html", return_value=static_result):
                    with self.assertRaisesRegex(ProductPageRemovedError, expected_error):
                        refresh_confirmed_store_item_candidate(
                            existing_record,
                            platform="custom",
                            browser_fetcher=browser_fetcher,
                            on_successful_page_fetch=final_urls.append,
                        )

                self.assertEqual(final_urls, [])

    def test_update_confirmed_amazon_item_uses_amazon_detail_parser(self):
        product_html = """
        <html><body>
          <span id="productTitle">Catan - Juego de Mesa</span>
          <span class="a-offscreen">$799.00</span>
          <div id="availability">Disponible</div>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <input id="buy-now-button" type="submit" value="Comprar ahora">
          <table><tr><th>ASIN</th><td>B0TEST1234</td></tr></table>
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://www.amazon.com.mx/dp/B0TEST1234",
            source_listing_url="https://www.amazon.com.mx/stores/page/store-id/search?terms=jue",
            title="Catan",
            original_title="Catan - Juego de Mesa",
            item_id=77,
            listing_status="LISTED",
            price_source="amazon_detail",
            availability_source="amazon_detail",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record], store_platforms={12: "amazon"})

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=existing_record.source_url, text=product_html),
        ), patch("ludora.product_crawler.extract_product_detail_candidate") as generic_parser:
            records = update_confirmed_store_item_details(repository, job_id=99, run_id="run-amazon")

        generic_parser.assert_not_called()
        self.assertEqual(repository.discovery_source_store_ids, None)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].price, "799.00")
        self.assertEqual(records[0].price_source, "amazon_detail")
        self.assertEqual(records[0].availability, "available")
        self.assertEqual(records[0].availability_source, "amazon_detail")
        self.assertEqual(records[0].original_title, "Catan - Juego de Mesa")
        self.assertEqual(records[0].title, "Catan")
        self.assertEqual(len(repository.update_change_log_calls), 1)
        self.assertTrue(repository.update_change_log_calls[0][4])

    def test_update_confirmed_amazon_item_marks_missing_direct_buy_option_out_of_stock(self):
        product_html = """
        <html><body>
          <span id="productTitle">Asmodee Survive The Island Monster Pack</span>
          <div id="availability"><div id="all-offers-display"></div></div>
          <div id="recommendations"><span class="a-offscreen">$635.11</span></div>
          <table><tr><th>ASIN</th><td>B0DQVHVBX6</td></tr></table>
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=57,
            store_id=12,
            source_url="https://www.amazon.com.mx/dp/B0DQVHVBX6",
            source_listing_url="https://www.amazon.com.mx/stores/page/store-id/search?terms=jue",
            title="Survive The Island Monster Pack",
            original_title="Asmodee Survive The Island Monster Pack",
            raw_price="$199.00",
            price="199.00",
            price_source="amazon_detail",
            availability="available",
            availability_source="amazon_detail",
            item_id=78,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record], store_platforms={12: "amazon_brand"})

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=existing_record.source_url, text=product_html),
        ):
            records = update_confirmed_store_item_details(repository, job_id=100, run_id="run-amazon-out")

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].availability, "out_of_stock")
        self.assertEqual(records[0].availability_source, "amazon_detail")
        self.assertEqual(records[0].raw_price, "")
        self.assertEqual(records[0].price, "")
        self.assertEqual(records[0].price_source, "none")
        self.assertEqual(len(repository.update_change_log_calls), 1)
        self.assertTrue(repository.update_change_log_calls[0][4])

    def test_update_confirmed_amazon_item_retries_generic_shell_with_browser(self):
        source_url = "https://www.amazon.com.mx/dp/B0GZ4XV2KH"
        generic_shell_html = """
        <html><head><title>Amazon.com.mx</title></head><body>
          B0GZ4XV2KH
          Haz clic en el boton de abajo para continuar comprando
        </body></html>
        """
        rendered_product_html = """
        <html><body>
          <span id="productTitle">Copa Casas Harry Potter + Alohomora</span>
          <span class="a-offscreen">$380.39</span>
          <div id="availability">Disponible</div>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <div>ASIN: B0GZ4XV2KH</div>
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=15644,
            store_id=12,
            source_url=source_url,
            title="Copa Casas Harry Potter + Alohomora",
            original_title="Copa Casas Harry Potter + Alohomora",
            raw_price="$380.39",
            price="380.39",
            price_source="amazon_detail",
            availability="available",
            availability_source="amazon_detail",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record], store_platforms={12: "amazon"})
        browser_fetches = []

        def browser_fetch(url):
            browser_fetches.append(url)
            return FetchResult(url=url, text=rendered_product_html)

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=source_url, text=generic_shell_html),
        ):
            records = update_confirmed_store_item_details(
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=browser_fetch,
                job_id=101,
                run_id="run-amazon-shell",
            )

        self.assertEqual(browser_fetches, [source_url])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].availability, "available")
        self.assertEqual(records[0].price, "380.39")
        self.assertEqual(records[0].price_source, "amazon_detail")
        self.assertEqual(len(repository.update_change_log_calls), 1)
        self.assertTrue(repository.update_change_log_calls[0][4])

    def test_continuous_amazon_refresh_prefers_two_browser_attempts_after_one_static_failure(self):
        source_url = "https://www.amazon.com.mx/dp/B0D36CJG5N"
        generic_shell_html = """
        <html><head><title>Amazon.com.mx</title></head><body></body></html>
        """
        product_html = """
        <html><head><title>Mi Villano Favorito 4</title></head><body>
          <span id="productTitle">Mi Villano Favorito 4</span>
          <span class="a-offscreen">$399.00</span>
          <div id="availability">Disponible</div>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <div>ASIN: B0D36CJG5N</div>
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=15694,
            store_id=12,
            source_url=source_url,
            title="Mi Villano Favorito 4",
            original_title="Mi Villano Favorito 4",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )

        class BrowserFetcher:
            def __init__(self):
                self.fetches = []
                self.reset_count = 0

            def fetch(self, url):
                self.fetches.append(url)
                html = generic_shell_html if len(self.fetches) == 1 else product_html
                return FetchResult(url=url, text=html)

            def reset_context(self):
                self.reset_count += 1

        browser = BrowserFetcher()
        trace = FakeTraceLogger()
        requests = []
        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=source_url, text="", status_code=500),
        ) as fetch_html:
            refreshed = refresh_confirmed_store_item_candidate(
                existing_record,
                platform="amazon",
                browser_fetcher=browser.fetch,
                before_request=requests.append,
                trace_logger=trace,
            )

        fetch_html.assert_called_once()
        self.assertEqual(browser.fetches, [source_url, source_url])
        self.assertEqual(browser.reset_count, 1)
        self.assertEqual(requests, [source_url, source_url, source_url])
        self.assertEqual(refreshed.price, "399.00")
        invalid = next(fields for event, fields in trace.events if event == "item_update.item.browser_fetch.invalid")
        self.assertEqual(invalid["reason"], "missing_product_title")
        self.assertTrue(invalid["will_retry"])
        self.assertIn("item_update.item.browser_fetch.context_reset.completed", [event for event, _ in trace.events])

    def test_continuous_amazon_refresh_error_includes_browser_page_diagnostics(self):
        source_url = "https://www.amazon.com.mx/dp/B0D36CJG5N"
        generic_shell_html = """
        <html><head><title>Amazon.com.mx</title></head><body></body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=15694,
            store_id=12,
            source_url=source_url,
            title="Mi Villano Favorito 4",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )

        class BrowserFetcher:
            def __init__(self):
                self.fetches = []
                self.reset_count = 0

            def fetch(self, url):
                self.fetches.append(url)
                return FetchResult(url=url, text=generic_shell_html)

            def reset_context(self):
                self.reset_count += 1

        browser = BrowserFetcher()
        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=source_url, text="", status_code=500),
        ) as fetch_html:
            with self.assertRaisesRegex(
                TransientProductFetchError,
                r"HTTP 500.*browser fallback missing_product_title.*status=200.*page_title=Amazon.com.mx",
            ):
                refresh_confirmed_store_item_candidate(
                    existing_record,
                    platform="amazon_brand",
                    browser_fetcher=browser.fetch,
                )

        fetch_html.assert_called_once()
        self.assertEqual(browser.fetches, [source_url, source_url])
        self.assertEqual(browser.reset_count, 1)

    def test_update_changed_amazon_original_title_uses_transformer_for_same_asin(self):
        source_url = "https://www.amazon.com.mx/dp/B08LRDKF6V"
        product_html = """
        <html><body>
          <span id="productTitle">Asmodee Giocattolo</span>
          <span class="a-offscreen">$599.00</span>
          <div id="availability">Disponible</div>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <div>ASIN: B08LRDKF6V</div>
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=15032,
            store_id=12,
            source_url=source_url,
            title="Timeline",
            original_title="Timeline",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record], store_platforms={12: "amazon"})
        extracted_titles = []

        def transform_title(record):
            extracted_titles.append(record.title)
            return "Timeline"

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=source_url, text=product_html),
        ):
            records = update_confirmed_store_item_details(
                repository,
                job_id=102,
                run_id="run-amazon-title-change",
                item_title_extractor=transform_title,
            )

        self.assertEqual(extracted_titles, ["Asmodee Giocattolo"])
        self.assertEqual(records[0].original_title, "Asmodee Giocattolo")
        self.assertEqual(records[0].title, "Timeline")
        self.assertTrue(repository.update_change_log_calls[0][4])

    def test_update_confirmed_amazon_item_defers_invalid_static_and_browser_shells(self):
        source_url = "https://www.amazon.com.mx/dp/B0GZ4XV2KH"
        generic_shell_html = """
        <html><head><title>Amazon.com.mx</title></head><body>
          B0GZ4XV2KH
          Haz clic en el boton de abajo para continuar comprando
        </body></html>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=15644,
            store_id=12,
            source_url=source_url,
            title="Copa Casas Harry Potter + Alohomora",
            raw_price="$380.39",
            price="380.39",
            price_source="amazon_detail",
            availability="available",
            availability_source="amazon_detail",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record], store_platforms={12: "amazon_brand"})
        browser_fetches = []

        def browser_fetch(url):
            browser_fetches.append(url)
            return FetchResult(url=url, text=generic_shell_html)

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=source_url, text=generic_shell_html),
        ):
            with self.assertRaisesRegex(
                TransientProductFetchError,
                "Failed to fetch product detail page",
            ):
                update_confirmed_store_item_details(
                    repository,
                    browser_fetch_enabled=True,
                    browser_fetcher=browser_fetch,
                    job_id=102,
                    run_id="run-amazon-invalid-shell",
                )

        self.assertEqual(browser_fetches, [source_url, source_url])
        self.assertEqual(repository.update_change_log_calls, [])
        self.assertEqual(repository.price_availability_update_calls, [])

    def test_update_confirmed_store_item_details_raises_when_detail_fetch_fails(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch("ludora.product_crawler.fetch_html", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "Failed to fetch product detail page: https://example.mx/products/catan"):
                update_confirmed_store_item_details(repository, job_id=99, run_id="run-123")

        self.assertEqual(repository.item_records, [])
        self.assertEqual(repository.update_change_log_calls, [])

    def test_update_browser_timeout_retains_existing_fatal_behavior(self):
        source_url = "https://example.mx/products/catan"
        record = DiscoveryItemCandidateRecord(
            store_id=12, source_url=source_url, title="Catan", item_id=77,
            listing_status="LISTED", is_boardgame=True, is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[record])

        class TimeoutBrowser:
            last_failure = {"error_type": "TimeoutError", "error": "Page.goto timed out"}

            def fetch(self, _url):
                return None

        browser = TimeoutBrowser()
        with patch("ludora.product_crawler.fetch_html", return_value=None):
            with self.assertRaises(RuntimeError) as raised:
                update_confirmed_store_item_details(
                    repository, browser_fetch_enabled=True, browser_fetcher=browser.fetch,
                    job_id=99, run_id="run-123",
                )

        self.assertIs(type(raised.exception), RuntimeError)
        self.assertIn(source_url, str(raised.exception))
        self.assertEqual(repository.item_records, [])

    def test_update_confirmed_store_item_details_retries_transient_pool_after_normal_items(self):
        candidates = [
            DiscoveryItemCandidateRecord(
                store_item_id=store_item_id,
                store_id=12,
                source_url=f"https://example.mx/products/{slug}",
                title=title,
                item_id=item_id,
                listing_status="LISTED",
                is_boardgame=True,
                is_boardgame_confirmed=True,
            )
            for store_item_id, slug, title, item_id in (
                (56, "catan", "Catan", 77),
                (57, "azul", "Azul", 78),
                (58, "splendor", "Splendor", 79),
            )
        ]
        repository = FakeRepository(confirmed_items=candidates)
        trace = FakeTraceLogger()
        attempts_by_url = {candidate.source_url: 0 for candidate in candidates}
        fetch_order = []

        def fetch_detail(url, headers=None, include_http_error_status=False):
            self.assertIsNone(headers)
            self.assertTrue(include_http_error_status)
            attempts_by_url[url] += 1
            fetch_order.append(url)
            if url != candidates[2].source_url and attempts_by_url[url] <= 3:
                return FetchResult(url=url, text="", status_code=500, retry_after_seconds=0.0)
            title = next(candidate.title for candidate in candidates if candidate.source_url == url)
            return FetchResult(
                url=url,
                text=f'<script type="application/ld+json">{{"@type":"Product","name":"{title}"}}</script>',
            )

        with patch("ludora.product_crawler.random.shuffle"), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=fetch_detail,
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            records = update_confirmed_store_item_details(
                repository,
                job_id=99,
                run_id="run-123",
                trace_logger=trace,
            )

        self.assertEqual(fetch_html.call_count, 9)
        self.assertEqual(wait_for_retry.call_count, 4)
        self.assertEqual(
            fetch_order,
            [
                candidates[0].source_url,
                candidates[0].source_url,
                candidates[0].source_url,
                candidates[1].source_url,
                candidates[1].source_url,
                candidates[1].source_url,
                candidates[2].source_url,
                candidates[0].source_url,
                candidates[1].source_url,
            ],
        )
        self.assertEqual([record.store_item_id for record in records], [58, 56, 57])
        self.assertEqual([record.store_item_id for record in repository.item_records], [58, 56, 57])
        self.assertEqual(repository.progress_updates, [(99, 1, 0), (99, 2, 0), (99, 3, 0)])
        event_names = [event for event, _fields in trace.events]
        self.assertIn("item_update.item.fetch.started", event_names)
        self.assertIn("item_update.item.fetch.http_error", event_names)
        self.assertIn("item_update.item.fetch.retry.scheduled", event_names)
        http_errors = [
            fields
            for event, fields in trace.events
            if event == "item_update.item.fetch.http_error"
        ]
        self.assertEqual([fields["status_code"] for fields in http_errors], [500] * 6)
        self.assertEqual(event_names.count("item_update.item.deferred"), 2)
        retry_pool_started = next(
            fields
            for event, fields in trace.events
            if event == "item_update.pool.started" and fields["pool"] == "retry"
        )
        self.assertEqual(retry_pool_started["item_count"], 2)
        completed = [fields for event, fields in trace.events if event == "item_update.item.completed"]
        self.assertEqual([fields["store_item_id"] for fields in completed], [58, 56, 57])

    def test_update_confirmed_items_throttle_every_store_and_defer_429_without_browser_retry(self):
        rate_limited_item = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://shop.example/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        other_store_item = DiscoveryItemCandidateRecord(
            store_item_id=57,
            store_id=34,
            source_url="https://other.example/products/azul",
            title="Azul",
            item_id=78,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        cooled_store_item = DiscoveryItemCandidateRecord(
            store_item_id=58,
            store_id=12,
            source_url="https://shop.example/products/splendor",
            title="Splendor",
            item_id=79,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        candidates = [rate_limited_item, other_store_item, cooled_store_item]
        repository = FakeRepository(
            confirmed_items=candidates,
            store_platforms={12: "woocommerce", 34: "custom"},
        )
        trace = FakeTraceLogger()
        fetch_order = []
        browser_fetches = []
        attempts_by_url = {candidate.source_url: 0 for candidate in candidates}
        clock_value = [0.0]
        waits = []

        def clock():
            return clock_value[0]

        def wait(delay_seconds, _cancellation_token):
            waits.append(delay_seconds)
            clock_value[0] += delay_seconds

        throttle = PerHostRequestThrottle(
            minimum_interval_seconds=2.0,
            jitter_seconds=0.0,
            fallback_cooldown_seconds=30.0,
            clock=clock,
            waiter=wait,
        )

        def fetch_detail(url, headers=None, include_http_error_status=False):
            self.assertIsNone(headers)
            self.assertTrue(include_http_error_status)
            fetch_order.append(url)
            attempts_by_url[url] += 1
            if url == rate_limited_item.source_url and attempts_by_url[url] == 1:
                return FetchResult(url=url, text="", status_code=429, retry_after_seconds=120.0)
            title = next(candidate.title for candidate in candidates if candidate.source_url == url)
            return FetchResult(
                url=url,
                text=f'<script type="application/ld+json">{{"@type":"Product","name":"{title}"}}</script>',
            )

        def browser_fetch(url):
            browser_fetches.append(url)
            return FetchResult(url=url, text="")

        with patch("ludora.product_crawler.random.shuffle"), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=fetch_detail,
        ) as fetch_html:
            records = update_confirmed_store_item_details(
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=browser_fetch,
                job_id=99,
                run_id="run-store-throttle",
                request_throttle=throttle,
                trace_logger=trace,
            )

        self.assertEqual(fetch_html.call_count, 4)
        self.assertEqual(
            fetch_order,
            [
                rate_limited_item.source_url,
                other_store_item.source_url,
                cooled_store_item.source_url,
                rate_limited_item.source_url,
            ],
        )
        self.assertEqual(browser_fetches, [])
        self.assertEqual(waits, [120.0, 2.0])
        self.assertEqual([record.store_item_id for record in records], [57, 58, 56])
        event_names = [event for event, _fields in trace.events]
        self.assertIn("item_update.store.cooldown.started", event_names)
        self.assertIn("item_update.item.cooldown.deferred", event_names)
        self.assertEqual(event_names.count("item_update.store.throttle.wait"), 2)
        self.assertNotIn("item_update.item.fetch.retry.scheduled", event_names)
        cooldown_pool = next(
            fields
            for event, fields in trace.events
            if event == "item_update.pool.started" and fields["pool"] == "cooldown"
        )
        retry_pool = next(
            fields
            for event, fields in trace.events
            if event == "item_update.pool.started" and fields["pool"] == "retry"
        )
        self.assertEqual(cooldown_pool["item_count"], 1)
        self.assertEqual(retry_pool["item_count"], 1)

    def test_update_confirmed_store_item_details_fails_on_first_retry_pool_failure(self):
        candidates = [
            DiscoveryItemCandidateRecord(
                store_item_id=store_item_id,
                store_id=12,
                source_url=f"https://example.mx/products/{slug}",
                title=title,
                item_id=item_id,
                listing_status="LISTED",
                is_boardgame=True,
                is_boardgame_confirmed=True,
            )
            for store_item_id, slug, title, item_id in (
                (56, "catan", "Catan", 77),
                (57, "azul", "Azul", 78),
                (58, "splendor", "Splendor", 79),
            )
        ]
        repository = FakeRepository(confirmed_items=candidates)
        fetch_order = []

        def fetch_detail(url, headers=None, include_http_error_status=False):
            self.assertIsNone(headers)
            self.assertTrue(include_http_error_status)
            fetch_order.append(url)
            if url != candidates[2].source_url:
                return FetchResult(url=url, text="", status_code=503, retry_after_seconds=0.0)
            return FetchResult(
                url=url,
                text='<script type="application/ld+json">{"@type":"Product","name":"Splendor"}</script>',
            )

        with patch("ludora.product_crawler.random.shuffle"), patch(
            "ludora.product_crawler.fetch_html",
            side_effect=fetch_detail,
        ) as fetch_html, patch("ludora.webfetch._wait_for_fetch_retry") as wait_for_retry:
            with self.assertRaisesRegex(
                RuntimeError,
                r"Failed to fetch product detail page: https://example.mx/products/catan \(HTTP 503\)",
            ):
                update_confirmed_store_item_details(repository, job_id=99, run_id="run-123")

        self.assertEqual(fetch_html.call_count, 10)
        self.assertEqual(wait_for_retry.call_count, 6)
        self.assertEqual(
            fetch_order,
            [
                *([candidates[0].source_url] * 3),
                *([candidates[1].source_url] * 3),
                candidates[2].source_url,
                *([candidates[0].source_url] * 3),
            ],
        )
        self.assertEqual([record.store_item_id for record in repository.item_records], [58])
        self.assertEqual(repository.progress_updates, [(99, 1, 0)])

    def test_update_confirmed_store_item_details_marks_http_404_as_inactive(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(
                url=existing_record.source_url,
                text="",
                status_code=404,
            ),
        ):
            records = update_confirmed_store_item_details(repository, job_id=99, run_id="run-123")

        self.assertEqual(len(records), 1)
        self.assertTrue(records[0].store_active)
        self.assertEqual(records[0].availability, "unavailable")
        self.assertEqual(records.updated_items, 1)
        self.assertEqual(repository.inactive_update_calls, [(existing_record, 99, "run-123")])
        self.assertEqual(repository.update_change_log_calls, [])
        self.assertEqual(repository.price_availability_update_calls, [])

    def test_update_confirmed_store_item_details_retries_ambiguous_failure_before_marking_404_inactive(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=3529,
            store_id=4,
            source_url="https://caravanagameshop.com/producto/pareja-de-pacotilla/",
            title="Pareja de Pacotilla",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[
                None,
                FetchResult(url=existing_record.source_url, text="", status_code=404),
            ],
        ) as fetch_html:
            records = update_confirmed_store_item_details(repository, job_id=12, run_id="run-retry")

        self.assertEqual(fetch_html.call_count, 2)
        self.assertEqual(len(records), 1)
        self.assertTrue(records[0].store_active)
        self.assertEqual(records[0].availability, "unavailable")
        self.assertEqual(records.updated_items, 1)
        self.assertEqual(repository.inactive_update_calls, [(existing_record, 12, "run-retry")])

    def test_update_confirmed_store_item_details_marks_browser_http_410_as_inactive(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch("ludora.product_crawler.fetch_html", return_value=None):
            records = update_confirmed_store_item_details(
                repository,
                browser_fetch_enabled=True,
                browser_fetcher=lambda url: FetchResult(url=url, text="", status_code=410),
            )

        self.assertEqual(len(records), 1)
        self.assertTrue(records[0].store_active)
        self.assertEqual(records[0].availability, "unavailable")
        self.assertEqual(records.updated_items, 1)
        self.assertEqual(repository.inactive_update_calls, [(existing_record, None, None)])

    def test_update_confirmed_store_item_details_marks_explicit_soft_404_as_inactive(self):
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])
        soft_404_html = "<html><head><title>Página no encontrada</title></head><body></body></html>"

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=existing_record.source_url, text=soft_404_html),
        ):
            records = update_confirmed_store_item_details(repository)

        self.assertEqual(len(records), 1)
        self.assertTrue(records[0].store_active)
        self.assertEqual(records[0].availability, "unavailable")
        self.assertEqual(records.updated_items, 1)
        self.assertEqual(repository.inactive_update_calls, [(existing_record, None, None)])

    def test_update_confirmed_store_items_forwards_selected_store_ids(self):
        repository = FakeRepository()

        with patch("ludora.inventory.update_confirmed_store_item_details", return_value=[]) as updater:
            records = update_confirmed_store_items(repository, limit=25, store_ids=[12, 34])

        self.assertEqual(records, [])
        updater.assert_called_once()
        self.assertIs(updater.call_args.args[0], repository)
        self.assertEqual(updater.call_args.kwargs["limit"], 25)
        self.assertEqual(updater.call_args.kwargs["store_ids"], [12, 34])

    def test_update_confirmed_store_item_details_forwards_selected_store_ids_to_repository(self):
        repository = FakeRepository()

        records = update_confirmed_store_item_details(repository, limit=25, store_ids=[12, 34])

        self.assertEqual(records, [])
        self.assertEqual(repository.confirmed_items_limit, 25)
        self.assertEqual(repository.confirmed_items_store_ids, [12, 34])
        self.assertEqual(repository.discovery_source_store_ids, [12, 34])

    def test_update_confirmed_store_item_details_randomizes_older_pool_before_newer_pool(self):
        first_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://alpha.example/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        second_record = DiscoveryItemCandidateRecord(
            store_item_id=57,
            store_id=34,
            source_url="https://beta.example/products/azul",
            title="Azul",
            item_id=78,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        third_record = DiscoveryItemCandidateRecord(
            store_item_id=58,
            store_id=12,
            source_url="https://alpha.example/products/carcassonne",
            title="Carcassonne",
            item_id=79,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        fourth_record = DiscoveryItemCandidateRecord(
            store_item_id=59,
            store_id=34,
            source_url="https://beta.example/products/splendor",
            title="Splendor",
            item_id=80,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        fifth_record = DiscoveryItemCandidateRecord(
            store_item_id=60,
            store_id=12,
            source_url="https://alpha.example/products/patchwork",
            title="Patchwork",
            item_id=81,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(
            confirmed_items=[first_record, second_record, third_record, fourth_record, fifth_record]
        )
        fetched_store_item_ids = []
        shuffled_pools = []

        def fake_fetch_detail_candidate(*, listing_candidate, **_kwargs):
            fetched_store_item_ids.append(listing_candidate.store_item_id)
            return listing_candidate

        def deterministic_shuffle(candidates):
            shuffled_pools.append([candidate.store_item_id for candidate in candidates])
            candidates.reverse()

        with patch(
            "ludora.product_crawler.random.shuffle",
            side_effect=deterministic_shuffle,
        ) as shuffle, patch(
            "ludora.product_crawler._fetch_detail_candidate",
            side_effect=fake_fetch_detail_candidate,
        ):
            records = update_confirmed_store_item_details(repository)

        self.assertEqual(shuffle.call_count, 2)
        self.assertEqual(shuffled_pools, [[56, 57, 58], [59, 60]])
        self.assertEqual(fetched_store_item_ids, [58, 57, 56, 60, 59])
        self.assertEqual([record.store_item_id for record in records], [58, 57, 56, 60, 59])
        self.assertEqual(
            [record.store_item_id for record in repository.confirmed_items],
            [56, 57, 58, 59, 60],
        )

    def test_update_confirmed_store_item_details_uses_age_pools_for_one_store(self):
        first_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://alpha.example/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        second_record = DiscoveryItemCandidateRecord(
            store_item_id=57,
            store_id=12,
            source_url="https://alpha.example/products/azul",
            title="Azul",
            item_id=78,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        third_record = DiscoveryItemCandidateRecord(
            store_item_id=58,
            store_id=12,
            source_url="https://alpha.example/products/carcassonne",
            title="Carcassonne",
            item_id=79,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        fourth_record = DiscoveryItemCandidateRecord(
            store_item_id=59,
            store_id=12,
            source_url="https://alpha.example/products/splendor",
            title="Splendor",
            item_id=80,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(
            confirmed_items=[first_record, second_record, third_record, fourth_record]
        )
        fetched_store_item_ids = []

        def fake_fetch_detail_candidate(*, listing_candidate, **_kwargs):
            fetched_store_item_ids.append(listing_candidate.store_item_id)
            return listing_candidate

        with patch(
            "ludora.product_crawler.random.shuffle",
            side_effect=lambda candidates: candidates.reverse(),
        ) as shuffle, patch(
            "ludora.product_crawler._fetch_detail_candidate",
            side_effect=fake_fetch_detail_candidate,
        ):
            records = update_confirmed_store_item_details(repository, store_ids=[12])

        self.assertEqual(shuffle.call_count, 2)
        self.assertEqual(fetched_store_item_ids, [57, 56, 59, 58])
        self.assertEqual([record.store_item_id for record in records], [57, 56, 59, 58])

    def test_update_confirmed_store_item_details_logs_changes_when_job_id_is_available(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan Nueva Edicion",
          "offers": {"price": "799.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url="https://example.mx/products/catan", text=detail_html),
        ):
            records = update_confirmed_store_item_details(repository, job_id=99, run_id="run-123")

        self.assertEqual(len(records), 1)
        self.assertEqual(len(repository.update_change_log_calls), 1)
        logged_existing, logged_refreshed, logged_job_id, logged_run_id, include_title = (
            repository.update_change_log_calls[0]
        )
        self.assertIs(logged_existing, existing_record)
        self.assertEqual(logged_refreshed.title, "Catan Nueva Edicion")
        self.assertEqual(logged_refreshed.original_title, "Catan Nueva Edicion")
        self.assertEqual(logged_refreshed.store_item_id, 56)
        self.assertEqual(logged_refreshed.item_id, 77)
        self.assertEqual(logged_refreshed.listing_status, "LISTED")
        self.assertEqual(logged_job_id, 99)
        self.assertEqual(logged_run_id, "run-123")
        self.assertTrue(include_title)

    def test_update_confirmed_store_item_accepts_title_mismatch_as_logged_title_change(self):
        detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Completely Renamed Game",
          "offers": {"price": "890.00", "priceCurrency": "MXN"}
        }
        </script>
        """
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/productos/the-resistance-avalon",
            source_listing_url="https://example.mx/sitemap.xml",
            title="The Resistance Avalon",
            original_title="The Resistance Avalon",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(confirmed_items=[existing_record])
        trace = FakeTraceLogger()

        with patch(
            "ludora.product_crawler.fetch_html",
            return_value=FetchResult(url=existing_record.source_url, text=detail_html),
        ):
            records = update_confirmed_store_item_details(
                repository,
                job_id=99,
                run_id="run-title-mismatch",
                trace_logger=trace,
            )

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Completely Renamed Game")
        self.assertEqual(records[0].original_title, "Completely Renamed Game")
        self.assertEqual(len(repository.update_change_log_calls), 1)
        logged_existing, logged_refreshed, logged_job_id, logged_run_id, include_title = (
            repository.update_change_log_calls[0]
        )
        self.assertIs(logged_existing, existing_record)
        self.assertEqual(logged_refreshed.title, "Completely Renamed Game")
        self.assertEqual(logged_refreshed.original_title, "Completely Renamed Game")
        self.assertEqual(logged_job_id, 99)
        self.assertEqual(logged_run_id, "run-title-mismatch")
        self.assertTrue(include_title)
        accepted = [
            fields
            for event, fields in trace.events
            if event == "item_update.item.detail.title_mismatch_accepted"
        ]
        self.assertEqual(len(accepted), 1)
        self.assertEqual(accepted[0]["listing_title"], "The Resistance Avalon")
        self.assertEqual(accepted[0]["detail_title"], "Completely Renamed Game")
        self.assertNotIn(
            "item_update.item.detail.rejected",
            [event for event, _fields in trace.events],
        )

    def test_update_confirmed_store_item_details_counts_only_changed_items_as_updated(self):
        first_detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Catan Nueva Edicion"
        }
        </script>
        """
        second_detail_html = """
        <script type="application/ld+json">
        {
          "@type": "Product",
          "name": "Azul"
        }
        </script>
        """
        first_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        second_record = DiscoveryItemCandidateRecord(
            store_item_id=57,
            store_id=12,
            source_url="https://example.mx/products/azul",
            title="Azul",
            item_id=78,
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        repository = FakeRepository(
            confirmed_items=[first_record, second_record],
            update_change_log_results=[SimpleNamespace(changed=True), SimpleNamespace(changed=False)],
        )

        with patch(
            "ludora.product_crawler.fetch_html",
            side_effect=[
                FetchResult(url="https://example.mx/products/catan", text=first_detail_html),
                FetchResult(url="https://example.mx/products/azul", text=second_detail_html),
            ],
        ):
            records = update_confirmed_store_item_details(repository, job_id=99, run_id="run-123")

        self.assertEqual(len(records), 2)
        self.assertEqual(getattr(records, "updated_items", None), 1)
        self.assertEqual(repository.progress_updates, [(99, 1, 1), (99, 2, 1)])


class OdooStockUpdateTests(unittest.TestCase):
    def setUp(self):
        self.url = "https://juegamas.mx/shop/listo-para-imprenta-4107"
        self.endpoint = "https://juegamas.mx/website_sale/get_combination_info"
        self.product_html = """
        <h1>Listo para imprenta</h1>
        <form action="/shop/cart/update" method="POST">
            <input type="hidden" name="product_id" value="99">
            <input type="hidden" name="product_template_id" value="100">
        </form>
        <form action="/shop/cart/update" method="POST">
            <div class="js_product js_main_product">
                <input type="hidden" name="product_id" value="4105">
                <input type="hidden" name="product_template_id" value="4107">
                <input name="add_qty" value="1">
                <span>$1,270.00</span>
                <a id="add_to_cart">Agregar al carrito</a>
                <div class="availability_messages o_not_editable"></div>
            </div>
        </form>
        """
        self.existing = DiscoveryItemCandidateRecord(
            store_id=42, store_item_id=89662, item_id=1914, source_url=self.url,
            title="Listo para imprenta", price="1270.00", availability="available",
            availability_source="generic_text", listing_status="LISTED",
            is_boardgame=True, is_boardgame_confirmed=True,
        )
        self.stock = {
            "product_id": 4105, "product_template_id": 4107, "is_combination_possible": True,
            "is_storable": True, "product_type": "consu", "free_qty": 0, "cart_qty": 0,
            "allow_out_of_stock_order": False,
        }

    def stock_response(self, **overrides):
        return FetchResult(self.endpoint, json.dumps({"result": {**self.stock, **overrides}}))

    def test_manual_update_overrides_cart_button_with_actual_odoo_stock(self):
        repository = FakeRepository(confirmed_items=[self.existing], store_platforms={42: "odoo"})
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
            patch("ludora.product_crawler.fetch_json", return_value=self.stock_response()) as fetch_stock,
        ):
            records = update_confirmed_store_item_details(repository, store_ids=[42])

        self.assertEqual(records[0].availability, "out_of_stock")
        self.assertEqual(records[0].availability_source, "odoo_combination_info")
        self.assertEqual(records[0].price, "1270.00")
        self.assertTrue(records[0].store_active)
        self.assertEqual(repository.item_records[0].availability, "out_of_stock")
        self.assertEqual(fetch_stock.call_args.args, (self.endpoint,))
        self.assertEqual(json.loads(fetch_stock.call_args.kwargs["data"])["params"], {
            "product_id": 4105, "product_template_id": 4107, "combination": [],
            "add_qty": 1, "parent_combination": [], "context": {},
        })

    def test_manual_update_marks_juega_mas_product_http_403_as_unavailable(self):
        repository = FakeRepository(confirmed_items=[self.existing], store_platforms={42: "odoo"})
        forbidden = FetchResult("https://juegamas.mx/shop", "", status_code=403)
        browser_fetcher = Mock(return_value=forbidden)
        trace = FakeTraceLogger()
        with (
            patch("ludora.product_crawler.fetch_html", return_value=forbidden) as fetch_html,
            patch("ludora.product_crawler.fetch_json") as fetch_stock,
        ):
            records = update_confirmed_store_item_details(
                repository, store_ids=[42], browser_fetch_enabled=True, browser_fetcher=browser_fetcher,
                trace_logger=trace,
            )

        fetch_html.assert_called_once()
        browser_fetcher.assert_not_called()
        fetch_stock.assert_not_called()
        self.assertEqual(records[0].availability, "unavailable")
        self.assertEqual(records[0].availability_source, "product_page_unavailable")
        self.assertEqual(repository.inactive_update_calls, [(self.existing, None, None)])
        removal = next(fields for event, fields in trace.events if event == "item_update.item.removed")
        self.assertIn("HTTP 403", removal["reason"])

    def test_other_odoo_hosts_keep_existing_http_403_handling(self):
        other_url = self.url.replace("juegamas.mx", "example.mx")
        lookalike_url = self.url.replace("juegamas.mx", "juegamas.mx.example.mx")
        for source_url, final_url in ((other_url, other_url), (other_url, self.url), (lookalike_url, self.url)):
            with self.subTest(source_url=source_url, final_url=final_url):
                self.existing.source_url = source_url
                with (
                    patch("ludora.product_crawler.fetch_html", return_value=FetchResult(final_url, "", status_code=403)),
                    self.assertRaisesRegex(RuntimeError, r"Failed to fetch product detail page: .* \(HTTP 403\)") as raised,
                ):
                    refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

                self.assertIs(type(raised.exception), RuntimeError)

    def test_discovery_keeps_existing_juega_mas_http_403_handling(self):
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, "", status_code=403)),
            self.assertRaisesRegex(RuntimeError, r"Failed to fetch product detail page: .* \(HTTP 403\)") as raised,
        ):
            _fetch_detail_candidate(self.existing, source_listing_url="https://juegamas.mx/shop", platform="odoo")

        self.assertIs(type(raised.exception), RuntimeError)

    def test_scheduled_refresh_uses_stock_purchase_rules_and_throttles_both_requests(self):
        for overrides, availability in (
            ({"free_qty": 2}, "available"),
            ({"free_qty": 2, "cart_qty": 2}, "out_of_stock"),
            ({"free_qty": 0, "allow_out_of_stock_order": True}, "available"),
            ({"free_qty": 2, "is_combination_possible": False}, "out_of_stock"),
            ({"free_qty": 0, "is_storable": False}, "available"),
            ({"product_type": "combo", "is_storable": False, "max_combo_quantity": 0}, "out_of_stock"),
        ):
            with self.subTest(overrides=overrides):
                before_request = Mock()
                with (
                    patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
                    patch("ludora.product_crawler.fetch_json", return_value=self.stock_response(**overrides)),
                ):
                    refreshed = refresh_confirmed_store_item_candidate(
                        self.existing, platform="odoo", before_request=before_request,
                    )

                self.assertEqual(refreshed.availability, availability)
                self.assertEqual(refreshed.availability_source, "odoo_combination_info")
                self.assertEqual(before_request.call_args_list, [call(self.url), call(self.endpoint)])

    def test_scheduled_refresh_submits_the_form_default_variant_selection(self):
        page_html = self.product_html.replace(
            '<input name="add_qty" value="1">',
            """
            <input class="js_variant_change" type="radio" value="10">
            <input class="js_variant_change" type="radio" value="11" checked>
            <select class="js_variant_change">
                <option value="20">First</option>
                <option value="21" selected>Second</option>
            </select>
            <input name="add_qty" value="2">
            """,
        )
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, page_html)),
            patch("ludora.product_crawler.fetch_json", return_value=self.stock_response(free_qty=2)) as fetch_stock,
        ):
            refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

        params = json.loads(fetch_stock.call_args.kwargs["data"])["params"]
        self.assertEqual(params["combination"], [11, 21])
        self.assertEqual(params["add_qty"], 2)

    def test_refresh_checks_stock_when_an_optional_browser_retry_fails(self):
        page_html = self.product_html.replace(
            "<h1>Listo para imprenta</h1>", "<h1>Galaxy Explorer</h1>",
        )
        browser_fetcher = Mock(return_value=None)
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, page_html)),
            patch("ludora.product_crawler.fetch_json", return_value=self.stock_response()),
        ):
            refreshed = refresh_confirmed_store_item_candidate(
                self.existing, platform="odoo", browser_fetcher=browser_fetcher,
            )

        browser_fetcher.assert_called_once_with(self.url)
        self.assertEqual(refreshed.availability, "out_of_stock")

    def test_failed_stock_lookups_leave_availability_and_use_normal_retry_handling(self):
        for response, status in (
            (FetchResult(self.endpoint, "", status_code=403), 403),
            (FetchResult(self.endpoint, "", status_code=429, retry_after_seconds=60), 429),
            (FetchResult(self.endpoint, "", status_code=503), 503),
            (FetchResult(self.endpoint, "", status_code=0, error_type="TimeoutError"), None),
            (FetchResult(self.endpoint, json.dumps({"error": {"message": "Server error"}})), None),
            (FetchResult(self.endpoint, "{"), None),
            (FetchResult("https://example.mx/stock", self.stock_response().text), None),
            (self.stock_response(product_id=99), None),
            (self.stock_response(free_qty="invalid"), None),
        ):
            with self.subTest(response=response):
                with (
                    patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
                    patch("ludora.product_crawler.fetch_json", return_value=response) as fetch_stock,
                ):
                    with self.assertRaisesRegex(TransientProductFetchError, "Odoo") as raised:
                        refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

                fetch_stock.assert_called_once()
                self.assertEqual(raised.exception.status_code, status)
                self.assertEqual(raised.exception.retry_after_seconds, 60 if status == 429 else None)
                self.assertEqual(self.existing.availability, "available")

    def test_missing_primary_product_selection_is_retryable(self):
        page_html = self.product_html.replace('name="product_template_id" value="4107"', "")
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, page_html)),
            patch("ludora.product_crawler.fetch_json") as fetch_stock,
            self.assertRaisesRegex(TransientProductFetchError, "Odoo product page"),
        ):
            refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

        self.assertEqual(self.existing.availability, "available")
        fetch_stock.assert_not_called()

    def test_non_odoo_stores_keep_existing_availability_parsing(self):
        other_url = self.url.replace("juegamas.mx", "example.mx")
        self.existing.source_url = other_url
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(other_url, self.product_html)),
            patch("ludora.product_crawler.fetch_json") as fetch_stock,
        ):
            refreshed = refresh_confirmed_store_item_candidate(self.existing, platform="custom")

        self.assertEqual(refreshed.availability, "available")
        self.assertEqual(refreshed.availability_source, "generic_text")
        fetch_stock.assert_not_called()

    def test_ingenioz_legacy_frontend_uses_stock_on_the_first_request(self):
        url = "https://ingenioz.com.mx/shop/cereal-killer-juego-de-mesa-primigenio-23809"
        self.existing.source_url = url
        endpoint = "https://ingenioz.com.mx/sale/get_combination_info_website"
        html = self.product_html.replace("4105", "17908").replace("4107", "23809") + """
        <script data-src="/web/assets/14233-a04586a/1/web.assets_frontend_lazy.min.js"
          data-asset-bundle="web.assets_frontend_lazy" data-asset-version="a04586a"></script>
        """
        stock = {**self.stock, "product_id": 17908, "product_template_id": 23809, "product_type": "product"}
        del stock["is_storable"]
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url, html)),
            patch("ludora.product_crawler.fetch_json", return_value=FetchResult(
                endpoint, json.dumps({"result": stock}),
            )) as fetch_stock,
        ):
            refreshed = refresh_confirmed_store_item_candidate(self.existing, platform=" ODOO ")

        self.assertEqual(refreshed.availability, "out_of_stock")
        self.assertEqual(refreshed.availability_source, "odoo_combination_info")
        self.assertEqual(fetch_stock.call_count, 1)
        self.assertEqual(fetch_stock.call_args.args, (endpoint,))
        params = json.loads(fetch_stock.call_args.kwargs["data"])["params"]
        self.assertIs(params["pricelist_id"], False)
        self.assertEqual(params["product_id"], 17908)
        self.assertEqual(params["product_template_id"], 23809)

    def test_tablerazo_actionless_form_uses_modern_stock_without_product_type(self):
        url = "https://www.tablerazo.com/shop/blood-bowl-gnome-644"
        self.existing.source_url = url
        endpoint = "https://www.tablerazo.com/website_sale/get_combination_info"
        html = """
        <div class="js_product js_main_product"><form>
            <h1>Blood Bowl Gnome</h1>
            <input type="hidden" name="product_id" value="676">
            <input type="hidden" name="product_template_id" value="644">
            <input name="add_qty" value="1">
            <div class="availability_messages o_not_editable"></div>
            <a id="add_to_cart">Agregar al carrito</a>
        </form></div>
        """
        stock = {**self.stock, "product_id": 676, "product_template_id": 644, "free_qty": 1}
        del stock["product_type"]
        repository = FakeRepository(confirmed_items=[self.existing], store_platforms={42: "odoo"})
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url, html)),
            patch("ludora.product_crawler.fetch_json", return_value=FetchResult(
                endpoint, json.dumps({"result": stock}),
            )) as fetch_stock,
        ):
            refreshed = update_confirmed_store_item_details(repository, store_ids=[42])[0]

        self.assertEqual(refreshed.availability, "available")
        self.assertEqual(refreshed.availability_source, "odoo_combination_info")
        self.assertEqual(fetch_stock.call_args.args, (endpoint,))
        self.assertEqual(json.loads(fetch_stock.call_args.kwargs["data"])["params"]["product_id"], 676)

    def test_unsupported_modern_route_tries_legacy_with_existing_throttle(self):
        legacy = "https://juegamas.mx/sale/get_combination_info_website"
        before_request = Mock()
        legacy_stock = {**self.stock, "product_type": "product"}
        del legacy_stock["is_storable"]
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
            patch("ludora.product_crawler.fetch_json", side_effect=[
                FetchResult(self.endpoint, "", status_code=404),
                FetchResult(legacy, json.dumps({"result": legacy_stock})),
            ]) as fetch_stock,
        ):
            refreshed = refresh_confirmed_store_item_candidate(
                self.existing, platform="odoo", before_request=before_request,
            )

        self.assertEqual(refreshed.availability, "out_of_stock")
        self.assertEqual(before_request.call_args_list, [call(self.url), call(self.endpoint), call(legacy)])
        self.assertEqual([request.args[0] for request in fetch_stock.call_args_list], [self.endpoint, legacy])
        self.assertNotIn("pricelist_id", json.loads(fetch_stock.call_args_list[0].kwargs["data"])["params"])
        self.assertIs(json.loads(fetch_stock.call_args_list[1].kwargs["data"])["params"]["pricelist_id"], False)

    def test_modern_route_accepts_older_stock_fields_and_combo_only_limits(self):
        result = {"product_id": 4105, "product_template_id": 4107, "is_combination_possible": True}
        for html, stock in (
            (
                self.product_html.replace("js_main_product", "main_product"),
                {"product_type": "product", "free_qty": 0, "cart_qty": 0, "allow_out_of_stock_order": False},
            ),
            (self.product_html, {"max_combo_quantity": 0}),
        ):
            with (
                self.subTest(stock=stock),
                patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, html)),
                patch("ludora.product_crawler.fetch_json", return_value=FetchResult(
                    self.endpoint, json.dumps({"result": {**result, **stock}}),
                )),
            ):
                refreshed = refresh_confirmed_store_item_candidate(self.existing, platform="odoo")
                self.assertEqual(refreshed.availability, "out_of_stock")
                self.assertEqual(refreshed.availability_source, "odoo_combination_info")

    def test_missing_stock_on_odoo_page_can_use_structured_availability(self):
        html = self.product_html + """
        <script type="application/ld+json">
            {"@type":"Product","name":"Listo para imprenta",
             "offers":{"availability":"https://schema.org/OutOfStock"}}
        </script>
        """
        basic_result = {"product_id": 4105, "product_template_id": 4107, "is_combination_possible": True}
        response = FetchResult(self.endpoint, json.dumps({"result": basic_result}))
        legacy = "https://juegamas.mx/sale/get_combination_info_website"
        for scenario, page_html, responses in (
            ("stockless result", html, [response]),
            ("missing selection", html.replace('name="product_template_id" value="4107"', ""), []),
            ("unsupported routes", html, [
                FetchResult(self.endpoint, "", status_code=404),
                FetchResult(legacy, "", status_code=405),
            ]),
        ):
            with (
                self.subTest(scenario=scenario),
                patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, page_html)),
                patch("ludora.product_crawler.fetch_json", side_effect=responses) as fetch_stock,
            ):
                refreshed = refresh_confirmed_store_item_candidate(self.existing, platform="odoo")
                self.assertEqual(refreshed.availability, "out_of_stock")
                self.assertEqual(refreshed.availability_source, "json_ld_offer")
                self.assertEqual(fetch_stock.call_count, len(responses))

    def test_stockless_response_cannot_fall_back_to_cart_text_when_stock_is_advertised(self):
        basic_result = {"product_id": 4105, "product_template_id": 4107, "is_combination_possible": True}
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
            patch("ludora.product_crawler.fetch_json", return_value=FetchResult(
                self.endpoint, json.dumps({"result": basic_result}),
            )) as fetch_stock,
            self.assertRaisesRegex(TransientProductFetchError, "omitted advertised stock"),
        ):
            refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

        fetch_stock.assert_called_once()

    def test_advertised_stock_with_two_unsupported_routes_is_retryable(self):
        legacy = "https://juegamas.mx/sale/get_combination_info_website"
        with (
            patch("ludora.product_crawler.fetch_html", return_value=FetchResult(self.url, self.product_html)),
            patch("ludora.product_crawler.fetch_json", side_effect=[
                FetchResult(self.endpoint, "", status_code=404),
                FetchResult(legacy, "", status_code=405),
            ]) as fetch_stock,
            self.assertRaisesRegex(TransientProductFetchError, "Odoo stock lookup"),
        ):
            refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

        self.assertEqual(fetch_stock.call_count, 2)
        self.assertEqual(self.existing.availability, "available")

    def test_no_inventory_capability_preserves_existing_page_availability(self):
        url = "https://shop.example.com/shop/listo-para-imprenta-4107"
        endpoint = "https://shop.example.com/website_sale/get_combination_info"
        legacy = "https://shop.example.com/sale/get_combination_info_website"
        self.existing.source_url = url
        html = self.product_html.replace('<div class="availability_messages o_not_editable"></div>', "") + """
        <script type="application/ld+json">
            {"@type":"Product","name":"Listo para imprenta",
             "offers":{"availability":"https://schema.org/OutOfStock"}}
        </script>
        """
        basic_result = {"product_id": 4105, "product_template_id": 4107, "is_combination_possible": True}
        for responses in (
            [FetchResult(endpoint, json.dumps({"result": basic_result}))],
            [FetchResult(endpoint, "", status_code=404), FetchResult(legacy, "", status_code=404)],
        ):
            with (
                self.subTest(responses=responses),
                patch("ludora.product_crawler.fetch_html", return_value=FetchResult(url, html)),
                patch("ludora.product_crawler.fetch_json", side_effect=responses) as fetch_stock,
            ):
                refreshed = refresh_confirmed_store_item_candidate(self.existing, platform="odoo")
                self.assertEqual(refreshed.availability, "out_of_stock")
                self.assertEqual(refreshed.availability_source, "json_ld_offer")
                self.assertEqual(fetch_stock.call_count, len(responses))

    def test_removed_or_redirected_product_page_does_not_request_original_product_stock(self):
        for fetched, error in (
            (FetchResult(self.url, "", status_code=404), ProductPageRemovedError),
            (FetchResult("https://juegamas.mx/shop/different-123", self.product_html), ProductDetailRedirect),
        ):
            with self.subTest(fetched=fetched):
                with (
                    patch("ludora.product_crawler.fetch_html", return_value=fetched),
                    patch("ludora.product_crawler.fetch_json") as fetch_stock,
                    self.assertRaises(error),
                ):
                    refresh_confirmed_store_item_candidate(self.existing, platform="odoo")

                fetch_stock.assert_not_called()


if __name__ == "__main__":
    unittest.main()
