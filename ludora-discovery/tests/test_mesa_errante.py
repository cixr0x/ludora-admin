import json
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, patch

from test_sku_crawl import Repository

from ludora import mesa_errante
from ludora.continuous_update_worker import _process_claim
from ludora.database import ClaimedStoreItemUpdate
from ludora.inventory import collect_store_inventory, update_confirmed_store_items
from ludora.models import DiscoveryItemCandidateRecord
from ludora.operations import _StoreItemDiscoveryTrackingRepository
from ludora.product_crawler import SkuPage, refresh_confirmed_store_item_candidate
from ludora.webfetch import FetchResult


STORE_URL = "https://www.mesaerrante.com/"
FIRST_URL = "https://mesaerrante.com/#producto/primero"
SECOND_URL = "https://mesaerrante.com/#producto/segundo"
OTHER_URL = "https://otra-tienda.example/juego/tercero"
FIRST = {
    "handle": "primero", "title": "Primero", "active": True, "productType": "game", "vendor": "Editorial",
    "players": "2–4 (Deluxe: 2–5)", "minutes": 30, "minutesMax": 45, "age": 10,
    "bggId": 123, "language": "Español", "images": ["https://img.example/primero.webp"],
    "variants": [
        {"id": "first-base", "title": "Edición estándar", "price": 74505, "stock": 7, "available": True},
        {"id": "first-deluxe", "title": "Deluxe", "price": 105000, "stock": 0, "available": False,
         "images": ["https://img.example/deluxe.webp"], "language": "Inglés"},
    ],
}
SECOND = {
    "handle": "segundo", "title": "Segundo", "active": True, "productType": "game", "catalogKind": "expansion",
    "players": "2", "variants": [{"sku": "second", "price": 89000, "stock": 0, "available": False}],
}


class CatalogRepository(Repository):
    def list_store_item_discovery_sources(self, **kwargs):
        return [SimpleNamespace(store_id=108, platform="custom", store_name="La Mesa Errante", website_url=STORE_URL)]


def response(products):
    return FetchResult(mesa_errante.CATALOG_URL, json.dumps(products), 200)


