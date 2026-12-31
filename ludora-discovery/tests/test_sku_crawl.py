import sys
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.cancellation import OperationCancelled
from ludora.continuous_update_worker import _process_claim
from ludora.database import ClaimedStoreItemUpdate, ItemCandidateUpsertResult
from ludora.models import DiscoveryItemCandidateRecord
from ludora.operations import _StoreItemDiscoveryTrackingRepository
from ludora.product_crawler import crawl_listing_candidates, update_confirmed_store_item_details
from ludora.sitemap_discovery import SiteProtectionBlocked
from ludora.sku_identity import VariantReconciliationDeferred, reconcile_snapshot
from ludora.webfetch import FetchResult
from test_el_duende_variants import URL, RETAIL, BIG_BOX, page


THIRD = dict(RETAIL, sku="003.abc", editionNote="Mini", language="en")
OLD = "https://www.elduende.com.mx/product/old"


def item(key=None, url=URL):
    return DiscoveryItemCandidateRecord(
        store_id=24, store_item_id=50, source_url=url, store_sku=key or RETAIL["sku"],
        identity_sku=key, title="Pirates", listing_status="LISTED", item_id=876, is_boardgame=True,
        is_boardgame_confirmed=True, price="50.00", availability="available", processed_at="now",
    )


class Repository:
    """In-memory contract for the crawler. Persistence is tested with cursors separately."""

    def __init__(self, *rows):
        self.rows = {r.store_item_id: r for r in rows}
        self.groups = []
        self.written = []
        self.failed = []
        self.redirects = []
        self.probes = 0
        self.progress = []

    def sku_discovery_urls(self, store_id, discovered_urls=None):
        self.probes += 1
        return {r.source_url: bool(r.identity_sku) for r in self.rows.values()}

    def discovery_url_exists(self, store_id, source_url):
        return any(r.source_url == source_url for r in self.rows.values())

    def observe_discovery_pair(self, store_id, source_url, target_url, identity_sku=None):
        return self.get_completed_discovery_pair_id(store_id, source_url, target_url, identity_sku) is not None

    def get_completed_discovery_pair_id(self, store_id, source_url, target_url, identity_sku=None):
        origin = source_url if source_url != target_url else None
        return next((i for i, r in self.rows.items() if r.source_url == target_url and r.identity_sku == identity_sku
                     and r.source_url_origin == origin and r.processed_at and not r.processing_error), None)

    def reconcile_url_skus(self, variants, *, existing_record=None, complete_snapshot=True, **kwargs):
        self.groups.append((variants, existing_record, kwargs))
        target = variants[0].source_url
        snapshot = reconcile_snapshot(
            variants, [r for r in self.rows.values() if r.source_url == target], complete_snapshot=complete_snapshot,
        )
        refreshed = None
        for previous, current in snapshot.refreshes:
            self.rows[previous.store_item_id] = current
            if previous is existing_record:
                refreshed = current
        if existing_record and existing_record.source_url != target:
            match = next((row for row in variants if row.store_sku == existing_record.store_sku), None)
            if match:
                existing_record.identity_sku = match.identity_sku
            else:
                refreshed = replace(existing_record, availability="unavailable")
        return snapshot.pending, refreshed

    def prepare_discovery_pair(self, row):
        previous = next((r for r in self.rows.values() if r.source_url == row.source_url
                         and r.source_url_origin == row.source_url_origin and r.identity_sku == row.identity_sku), None)
        candidate_id = previous.store_item_id if previous else max(self.rows, default=0) + 1
        row.store_item_id = candidate_id
        self.rows[candidate_id] = row
        return ItemCandidateUpsertResult(candidate_id, "PENDING", None, True, created=not previous,
                                         activate_if_ready=True)

    def complete_discovery_pair(self, candidate_id, **kwargs):
        self.rows[candidate_id].processed_at = "now"
        return True

    def update_store_item_discovery_progress(self, **kwargs):
        self.progress.append(kwargs)

    def list_store_item_discovery_sources(self, **kwargs):
        return [SimpleNamespace(store_id=24, platform="custom", store_name="El Duende")]

    def list_confirmed_boardgame_item_candidates(self, **kwargs):
        return list(self.rows.values())

    def update_item_candidate_price_availability(self, original, refreshed, **kwargs):
        self.written.append(refreshed)
        return SimpleNamespace(changed=True)

    complete_claimed_store_item_update = update_item_candidate_price_availability

    def fail_claimed_store_item_update(self, original, **kwargs):
        self.failed.append(kwargs)

    def complete_item_update_redirect(self, original, target, **kwargs):
        self.redirects.append((original, self.rows[target], kwargs))
        return SimpleNamespace(changed=True)