class MesaErranteTests(unittest.TestCase):
    def setUp(self):
        self.repository = CatalogRepository()
        self.classifier = Mock(side_effect=self.classify)
        self.matcher = Mock()
        self.matcher.process_candidate.side_effect = self.match
        self.before_request = Mock()
        self.progress = Mock()
        patcher = patch("ludora.mesa_errante.fetch_json", return_value=response([FIRST, SECOND]))
        self.fetch = patcher.start()
        self.addCleanup(patcher.stop)
        self.html = Mock(side_effect=AssertionError("A Mesa Errante product is a hash route"))
        html_patcher = patch("ludora.product_crawler.fetch_html", self.html)
        html_patcher.start()
        self.addCleanup(html_patcher.stop)

    @staticmethod
    def classify(record):
        record.is_boardgame = True
        return record

    @staticmethod
    def match(candidate_id, record):
        record.item_id = 100 + candidate_id
        record.is_boardgame_confirmed = True
        record.listing_status = "LISTED"

    def discover(self, **kwargs):
        tracking = _StoreItemDiscoveryTrackingRepository(
            self.repository, "test", on_discovery_url_checked=self.progress,
        )
        return collect_store_inventory(
            STORE_URL, 108, tracking, platform="custom", item_classifier=self.classifier,
            item_processor=self.matcher, before_product_request=self.before_request, **kwargs,
        )

    def process_claim(self, record, catalog, sitemap):
        claim = ClaimedStoreItemUpdate(42, 0, "test-lease", "custom", record, 0, "La Mesa Errante",
                                       "mesaerrante.com", STORE_URL)
        throttle = Mock()
        _process_claim(
            browser_fetcher=self.html, claim=claim, item_title_extractor=None, job_id=5,
            repository=self.repository, request_headers_provider=None, run_id="test", throttle=throttle,
            worker_id="test-worker", mesa_catalog=catalog, sitemap_checker=sitemap,
        )
        return throttle

    def test_discovers_by_exact_host_and_refreshes_completed_variants_on_repeat(self):
        self.assertFalse(mesa_errante.is_store_url("https://mesaerrante.com.example/"))
        self.assertFalse(mesa_errante.is_store_url("https://evil.example/?https://mesaerrante.com/"))
        self.fetch.return_value = response([
            FIRST, FIRST, SECOND, dict(FIRST, handle="fundas", productType="sleeves"),
            dict(SECOND, handle="inactivo", active=False),
        ])
        records = self.discover()
        self.fetch.assert_called_once_with(mesa_errante.CATALOG_URL, include_http_error_status=True)
        self.before_request.assert_called_once_with(mesa_errante.CATALOG_URL)
        self.assertEqual(self.progress.call_count, 2)
        self.assertEqual([(row.source_url, row.identity_sku) for row in records], [
            (FIRST_URL, "first-base"), (FIRST_URL, "first-deluxe"), (SECOND_URL, "second"),
        ])
        first, deluxe, second = records
        self.assertEqual((first.price, first.currency, first.availability), ("745.05", "MXN", "available"))
        self.assertEqual((deluxe.price, deluxe.availability, second.item_type), ("1050.00", "out_of_stock", "expansion"))
        self.assertEqual((first.language, deluxe.language), ("es", "en"))
        self.assertEqual((first.min_players, first.max_players, first.max_minutes), (2, 4, 45))
        self.assertEqual(first.image_url, "https://img.example/primero.webp")
        self.assertEqual((deluxe.title, deluxe.image_url), ("Primero - Deluxe", "https://img.example/deluxe.webp"))

        updated = dict(FIRST, variants=[FIRST["variants"][1], dict(FIRST["variants"][0], price=80000, sku="seller-first")])
        self.fetch.return_value = response([updated])
        original = {row.identity_sku: (row.store_item_id, row.item_id) for row in records}
        self.assertEqual(self.discover(), [])
        self.assertEqual(self.classifier.call_count, 3)
        self.assertEqual(self.matcher.process_candidate.call_count, 3)
        saved = {row.identity_sku: row for row in self.repository.rows.values()}
        self.assertEqual(original, {sku: (row.store_item_id, row.item_id) for sku, row in saved.items()})
        self.assertEqual(saved["first-base"].price, "800.00")
        self.assertEqual(saved["first-base"].raw_payload["mesa_errante"]["variant"]["sku"], "seller-first")
        self.assertTrue(saved["second"].store_active)
        self.assertEqual(saved["second"].availability, "out_of_stock")
        self.html.assert_not_called()

    def test_limit_keeps_full_snapshots_and_zero_skips_the_feed(self):
        self.assertEqual(self.discover(limit=0), [])
        self.fetch.assert_not_called()
        self.assertEqual([r.identity_sku for r in self.discover(limit=1)], ["first-base"])
        self.assertEqual(len(self.repository.groups[0][0]), 2)
        self.assertEqual([r.identity_sku for r in self.discover(limit=1)], ["first-deluxe"])

    def test_repeat_discovery_refreshes_only_observed_variants(self):
        first, deluxe, second = self.discover()
        self.fetch.return_value = response([dict(FIRST, variants=[dict(FIRST["variants"][1], price=99000)])])
        self.assertEqual(self.discover(), [])
        self.assertIs(self.repository.rows[first.store_item_id], first)
        self.assertIs(self.repository.rows[second.store_item_id], second)
        saved_deluxe = self.repository.rows[deluxe.store_item_id]
        self.assertEqual((saved_deluxe.price, saved_deluxe.title, saved_deluxe.item_id), ("990.00", "Primero - Deluxe", deluxe.item_id))
        self.assertEqual(self.matcher.process_candidate.call_count, 3)

    def test_unverified_stock_and_price_do_not_update_completed_rows(self):
        original = self.discover()
        self.repository.groups.clear()
        invalid_offers = [
            ({"id": "second", "stock": 5, "price": 895.5}, "MXN price"),
            ({"id": "second", "stock": 5}, "MXN price"),
            ({"id": "second", "stock": True, "price": 89500}, "availability"),
        ]
        for variant, reason in invalid_offers:
            with self.subTest(reason=reason, variant=variant):
                self.fetch.return_value = response([FIRST, dict(SECOND, variants=[variant])])
                with self.assertRaisesRegex(mesa_errante.CatalogError, reason):
                    self.discover()
                with self.assertRaisesRegex(mesa_errante.CatalogError, reason):
                    update_confirmed_store_items(self.repository, store_ids=[108])
                self.assertEqual(list(self.repository.rows.values()), original)
                self.assertEqual(self.repository.groups, [])

    def test_bad_or_inconsistent_feed_fails_before_discovery_writes(self):
        invalid_responses = [
            None, FetchResult(mesa_errante.CATALOG_URL, "", 503), FetchResult(mesa_errante.CATALOG_URL, "[", 200),
            FetchResult(mesa_errante.CATALOG_URL, json.dumps([FIRST]), 206),
            response([]), response({"products": [FIRST]}), response([FIRST, dict(SECOND, variants=[])]),
            response([FIRST, dict(FIRST, title="Conflicting item")]),
            response([FIRST, dict(SECOND, variants=[{"price": 100}])]),
            response([FIRST, dict(SECOND, active="true")]),
        ]
        for invalid in invalid_responses:
            with self.subTest(response=invalid):
                self.fetch.return_value = invalid
                with self.assertRaises(mesa_errante.CatalogError):
                    self.discover()
                self.assertEqual(self.repository.groups, [])
                self.classifier.assert_not_called()

    def test_direct_refresh_uses_a_store_scoped_cache_with_expiry(self):
        clock = Mock(return_value=1)
        catalog = mesa_errante.CatalogRefresher(clock=clock)
        first = DiscoveryItemCandidateRecord(108, f"{STORE_URL}#producto/primero", "Old title")
        second = DiscoveryItemCandidateRecord(108, SECOND_URL, "Old title")

        def refresh(row):
            return refresh_confirmed_store_item_candidate(row, platform="custom", mesa_catalog=catalog)

        first_page = refresh(first)
        self.assertIsInstance(first_page, SkuPage)
        self.assertEqual([r.source_url for r in first_page.variants], [first.source_url, first.source_url])
        self.assertEqual(refresh(second).variants[0].price, "890.00")
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(refresh(replace(second, store_id=109)).variants[0].store_id, 109)
        self.assertEqual(self.fetch.call_count, 2)
        clock.return_value += mesa_errante.CATALOG_TTL_SECONDS
        self.fetch.return_value = FetchResult(mesa_errante.CATALOG_URL, "", 503)
        with self.assertRaisesRegex(mesa_errante.CatalogError, "HTTP 503"):
            refresh(replace(second, store_id=109))
        self.assertEqual(self.fetch.call_count, 3)
        self.html.assert_not_called()

    def test_failed_cache_expires_and_never_returns_stale_offers(self):
        clock = Mock(return_value=1)
        catalog = mesa_errante.CatalogRefresher(clock=clock)
        record = DiscoveryItemCandidateRecord(108, FIRST_URL, "Old title")
        self.assertTrue(catalog.refresh(record))
        clock.return_value += mesa_errante.CATALOG_TTL_SECONDS
        self.fetch.return_value = FetchResult(mesa_errante.CATALOG_URL, "[", 200)
        for _ in range(2):
            with self.assertRaisesRegex(mesa_errante.CatalogError, "invalid JSON"):
                catalog.refresh(record)
        self.assertEqual(self.fetch.call_count, 2)
        clock.return_value += mesa_errante.CATALOG_FAILURE_TTL_SECONDS
        self.fetch.return_value = response([FIRST])
        self.assertTrue(catalog.refresh(record))
        self.assertEqual(self.fetch.call_count, 3)

    def test_manual_updater_refreshes_both_routes_and_all_siblings_from_one_read(self):
        self.discover()
        self.repository.groups.clear()
        self.fetch.reset_mock()
        self.fetch.return_value = response([
            dict(FIRST, variants=[FIRST["variants"][0], dict(FIRST["variants"][1], stock=5, available=True)]), SECOND,
        ])
        sitemap = Mock(verified_store_ids=(108,))
        records = update_confirmed_store_items(self.repository, store_ids=[108], sitemap_checker=sitemap)
        self.assertEqual({row.source_url for row in records}, {FIRST_URL, SECOND_URL})
        self.assertEqual(len(self.repository.groups), 2)
        self.assertEqual(len(self.repository.written), 2)
        self.assertEqual(self.repository.rows[2].availability, "available")
        self.assertEqual(self.repository.rows[2].item_id, 102)
        self.fetch.assert_called_once()
        sitemap.contains.assert_not_called()
        self.html.assert_not_called()

    def test_continuous_updater_reuses_feed_and_leaves_absent_or_failed_items_alone(self):
        first, deluxe, second = self.discover()
        self.repository.groups.clear()
        self.fetch.reset_mock()
        catalog = mesa_errante.CatalogRefresher()
        sitemap = Mock(verified_store_ids=(108,))
        self.process_claim(first, catalog, sitemap).wait_before_request.assert_called_once_with(mesa_errante.CATALOG_URL)
        self.process_claim(second, catalog, sitemap).wait_before_request.assert_not_called()
        self.fetch.assert_called_once()
        self.assertEqual(self.repository.rows[deluxe.store_item_id].item_id, deluxe.item_id)

        self.fetch.return_value = response([FIRST])
        self.process_claim(second, mesa_errante.CatalogRefresher(), sitemap)
        self.fetch.return_value = FetchResult(mesa_errante.CATALOG_URL, "", 404)
        self.process_claim(second, mesa_errante.CatalogRefresher(), sitemap)
        self.assertEqual(len(self.repository.groups), 2)
        self.assertEqual(len(self.repository.written), 2)
        self.assertIn("did not contain product", self.repository.failed[0]["error"])
        self.assertIn("HTTP 404", self.repository.failed[1]["error"])
        self.assertEqual(self.repository.failed[1]["http_status"], 404)
        self.assertEqual(self.repository.rows[second.store_item_id].availability, "out_of_stock")
        sitemap.contains.assert_not_called()
        self.html.assert_not_called()

    def test_continuous_updater_preserves_missing_claim_and_refreshes_returned_sibling(self):
        first, deluxe, _ = self.discover()
        catalog = mesa_errante.CatalogRefresher()
        self.fetch.return_value = response([dict(FIRST, variants=[dict(FIRST["variants"][1], stock=5, available=True)])])
        self.process_claim(first, catalog, Mock())
        self.assertEqual(self.repository.written, [])
        self.assertIs(self.repository.rows[first.store_item_id], first)
        self.assertIn("first-base", self.repository.failed[0]["error"])
        self.assertEqual(self.repository.rows[deluxe.store_item_id].availability, "available")
        self.assertEqual(self.repository.rows[deluxe.store_item_id].item_id, deluxe.item_id)

    def test_continuous_updater_records_http_status_and_reuses_failed_catalog(self):
        first, _, second = self.discover()
        self.fetch.reset_mock()
        self.fetch.return_value = FetchResult(mesa_errante.CATALOG_URL, "", 503, retry_after_seconds=60)
        catalog = mesa_errante.CatalogRefresher()
        self.process_claim(first, catalog, Mock()).wait_before_request.assert_called_once_with(mesa_errante.CATALOG_URL)
        self.process_claim(second, catalog, Mock()).wait_before_request.assert_not_called()
        self.fetch.assert_called_once()
        self.assertEqual(self.repository.written, [])
        self.assertEqual([failure["http_status"] for failure in self.repository.failed], [503, 503])
        with self.assertRaises(mesa_errante.CatalogError) as cached:
            catalog.refresh(second)
        self.assertEqual(cached.exception.retry_after_seconds, 60)

    def test_manual_mixed_run_continues_after_missing_handle_and_variant(self):
        first, deluxe, second = self.discover()
        missing = replace(second, store_item_id=10, source_url=f"{mesa_errante.STOREFRONT}#producto/ausente")
        other = replace(second, store_item_id=11, store_id=99, source_url=OTHER_URL, identity_sku=None)
        self.repository.rows[10] = missing
        self.repository.rows[11] = other
        self.repository.list_confirmed_boardgame_item_candidates = Mock(return_value=[missing, first, deluxe, second, other])
        self.fetch.reset_mock()
        self.fetch.return_value = response([
            dict(FIRST, variants=[dict(FIRST["variants"][1], price=99000)]),
            dict(SECOND, variants=[dict(SECOND["variants"][0], stock=2, available=True)]),
        ])
        trace = Mock()
        with (patch("ludora.product_crawler.random.shuffle"),
              patch("ludora.product_crawler._fetch_detail_candidate", return_value=replace(other, price="290.00")) as detail):
            records = update_confirmed_store_items(self.repository, trace_logger=trace)
        self.assertEqual([record.store_item_id for record in records], [10, first.store_item_id, second.store_item_id, 11])
        self.assertEqual([record.store_item_id for record in self.repository.written], [second.store_item_id, 11])
        self.assertIs(self.repository.rows[missing.store_item_id], missing)
        self.assertIs(self.repository.rows[first.store_item_id], first)
        self.assertEqual(self.repository.rows[deluxe.store_item_id].price, "990.00")
        self.assertEqual(self.repository.rows[second.store_item_id].availability, "available")
        errors = [call.kwargs["error"] for call in trace.log.call_args_list if call.args[0] == "item_update.item.failed"]
        self.assertEqual(len(errors), 2)
        self.assertIn("ausente", errors[0])
        self.assertIn("first-base", errors[1])
        self.fetch.assert_called_once()
        detail.assert_called_once()

    def test_manual_mixed_run_skips_failed_catalog_and_updates_other_store(self):
        first, _, second = self.discover()
        other = replace(second, store_item_id=11, store_id=99, source_url=OTHER_URL, identity_sku=None)
        self.repository.rows[11] = other
        self.repository.list_confirmed_boardgame_item_candidates = Mock(return_value=[first, second, other])
        self.repository.groups.clear()
        self.fetch.reset_mock()
        self.fetch.return_value = FetchResult(mesa_errante.CATALOG_URL, "", 503)
        trace = Mock()
        with (patch("ludora.product_crawler.random.shuffle"),
              patch("ludora.product_crawler._fetch_detail_candidate", return_value=replace(other, price="290.00")) as detail):
            records = update_confirmed_store_items(self.repository, trace_logger=trace)
        self.assertEqual([record.store_item_id for record in records], [11])
        self.assertEqual(self.repository.groups, [])
        self.assertEqual(self.repository.written[0].price, "290.00")
        failures = [call.kwargs for call in trace.log.call_args_list if call.args[0] == "item_update.store.catalog_failed"]
        self.assertEqual([failure["status_code"] for failure in failures], [503])
        self.fetch.assert_called_once()
        detail.assert_called_once()