class SkuCrawlTests(unittest.TestCase):
    def setUp(self):
        self.classified = []
        self.matched = []
        self.reject = self.failure = None

    def classify(self, row):
        self.classified.append(row.identity_sku)
        row.is_boardgame = row.identity_sku != self.reject
        return row

    def process_candidate(self, candidate_id, row):
        self.assertIsNone(row.item_id)
        self.assertEqual(row.listing_status, "PENDING")
        if row.identity_sku == self.failure and self.failure is not None:
            row.processing_error = "match failed"
            raise RuntimeError("match failed")
        if row.is_boardgame:
            row.item_id = candidate_id + 200
            row.listing_status = "LISTED"
            self.matched.append(row.identity_sku)

    def discover(self, repo, html, *, source=URL, fetch_count=1, browser=None):
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(URL, html)) as fetch:
            records = crawl_listing_candidates(
                [DiscoveryItemCandidateRecord(24, source, "Pirates") for _ in range(2)],
                _StoreItemDiscoveryTrackingRepository(repo, "test"), source_listing_url="sitemap",
                item_classifier=self.classify, item_processor=self, browser_fetcher=browser)
        self.assertEqual(fetch.call_count, fetch_count)
        return records

    def update(self, repo, html, *, manual=False, browser=None, claim_id=50):
        with (patch("ludora.product_crawler.fetch_html", return_value=FetchResult(URL, html)) as fetch,
              patch("ludora.operations._resolve_item_classifier", return_value=self.classify),
              patch("ludora.operations.AdminItemMatcher", return_value=self)):
            if manual:
                update_confirmed_store_item_details(
                    repo, request_throttle=Mock(cooldown_remaining=Mock(return_value=0.0)),
                    browser_fetch_enabled=bool(browser), browser_fetcher=browser)
            else:
                claim = ClaimedStoreItemUpdate(91, 0, "lease", "custom", repo.rows[claim_id], 0, "El Duende")
                _process_claim(browser_fetcher=browser, claim=claim, item_title_extractor=None, job_id=16,
                               repository=repo, request_headers_provider=None, run_id="test", worker_id="worker",
                               trace_logger=Mock(), throttle=Mock())
            fetch.assert_called_once()

    def test_discovery_revisits_once_and_processes_only_new_skus(self):
        repo = Repository()
        self.assertEqual(len(self.discover(repo, page(RETAIL, BIG_BOX))), 2)
        self.assertEqual(repo.progress[-1]["new_items"], 2)
        self.assertEqual(self.discover(repo, page(BIG_BOX, RETAIL)), [])
        self.assertEqual(len(self.discover(repo, page(BIG_BOX, THIRD, RETAIL))), 1)
        self.assertEqual(repo.probes, 3)
        self.assertEqual(repo.progress[-1]["new_items"], 1)
        self.assertEqual(self.classified, self.matched)
        self.assertEqual(self.matched, [r["sku"] for r in (RETAIL, BIG_BOX, THIRD)])

    def test_ordinary_single_stays_url_based_and_known_url_still_skips(self):
        repo = Repository()
        row, = self.discover(repo, page(RETAIL))
        self.assertIsNone(row.identity_sku)
        repo.sku_discovery_urls = lambda store_id, discovered_urls: {}
        self.assertEqual(self.discover(repo, page(RETAIL), fetch_count=0), [])
        self.assertFalse(repo.groups)

    def test_legacy_row_and_rejected_sibling_keep_their_reviews(self):
        repo = Repository(item(), replace(item(BIG_BOX["sku"]), store_item_id=51,
                                          listing_status="REJECTED", store_active=False))
        self.discover(repo, page(RETAIL, BIG_BOX, THIRD))
        self.assertEqual((repo.rows[50].item_id, repo.rows[50].identity_sku), (876, RETAIL["sku"]))
        self.assertFalse(repo.rows[51].store_active)
        self.assertEqual(self.matched, [THIRD["sku"]])

    def test_failure_and_rejection_are_isolated_and_only_failed_sku_retries(self):
        self.failure, self.reject = BIG_BOX["sku"], RETAIL["sku"]
        repo = Repository()
        self.discover(repo, page(BIG_BOX, RETAIL, THIRD))
        self.assertEqual(self.matched, [THIRD["sku"]])
        self.failure = None
        self.discover(repo, page(THIRD, RETAIL, BIG_BOX))
        self.assertEqual(self.matched, [THIRD["sku"], BIG_BOX["sku"]])
        self.assertEqual(self.classified.count(RETAIL["sku"]), 1)

    def test_cancellation_and_store_failures_stop_group(self):
        for error in (OperationCancelled, SiteProtectionBlocked):
            self.classify = Mock(side_effect=error())
            with self.assertRaises(error):
                self.discover(Repository(), page(RETAIL, BIG_BOX))
            self.classify.assert_called_once()

    def test_failed_classifier_allows_the_other_sku_and_retries_next_visit(self):
        classify = self.classify
        self.classify = Mock(side_effect=[RuntimeError("classifier timeout"), None])
        repo = Repository()
        self.discover(repo, page(BIG_BOX, RETAIL))
        self.assertEqual([r.identity_sku for r in repo.rows.values()], [RETAIL["sku"]])
        self.classify = classify
        self.discover(repo, page(RETAIL, BIG_BOX))
        self.assertEqual(self.classified, [BIG_BOX["sku"]])

    def test_shared_url_with_a_live_lease_does_not_start_processing(self):
        repo = Repository(item())
        repo.reconcile_url_skus = Mock(side_effect=VariantReconciliationDeferred("busy"))
        self.assertFalse(self.discover(repo, page(BIG_BOX, RETAIL)))
        self.update(repo, page(BIG_BOX, RETAIL))
        self.assertFalse(repo.written or self.classified)
        self.assertEqual(repo.failed[-1]["error"], "busy")

    def test_manual_and_continuous_removal_defer_without_stopping_the_worker(self):
        for manual in (True, False):
            repo = Repository(item(RETAIL["sku"]))
            removal = Mock(side_effect=VariantReconciliationDeferred("busy"))
            repo.mark_item_candidate_inactive = removal
            repo.deactivate_claimed_store_item_update = removal
            self.update(repo, "<h1>Producto no encontrado</h1>", manual=manual)
            removal.assert_called_once()
            self.assertEqual(repo.rows[50].availability, "available")
            if not manual:
                self.assertEqual(repo.failed[0]["error"], "busy")

    def test_manual_sitemap_removal_defers_without_mutation(self):
        repo = Repository(item(RETAIL["sku"]))
        repo.mark_item_candidate_sitemap_missing = Mock(side_effect=VariantReconciliationDeferred("busy"))
        checker = SimpleNamespace(verified_store_ids=(24,), contains=lambda *_args, **_kwargs: False)
        result = update_confirmed_store_item_details(repo, sitemap_checker=checker)
        self.assertEqual(result.updated_items, 0)
        self.assertEqual(repo.rows[50].availability, "available")

    def test_concurrent_upsert_defers_only_the_affected_sku(self):
        repo = Repository()
        prepare = repo.prepare_discovery_pair

        def overlap(row):
            if row.identity_sku == BIG_BOX["sku"]:
                raise VariantReconciliationDeferred("another worker acquired this SKU")
            return prepare(row)

        repo.prepare_discovery_pair = overlap
        rows = self.discover(repo, page(BIG_BOX, RETAIL))
        self.assertEqual(self.matched, [RETAIL["sku"]])
        self.assertEqual([row.identity_sku for row in rows], [RETAIL["sku"]])

    def test_discovered_redirect_and_destination_share_one_fetch(self):
        repo = Repository()
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(URL, page(RETAIL, BIG_BOX))) as fetch:
            rows = crawl_listing_candidates(
                [DiscoveryItemCandidateRecord(24, url, "Pirates") for url in (OLD, URL, URL + "#buy")],
                repo, source_listing_url="sitemap", item_classifier=self.classify, item_processor=self)
        self.assertEqual(len(rows), 2)
        fetch.assert_called_once()

    def test_sku_loss_on_a_keyed_page_never_creates_a_generic_candidate(self):
        repo = Repository(item(RETAIL["sku"]))
        self.assertFalse(self.discover(repo, '<h1>Generic product</h1>'))
        self.update(repo, '<h1>Generic product</h1>')
        self.assertFalse(repo.written or self.classified)
        self.assertTrue(repo.failed)

    def test_discovery_redirect_and_incomplete_response(self):
        repo = Repository()
        self.discover(repo, page(RETAIL, count=2), source=OLD)
        self.assertEqual(repo.groups, [])
        self.discover(repo, page(RETAIL, BIG_BOX), source=OLD)
        self.assertEqual({(r.source_url_origin, r.source_url) for r in repo.rows.values()}, {(OLD, URL)})

    def test_both_updaters_reconcile_once_and_process_new_skus(self):
        for manual in (True, False):
            with self.subTest(manual=manual):
                self.setUp()
                repo = Repository(item(RETAIL["sku"]), replace(item(BIG_BOX["sku"]), store_item_id=51))
                self.update(repo, page(BIG_BOX, THIRD, RETAIL), manual=manual)
                self.assertFalse(repo.failed)
                self.assertEqual(len(repo.groups), 1)
                self.assertEqual(repo.groups[0][2].get("lease_token"), None if manual else "lease")
                self.assertEqual(self.classified, [THIRD["sku"]])
                self.assertEqual(self.matched, [THIRD["sku"]])
                row, = repo.written
                self.assertEqual((row.store_item_id, row.price, row.item_id), (50, "990.00", 876))
                self.assertEqual(repo.rows[51].availability, "out_of_stock")

    def test_continuous_promotes_legacy_and_does_not_cross_skus_after_removal(self):
        repo = Repository(item())
        self.update(repo, page(BIG_BOX, RETAIL))
        self.assertEqual(self.classified, [BIG_BOX["sku"]])
        self.assertEqual(repo.written[-1].identity_sku, RETAIL["sku"])
        self.update(repo, page(BIG_BOX))
        self.assertEqual((repo.written[-1].availability, repo.written[-1].store_sku),
                         ("unavailable", RETAIL["sku"]))
        self.update(repo, page(RETAIL, BIG_BOX), claim_id=51)
        self.assertEqual((repo.rows[50].availability, repo.rows[50].price), ("available", "990.00"))

    def test_changed_single_sku_uses_its_own_history(self):
        repo = Repository(item())
        self.update(repo, page(BIG_BOX))
        self.assertEqual((repo.written[0].identity_sku, repo.written[0].availability),
                         (RETAIL["sku"], "unavailable"))
        self.assertEqual(self.matched, [BIG_BOX["sku"]])
        self.assertEqual(repo.rows[51].price, "2180.00")

    def test_corrected_upc_stays_unkeyed_on_later_refreshes_despite_truncated_json_ld(self):
        html = page(dict(RETAIL, sku="035756007003")).replace(BIG_BOX["sku"], "35756007003")
        repo = Repository(replace(item(), store_sku="35756007003"))
        for _ in range(2):
            self.update(repo, html)
            self.assertFalse(repo.failed)
            self.assertEqual((repo.rows[50].store_sku, repo.rows[50].identity_sku), ("035756007003", None))
        self.assertFalse(self.classified)
        self.assertEqual(len(repo.written), 2)

    def test_manual_redirect_skips_already_reconciled_destination_in_queue(self):
        for destination in ((RETAIL, BIG_BOX), (BIG_BOX,), (RETAIL,)):
            with self.subTest(destination=destination):
                repo = Repository(item(RETAIL["sku"], OLD),
                                  replace(item(destination[0]["sku"]), store_item_id=51))
                self.update(repo, page(*destination), manual=True)
                self.assertEqual(len(repo.groups), 1)
                self.assertEqual(repo.rows[51].price, destination[0]["price"]["amount"])
                if RETAIL in destination:
                    self.assertEqual(repo.redirects[0][1].store_sku, RETAIL["sku"])
                    self.assertEqual(repo.redirects[0][1].source_url_origin, OLD)
                else:
                    self.assertFalse(repo.redirects)

    def test_redirect_lookup_checks_only_the_destination(self):
        repo = Repository(item(None, OLD), replace(item(RETAIL["sku"]), store_item_id=51))
        repo.sku_discovery_urls = Mock(wraps=repo.sku_discovery_urls)
        self.update(repo, page(RETAIL))
        repo.sku_discovery_urls.assert_called_once_with(24, {URL})
        self.assertEqual(repo.redirects[0][1].identity_sku, RETAIL["sku"])

    def test_manual_redirect_that_could_not_reconcile_does_not_skip_destination(self):
        repo = Repository(item(RETAIL["sku"], OLD), replace(item(RETAIL["sku"]), store_item_id=51))
        reconcile = repo.reconcile_url_skus

        def defer_origin(variants, *, existing_record, **kwargs):
            if existing_record.source_url == OLD:
                raise VariantReconciliationDeferred("busy")
            return reconcile(variants, existing_record=existing_record, **kwargs)

        repo.reconcile_url_skus = defer_origin
        with patch("ludora.product_crawler.fetch_html", return_value=FetchResult(URL, page(RETAIL))) as fetch:
            update_confirmed_store_item_details(
                repo, request_throttle=Mock(cooldown_remaining=Mock(return_value=0.0)))
        self.assertEqual([call.args[0] for call in fetch.call_args_list], [OLD, URL])
        self.assertEqual(repo.written[0].store_item_id, 51)

    def test_reconciled_single_target_with_url_identity_waits_for_redirect_finalization(self):
        repo = Repository(item(RETAIL["sku"], OLD))

        def keep_single_unkeyed(variants, *, existing_record, **kwargs):
            variants[0].identity_sku = existing_record.identity_sku = None
            return variants, None

        repo.reconcile_url_skus = keep_single_unkeyed
        repo.complete_discovery_pair = Mock(wraps=repo.complete_discovery_pair)
        self.update(repo, page(RETAIL), manual=True)
        repo.complete_discovery_pair.assert_not_called()
        self.assertEqual(repo.redirects[0][1].store_sku, RETAIL["sku"])
        self.assertTrue(repo.redirects[0][2]["activate_if_ready"])

    def test_unidentifiable_generic_row_stays_hidden_in_both_update_paths(self):
        for manual in (True, False):
            with self.subTest(manual=manual):
                repo = Repository(replace(item(), store_sku=""))
                self.update(repo, page(RETAIL, BIG_BOX), manual=manual)
                self.assertFalse(repo.written[0].store_active)
                self.assertEqual(repo.written[0].availability, "unavailable")
                self.assertEqual(len(repo.rows), 3)

    def test_discovery_recovers_unavailable_item_without_reclassifying(self):
        repo = Repository(replace(item(RETAIL["sku"]), availability="unavailable"))
        self.discover(repo, page(RETAIL))
        self.assertEqual(repo.rows[50].availability, "available")
        self.assertEqual(repo.rows[50].item_id, 876)
        self.assertFalse(self.classified)

    def test_partial_data_retries_with_browser_and_preserves_prior_values_on_failure(self):
        repo = Repository(item(RETAIL["sku"]))
        self.update(repo, page(BIG_BOX, count=2))
        self.assertTrue(repo.failed)
        self.assertFalse(repo.groups or repo.written)
        browser = Mock(return_value=FetchResult(URL, page(BIG_BOX, RETAIL)))
        self.update(repo, page(BIG_BOX, count=2), browser=browser)
        browser.assert_called_once()
        self.assertEqual(repo.written[-1].price, "990.00")

    def test_redirect_finalizes_only_exact_sku_and_handles_sibling_only_target(self):
        for manual in (True, False):
            with self.subTest(manual=manual):
                repo = Repository(item(RETAIL["sku"], OLD))
                self.update(repo, page(BIG_BOX, RETAIL), manual=manual)
                self.assertFalse(repo.failed)
                self.assertEqual(repo.redirects[0][1].identity_sku, RETAIL["sku"])
                self.assertEqual({r.source_url_origin for r in repo.groups[0][0]}, {OLD})
                repo = Repository(item(RETAIL["sku"], OLD))
                self.update(repo, page(BIG_BOX), manual=manual)
                self.assertFalse(repo.redirects)
                self.assertEqual(repo.written[0].availability, "unavailable")
