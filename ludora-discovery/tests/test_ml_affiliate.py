import json
import sys
import unittest
from dataclasses import replace
from html import escape
from pathlib import Path
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora import ml_affiliate as ml
from ludora.browser_fetch import BrowserTextFetcher
from ludora.cancellation import CancellationToken, OperationCancelled
from ludora.continuous_update_worker import _log_claim_started, _process_claim
from ludora.database import ClaimedStoreItemUpdate, ItemCandidateUpsertResult, StoreItemDiscoverySource
from ludora.inventory import collect_store_inventory, update_confirmed_store_items
from ludora.models import DiscoveryItemCandidateRecord
from ludora.webfetch import FetchResult

SHARE = "https://meli.la/test123"
LIST = "https://www.mercadolibre.com.mx/social/example/lists/491e6cae-32d1-4b14-9478-10cddb60ab8b"
SECOND_LIST = LIST.rsplit("/", 1)[0] + "/second"
MULTI = f"{SHARE}, {SECOND_LIST}"
MATCH = ("https://www.mercadolibre.com.mx/devir-match-juego-de-mesa-en-espanol/p/MLM50185464"
         "?matt_tracing_id=example&matt_event_ts=123&matt_d2id=abc%2Fdef"
         "#polycard_client=social-profile-middleend&source=lists&type=product&tracking_id=example"
         "&wid=MLM4206181256&sid=storefronts")
SHUFFLER = ("https://articulo.mercadolibre.com.mx/MLM-5961027308-barajador-automatico-de-cartas-_JM"
            "?matt_tracing_id=test#source=lists&type=item&tracking_id=other&sid=storefronts")
IMAGE = "https://http2.mlstatic.com/D_123-MLM.webp"
TITLE = "Devir Match Juego De Mesa En Español Por Devir"


def card(href=MATCH, title=TITLE, whole="273", cents="42", suffix=""):
    return f"""
    <div class="poly-card poly-card--grid">
      <div><img class="poly-component__picture" src="data:blank" data-src="{IMAGE}"></div>
      <a href="{escape(href)}" class="poly-component__title">{title}</a>
      <div class="poly-component__price">
        <s aria-label="Antes: 279 pesos mexicanos"><span>279</span></s>
        <div class="poly-price__current">
          <span class="andes-money-amount" aria-label="Ahora: {whole} pesos mexicanos con {cents} centavos">
            <span class="andes-money-amount__fraction">{whole}</span>
            <span class="andes-money-amount__cents">{cents}</span>
          </span>
          <span>2% OFF</span>
        </div>
      </div>
      <div class="poly-component__installments">12 meses de
        <span aria-label="24 pesos mexicanos">24</span>
      </div>
      {suffix}
    </div>
    """


def snapshot(html, total=2, url=LIST):
    return FetchResult(url, f'<script>window.page={{"totalItems":{total},"limit":16}}</script>{html}')


def empty_snapshot(list_id=LIST.rsplit("/", 1)[-1], **changes):
    props = {"siteId": "MLM", "listName": "Juegos", "listId": list_id,
             "totalItems": 0, "polycards": [], **changes}
    context = json.dumps({"appProps": {"pageProps": props}})
    return FetchResult(LIST, f'<script nonce="abc">_n.ctx.r={context};window.loaded=true;</script>')


def pager(href, *, disabled=False):
    state = " andes-pagination__button--disabled" if disabled else ""
    rel = ' rel="next"' if disabled else ""
    return f"""
    <div class="aff-social-pagination__container">
      <ul class="andes-pagination andes-pagination--large">
        <li class="andes-pagination__button andes-pagination__button--next{state}">
          <a class="andes-pagination__link" href="{escape(href)}"{rel}>
            <span class="andes-pagination__arrow-title">Siguiente</span>
          </a>
        </li>
        <li class="andes-pagination__button"><a class="andes-pagination__link" href="?page=1">1</a></li>
      </ul>
    </div>
    <li class="andes-pagination__button--next"><a class="andes-pagination__link" href="?other">Other</a></li>
    """


def offer(sku="MLM4206181256"):
    return DiscoveryItemCandidateRecord(
        store_id=7, store_item_id=71, source_url=MATCH.replace("example", "previous"), title="Match",
        original_title=TITLE, source_listing_url=LIST, store_sku=sku, item_id=12, listing_status="LISTED",
        price="275.15", price_source=ml.PLATFORM, language="en", is_boardgame=True, is_boardgame_confirmed=True,
    )


def claim(record):
    return ClaimedStoreItemUpdate(
        attempt_id=5, consecutive_failures=0, lease_token="lease", platform=ml.PLATFORM,
        record=record, store_consecutive_429s=0, store_name="ML", website_url=SHARE,
    )


class AffiliateBrowserTests(unittest.TestCase):
    def setUp(self):
        self.page = Mock(url=LIST)
        self.page.content.return_value = card()
        self.session = self.page.context.new_cdp_session.return_value
        self.session.send.return_value = {"frameTree": {"frame": {"id": "main"}}}
        self.trace = Mock()
        self.fetcher = BrowserTextFetcher(affiliate_list_only=True, trace_logger=self.trace)
        self.fetcher._context = self.page.context
        self.fetcher._context.new_page.return_value = self.page

    def request(self, url, frame="main", method="GET"):
        paused = self.session.on.call_args.args[1]
        paused({"requestId": "abc", "frameId": frame, "request": {"url": url, "method": method}})
        return self.session.send.call_args.args[0]

    def test_uses_clean_context_without_generic_launch_overrides(self):
        env = {"DISPLAY": ":17", "XAUTHORITY": "/proc/123/fd/4"}
        with (
            patch("playwright.sync_api.sync_playwright") as playwright,
            patch("ludora.browser_fetch.affiliate_display") as display,
        ):
            display.return_value.__enter__.return_value = env
            launch = playwright.return_value.start.return_value.chromium.launch
            with BrowserTextFetcher(affiliate_list_only=True):
                self.assertEqual(launch.call_args.kwargs["args"], [])
                self.assertFalse(launch.call_args.kwargs["headless"])
                self.assertIs(launch.call_args.kwargs["env"], env)
                self.assertEqual(launch.call_args.kwargs["timeout"], 30_000)
                create = launch.return_value.new_context
                create.assert_called_once_with(locale="es-MX", service_workers="block")
                create.return_value.add_init_script.assert_not_called()
                display.return_value.__exit__.assert_not_called()
            launch.return_value.close.assert_called_once()
            display.return_value.__exit__.assert_called_once()

    def test_affiliate_launch_failure_stops_driver_and_private_display(self):
        with (
            patch("playwright.sync_api.sync_playwright") as playwright,
            patch("ludora.browser_fetch.affiliate_display") as display,
        ):
            driver = playwright.return_value.start.return_value
            driver.chromium.launch.side_effect = RuntimeError("Chrome startup failed")
            with self.assertRaisesRegex(RuntimeError, "Chrome startup failed"):
                with BrowserTextFetcher(affiliate_list_only=True):
                    self.fail("A failed launch must not start navigation")
            driver.stop.assert_called_once()
            display.return_value.__exit__.assert_called_once()

    def test_other_stores_remain_headless_and_do_not_open_a_private_display(self):
        with (
            patch("playwright.sync_api.sync_playwright") as playwright,
            patch("ludora.browser_fetch.affiliate_display") as display,
        ):
            launch = playwright.return_value.start.return_value.chromium.launch
            with BrowserTextFetcher():
                self.assertTrue(launch.call_args.kwargs["headless"])
                self.assertNotIn("env", launch.call_args.kwargs)
                display.assert_not_called()

    def test_redirects_are_checked_per_hop_and_popups_do_not_navigate(self):
        checks = []
        def navigate(*_args, **_kwargs):
            checks.extend(self.request(target) for target in (
                SHARE, LIST, LIST + "?page=2", LIST.replace("/example/", "/different/"),
                MATCH, SHARE, "https://other.invalid/", "https://www.mercadolibre.com.mx/gz/account-verification",
            ))
            checks.append(self.request(LIST, frame="sub"))
            checks.append(self.request(LIST, method="POST"))
            return Mock(status=200)

        self.page.goto.side_effect = navigate
        before = Mock()
        result = self.fetcher.fetch(SHARE, before_navigation=before)
        self.assertEqual(checks, ["Fetch.continueRequest"] * 3 + ["Fetch.failRequest"] * 7)
        self.assertEqual((result.url, result.status_code, result.text), (LIST, 200, card()))
        before.assert_called_once_with(SHARE)
        self.page.goto.assert_called_once_with(SHARE, wait_until="domcontentloaded", timeout=30_000)
        self.assertIn("poly-price__current", self.page.wait_for_selector.call_args.args[0])
        popup = Mock()
        guard = self.page.context.route.call_args.args[1]
        guard(popup)
        popup.abort.assert_called_once()
        self.page.context.unroute.assert_called_once_with("**/*", guard)
        self.page.close.assert_called_once()

    def test_short_link_request_excludes_fragment_but_stored_url_is_unchanged(self):
        for configured, request in (
            (SHARE + "#fragment", SHARE),
            (SHARE.replace("https://meli.la", "HTTPS://MELI.LA") + "?key=AbC#fragment", SHARE + "?key=AbC"),
        ):
            checks = []

            def navigate(*_args, **_kwargs):
                checks.extend(self.request(target) for target in (
                    request, request.replace("test123", "other"), SHARE + "?key=abc", LIST, request,
                ))
                return Mock(status=200)

            self.page.goto.side_effect = navigate
            with self.subTest(configured=configured), patch("ludora.browser_fetch.create_discovery_browser_fetcher") as factory:
                factory.return_value.__enter__.return_value = self.fetcher
                result = ml.load_list(configured, 7)
                self.assertEqual(checks, ["Fetch.continueRequest", "Fetch.failRequest", "Fetch.failRequest",
                                          "Fetch.continueRequest", "Fetch.failRequest"])
                self.assertEqual(result["MLM4206181256"].source_listing_url, configured)

    def test_waits_for_late_pager_only_when_total_exceeds_rendered_cards(self):
        self.page.goto.return_value = Mock(status=200)
        self.page.locator.return_value.count.return_value = 1
        delayed = snapshot(card() + pager("?page=2#tracking_id=b5")).text
        self.page.content.side_effect = [snapshot(card()).text, delayed, snapshot(card(), total=1).text]
        self.assertEqual(self.fetcher.fetch(LIST).text, delayed)
        self.page.wait_for_selector.assert_called_with(
            ".aff-social-pagination__container .andes-pagination__button--next > a.andes-pagination__link",
            state="attached", timeout=3_000,
        )
        self.page.wait_for_selector.reset_mock()
        self.fetcher.fetch(LIST)
        self.page.wait_for_selector.assert_called_once()
        self.assertIn("poly-price__current", self.page.wait_for_selector.call_args.args[0])

    def test_rate_limit_and_challenge_never_trigger_a_second_navigation(self):
        for status in (429, 403):
            with self.subTest(status=status):
                self.page.goto.reset_mock()
                self.page.goto.return_value = Mock(status=status, headers={"retry-after": "150"})
                result = self.fetcher.fetch(LIST)
                self.assertEqual((result.status_code, result.retry_after_seconds), (status, 150))
                self.page.goto.assert_called_once()
                self.page.wait_for_selector.assert_not_called()
                self.page.content.assert_not_called()

    def test_foreign_navigation_is_rejected_before_goto(self):
        self.assertIsNone(self.fetcher.fetch(MATCH))
        self.page.goto.assert_not_called()
        self.assertIn("list URL", self.fetcher.last_failure["error"])


class AffiliateTests(unittest.TestCase):
    def setUp(self):
        self.factory = self.enter_patch("ludora.browser_fetch.create_discovery_browser_fetcher")
        self.browser = self.factory.return_value.__enter__.return_value
        self.browser.last_failure = None
        self.fetch = self.browser.fetch
        self.enter_patch("ludora.webfetch.urlopen").side_effect = AssertionError("no HTTP fallback")
        self.fetch.return_value = snapshot(
            card() + card(SHUFFLER, "Barajador Automático De Cartas Con Cable Usb Para 2 Mazos", "215", "12")
        )
        self.detail = self.enter_patch("ludora.product_crawler._fetch_detail_candidate")
        self.detail.side_effect = AssertionError("must not fetch individual product pages")
        self.repository = Mock()
        self.repository.list_affiliate_sync_candidates.return_value = []
        self.repository.refresh_affiliate_listings.side_effect = len
        self.repository.discovery_url_exists.return_value = False
        self.repository.prepare_discovery_pair.return_value = ItemCandidateUpsertResult(
            1, "PENDING", None, True, created=True, activate_if_ready=True,
        )
        self.source = StoreItemDiscoverySource(7, "ML", SHARE, ml.PLATFORM)
        self.repository.list_store_item_discovery_sources.return_value = [self.source]
        self.repository.update_item_candidate_with_change_log.return_value.changed = True
        self.trace = Mock()

    def enter_patch(self, target):
        patcher = patch(target)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_discovery_uses_card_anchors_and_real_seller_identity_for_classifier_and_matcher(self):
        processor, classifier = Mock(), Mock()
        match, other = collect_store_inventory(
            SHARE, 7, self.repository, platform=" ML_AFFILIATE ", item_processor=processor,
            item_classifier=classifier, trace_logger=self.trace, browser_sitemap_fetch_enabled=True,
        )
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.fetch.call_args.args, (SHARE,))
        self.factory.assert_called_once_with(
            trace_logger=self.trace, cancellation_token=None, affiliate_list_only=True,
        )
        self.factory.return_value.__exit__.assert_called_once()
        self.assertEqual((match.source_url, match.source_listing_url), (MATCH, SHARE))
        self.assertEqual((match.title, match.store_sku, match.price, match.image_url),
                         (TITLE, "MLM4206181256", "273.42", IMAGE))
        self.assertEqual((match.language, match.language_source), ("es", "title"))
        self.assertEqual((other.source_url, other.store_sku, other.price), (SHUFFLER, "MLM5961027308", "215.12"))
        self.assertEqual(other.language, "")
        for record in (match, other):
            self.assertEqual((record.availability, record.availability_source), ("available", ml.PLATFORM))
        self.assertEqual(classifier.call_args_list, [call(match), call(other)])
        self.assertEqual(processor.process_candidate.call_count, 2)
        self.assertEqual(self.repository.complete_discovery_pair.call_count, 2)
        self.assertFalse(any("detail_fetch" in c.args[0] for c in self.trace.log.call_args_list))
        self.detail.assert_not_called()

    def test_discovery_marks_priced_cards_available_regardless_of_stock_label(self):
        for label in ("Agotado", "Sin stock", "Publicación pausada"):
            with self.subTest(label=label):
                self.fetch.return_value = snapshot(card(suffix=f"<span>{label}</span>"), total=1)
                [record] = collect_store_inventory(SHARE, 7, self.repository, platform=ml.PLATFORM)
                self.assertEqual((record.availability, record.availability_source), ("available", ml.PLATFORM))

    def test_sync_reuses_one_full_scan_for_existing_and_new_listings(self):
        existing = replace(offer(), source_listing_url=SHARE, title="Corrected", original_title="Original",
                           image_url="manual.jpg", matched_bgg_id=35, match_source="manual", processed_at="then",
                           availability="unavailable", availability_source=ml.PLATFORM)
        self.repository.list_affiliate_sync_candidates.return_value = [existing]
        self.fetch.side_effect = [
            snapshot(card(SHUFFLER), 1),
            snapshot(card(whole="399"), 1, SECOND_LIST),
        ]
        classifier, processor = Mock(), Mock()
        [new] = collect_store_inventory(
            MULTI, 7, self.repository, platform=ml.PLATFORM, item_classifier=classifier,
            item_processor=processor, trace_logger=self.trace,
        )
        self.factory.assert_called_once()
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST])
        self.repository.list_affiliate_sync_candidates.assert_called_once_with(7)
        [refreshed] = self.repository.refresh_affiliate_listings.call_args.args[0]
        self.assertEqual(refreshed, replace(
            existing, source_listing_url=SECOND_LIST, source_url=MATCH, price="399.42", raw_price="$ 399.42",
            availability="available",
        ))
        self.assertEqual(new.source_url, SHUFFLER)
        classifier.assert_called_once_with(new)
        self.repository.prepare_discovery_pair.assert_called_once_with(new)
        processor.process_candidate.assert_called_once_with(1, new)
        self.repository.list_confirmed_boardgame_item_candidates.assert_not_called()
        self.detail.assert_not_called()

    def test_sync_updates_processed_pending_and_rejected_skips_disabled_and_does_not_reclassify(self):
        pending = replace(offer(), processed_at="then", listing_status="PENDING", item_id=None)
        rejected = replace(offer("MLM5961027308"), processed_at="then", listing_status="REJECTED", store_item_id=72)
        disabled = replace(offer("MLM555"), processed_at="then", store_active=False, store_item_id=73)
        self.fetch.return_value = snapshot(card() + card(SHUFFLER) + card(MATCH.replace("4206181256", "555")), 3)
        self.repository.list_affiliate_sync_candidates.return_value = [pending, rejected, disabled]
        classifier, processor = Mock(), Mock()
        self.assertEqual(collect_store_inventory(
            SHARE, 7, self.repository, platform=ml.PLATFORM, item_classifier=classifier, item_processor=processor,
        ), [])
        updates = self.repository.refresh_affiliate_listings.call_args.args[0]
        self.assertEqual([(row.store_item_id, row.listing_status) for row in updates], [(71, "PENDING"), (72, "REJECTED")])
        classifier.assert_not_called()
        processor.process_candidate.assert_not_called()
        self.repository.prepare_discovery_pair.assert_not_called()
        self.repository.complete_discovery_pair.assert_not_called()

    def test_sync_refreshes_known_prices_but_only_verifies_absence_after_all_lists_are_complete(self):
        here = replace(offer(), source_listing_url=SECOND_LIST)
        unpriced = replace(offer("MLM5961027308"), store_item_id=72)
        gone = replace(offer("MLM999"), store_item_id=73, source_listing_url=SECOND_LIST)
        self.repository.list_affiliate_sync_candidates.return_value = [here, unpriced, gone]
        for expected_total in (2, 1):
            self.fetch.side_effect = [
                snapshot(card(SHUFFLER, whole="0", cents="00"), 1),
                snapshot(card(), expected_total, SECOND_LIST),
            ]
            self.assertEqual(collect_store_inventory(MULTI, 7, self.repository, platform=ml.PLATFORM), [])
            updates = self.repository.refresh_affiliate_listings.call_args.args[0]
            self.assertEqual(updates[0].price, "273.42")
            if expected_total == 2:
                self.assertEqual(len(updates), 1)
            else:
                self.assertEqual(updates[1:], [replace(gone, availability="unavailable", availability_source=ml.PLATFORM)])

    def test_sync_handles_verified_empty_list_and_late_fetch_failures(self):
        existing = offer()
        self.repository.list_affiliate_sync_candidates.return_value = [existing]
        self.fetch.side_effect = [snapshot(card(SHUFFLER), 1), FetchResult(SECOND_LIST, "", 403), empty_snapshot()]
        with self.assertRaises(ml.ListRequestError):
            collect_store_inventory(MULTI, 7, self.repository, platform=ml.PLATFORM)
        self.repository.refresh_affiliate_listings.assert_not_called()
        self.repository.prepare_discovery_pair.assert_not_called()
        self.assertEqual(collect_store_inventory(SHARE, 7, self.repository, platform=ml.PLATFORM), [])
        self.repository.refresh_affiliate_listings.assert_called_once_with([
            replace(existing, availability="unavailable", availability_source=ml.PLATFORM),
        ])

    def test_tracking_churn_does_not_create_extra_candidates_and_distinct_sellers_remain_distinct(self):
        self.fetch.return_value = snapshot(card() + card(MATCH.replace("example", "later"))
                                           + card(MATCH.replace("4206181256", "4206181257")))
        self.repository.discovery_url_exists.side_effect = [True, False]
        rows = collect_store_inventory(SHARE, 7, self.repository, platform=ml.PLATFORM)
        self.assertEqual([row.store_sku for row in rows], ["MLM4206181257"])
        checks = self.repository.discovery_url_exists.call_args_list
        self.assertTrue(checks[0].args[1].endswith("4206181256"))
        self.assertEqual(checks[0].kwargs, {"completed_only": True})

    def test_discovery_merges_paginated_lists_before_classification_preserving_each_source(self):
        seller2 = MATCH.replace("4206181256", "4206181257")
        self.fetch.side_effect = [
            snapshot(card() + pager("?page=2")),
            snapshot(card(SHUFFLER, whole="0", cents="00"), url=LIST + "?page=2"),
            snapshot(card(MATCH, whole="99") + card(SHUFFLER) + card(seller2), total=3, url=SECOND_LIST),
        ]
        classify = Mock()
        records = collect_store_inventory(
            f" {SHARE} , HTTPS://MELI.LA/test123#also,\n{SECOND_LIST}  ", 7, self.repository,
            platform=ml.PLATFORM, item_classifier=classify, trace_logger=self.trace,
        )
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, LIST + "?page=2", SECOND_LIST])
        self.factory.assert_called_once()
        self.assertEqual([r.store_id for r in records], [7] * 3)
        self.assertEqual([r.source_listing_url for r in records], [SHARE, SECOND_LIST, SECOND_LIST])
        self.assertEqual([r.source_url for r in records], [MATCH, SHUFFLER, seller2])
        self.assertEqual(records[0].price, "273.42")
        self.assertEqual(classify.call_count, 3)
        self.assertEqual(self.repository.prepare_discovery_pair.call_count, 3)
        loads = [c.kwargs for c in self.trace.log.call_args_list if c.args[0] == "ml_affiliate.list.loaded"]
        self.assertEqual([(e["list_index"], e["list_count"], e["pages"]) for e in loads], [(1, 2, 2), (2, 2, 1)])

    def test_discovery_limits_globally_and_allows_verified_empty_extra_list(self):
        self.fetch.side_effect = [empty_snapshot(), snapshot(card() + card(SHUFFLER), url=SECOND_LIST)]
        [row] = collect_store_inventory(MULTI, 7, self.repository, platform=ml.PLATFORM, limit=1)
        self.assertEqual((row.source_url, row.source_listing_url), (MATCH, SECOND_LIST))
        self.assertEqual(self.fetch.call_count, 2)

    def test_validates_all_lists_before_navigation(self):
        for invalid in ("", "   ", "http://meli.la/bad", "https://meli.la/ba d", "https://meli.la/a\\b",
                        "https://user@meli.la/a", "https://meli.la:443/a", SHARE + "?bad=\x80",
                        LIST.replace("example", ".."), MATCH):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                collect_store_inventory(f"{SHARE},{invalid},{LIST}", 7, self.repository, platform=ml.PLATFORM)
        self.factory.assert_not_called()
        self.assertEqual(ml.list_urls(f"{SHARE}?ref=a%2Cb,{SHARE}?ref=c"), (SHARE + "?ref=a%2Cb", SHARE + "?ref=c"))

    def test_failure_or_cancellation_mid_scan_does_not_classify_or_write_partial_inventory(self):
        for error in (FetchResult(SECOND_LIST, "", 403), snapshot("", 0, SECOND_LIST), OperationCancelled("stop")):
            self.fetch.side_effect = [snapshot(card(), 1), error]
            expected = OperationCancelled if isinstance(error, OperationCancelled) else ml.ListLoadError
            with self.subTest(error=error), self.assertRaises(expected):
                collect_store_inventory(MULTI, 7, self.repository, platform=ml.PLATFORM)
        self.repository.prepare_discovery_pair.assert_not_called()
        self.assertEqual(self.factory.return_value.__exit__.call_count, 3)

    def test_price_fallback_and_rejection_of_old_prices_installments_overflow_and_foreign_links(self):
        basic = card(whole="1,299", cents="05").replace('aria-label="Ahora:', 'data-label="Ahora:')
        bad = card(SHUFFLER).replace("poly-price__current", "poly-price__installments").replace("Ahora:", "Antes:")
        self.fetch.return_value = snapshot(
            basic + bad + card(SHUFFLER, whole="10000000000") + card(SHUFFLER, whole="0", cents="00")
            + card(SHUFFLER.replace(".com.mx", ".com.mx.invalid")) + card(SHUFFLER.replace("source=lists", "source=ads"))
        )
        found = ml.load_list(LIST, 7, trace_logger=self.trace)
        self.assertEqual([c.price for c in found.values()], ["1299.05"])
        self.assertTrue(self.trace.log.call_args.kwargs["partial"])

    def test_same_list_next_links_only_and_duplicates_across_pages(self):
        second = LIST + "?page=2"
        self.fetch.side_effect = [
            snapshot(card() + '<a rel="next" href="?page=2">Siguiente</a>'),
            snapshot(card() + card(SHUFFLER), url=second),
        ]
        self.assertEqual(len(ml.load_list(SHARE, 7)), 2)
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, second])
        self.assertEqual(self.factory.call_count, 1)
        self.fetch.side_effect = None
        for href in (LIST, MATCH, LIST.replace("example", "other"), "https://evil.invalid/"):
            with self.subTest(href=href), self.assertRaises(RuntimeError):
                self.fetch.return_value = snapshot(card() + f'<a rel="next" href="{escape(href)}">Siguiente</a>')
                ml.load_list(LIST, 7)

    def test_rendered_pager_collects_four_pages_and_ignores_disabled_next_even_with_rel(self):
        pages = []
        urls = [SHARE]
        for i in range(4):
            products = "".join(card(MATCH.replace("4206181256", str(4206181256 + j)))
                               for j in range(i * 16, min(50, (i + 1) * 16)))
            href = f"?page={i + 2}#tracking_id=b{i + 5}"
            pages.append(snapshot(products + pager(href, disabled=i == 3), total=50, url=LIST if not i else urls[i]))
            if i < 3:
                urls.append(LIST + href)
        self.fetch.side_effect = pages
        found = ml.load_list(SHARE, 7, trace_logger=self.trace)
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], urls)
        self.assertEqual(len(found), 50)
        self.assertEqual(found["MLM4206181305"].source_listing_url, SHARE)
        self.assertEqual(self.trace.log.call_args.kwargs["pages"], 4)
        self.assertFalse(self.trace.log.call_args.kwargs["partial"])
        self.factory.assert_called_once()

    def test_rendered_pager_rejects_other_lists_and_fragment_only_loops_before_fetch(self):
        for href in (LIST.replace("/example/", "/other/"), "#tracking_id=new", MATCH):
            with self.subTest(href=href):
                self.fetch.reset_mock()
                self.fetch.return_value = snapshot(card() + pager(href))
                with self.assertRaises(ml.ListLoadError):
                    ml.load_list(SHARE, 7)
                self.fetch.assert_called_once()

    def test_unrelated_recommendations_and_conflicting_merchant_ids_are_not_list_products(self):
        for url in (
            MATCH.replace("source=lists&", ""), MATCH.replace("source=lists", "source=lists&source=other"),
            SHUFFLER.split("?")[0], SHUFFLER + "&wid=MLM999", MATCH.replace("?", "?wid=MLM999&"),
            MATCH.replace("&wid=MLM4206181256", ""),
        ):
            with self.subTest(url=url), self.assertRaises(RuntimeError):
                self.fetch.return_value = snapshot(card(url))
                ml.load_list(LIST, 7)

    def test_rejects_nonlist_sources_login_and_unreadable_lists(self):
        for url in (MATCH, SHARE.replace("meli.la", "meli.la.invalid"), "http://meli.la/test123", LIST + "/extra"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                ml.load_list(url, 7)
        self.fetch.assert_not_called()
        self.factory.assert_not_called()
        for response in (None, FetchResult(LIST, "", 403), snapshot("", total=0), empty_snapshot(),
                         snapshot(card(), url="https://www.mercadolibre.com.mx/gz/account-verification")):
            with self.subTest(response=response), self.assertRaises(RuntimeError):
                self.fetch.return_value = response
                collect_store_inventory(SHARE, 7, self.repository, platform=ml.PLATFORM)
        self.repository.prepare_discovery_pair.assert_not_called()

    def test_transport_error_and_cancelled_navigation_release_browser_without_fallback(self):
        self.fetch.return_value = None
        self.browser.last_failure = {"error": "net::ERR_FAILED"}
        with self.assertRaisesRegex(ml.ListLoadError, "net::ERR_FAILED"):
            ml.load_list(SHARE, 7, trace_logger=self.trace)
        self.assertEqual(self.trace.log.call_args.args[0], "ml_affiliate.list.failed")
        token = CancellationToken()
        throttle = Mock()
        self.fetch.side_effect = OperationCancelled("stop")
        with self.assertRaises(OperationCancelled):
            ml.load_list(LIST, 7, before_request=throttle, cancellation_token=token)
        self.fetch.assert_called_with(LIST, before_navigation=throttle, cancellation_token=token)
        self.assertEqual(self.factory.return_value.__exit__.call_count, 2)

    def test_cancelled_inventory_never_requests_list(self):
        token = CancellationToken()
        token.cancel()
        with self.assertRaises(OperationCancelled):
            collect_store_inventory(SHARE, 7, self.repository, platform=ml.PLATFORM, cancellation_token=token)
        self.fetch.assert_not_called()

    def test_manual_update_reads_one_partial_list_for_update_only_store_and_skips_missing_items(self):
        self.fetch.return_value = snapshot(card() + card(SHUFFLER, suffix="<span>Publicación pausada</span>"), total=3)
        self.repository.list_store_item_discovery_sources.side_effect = [[], [self.source]]
        missing = replace(offer("MLM99999999"), store_item_id=73, availability="out_of_stock", availability_source="manual")
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [
            replace(offer(), availability="out_of_stock", availability_source="manual"),
            replace(offer("MLM5961027308"), store_item_id=72, source_url=SHUFFLER), missing,
        ]
        sitemap = Mock(verified_store_ids=())
        with patch("ludora.browser_fetch.BrowserTextFetcher") as browser:
            rows = update_confirmed_store_items(
                self.repository, run_id="update", job_id=17, trace_logger=self.trace, sitemap_checker=sitemap,
                browser_fetch_enabled=True,
            )
        browser.assert_not_called()
        self.assertTrue(self.factory.call_args.kwargs["affiliate_list_only"])
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.fetch.call_args.args, (SHARE,))
        self.assertEqual((len(rows), rows.updated_items), (3, 2))
        self.assertEqual(self.repository.update_item_candidate_with_change_log.call_count, 2)
        self.repository.mark_item_candidate_inactive.assert_not_called()
        sitemap.contains.assert_not_called()
        self.detail.assert_not_called()
        refreshed = next(r for r in rows if r.store_item_id == 71)
        self.assertEqual((refreshed.source_url, refreshed.source_listing_url, refreshed.price), (MATCH, SHARE, "273.42"))
        self.assertEqual((refreshed.item_id, refreshed.title, refreshed.language), (12, "Match", "en"))
        for change in self.repository.update_item_candidate_with_change_log.call_args_list:
            saved = change.args[1]
            self.assertEqual((saved.availability, saved.availability_source), ("available", ml.PLATFORM))
        self.assertIs(next(r for r in rows if r.store_item_id == 73), missing)
        self.assertEqual((missing.availability, missing.availability_source), ("out_of_stock", "manual"))

    def test_manual_update_marks_only_the_absent_seller_unavailable_then_restores_it(self):
        other_url = MATCH.replace("4206181256", "4206181257")
        self.fetch.side_effect = [
            snapshot(card(other_url) + pager("?page=2")),
            snapshot(card(SHUFFLER) + pager("?page=3", disabled=True), url=LIST + "?page=2"),
            snapshot(card(whole="325"), total=1),
        ]
        existing = replace(offer(), availability="available", availability_source=ml.PLATFORM)
        other = replace(offer("MLM4206181257"), store_item_id=72, source_url=other_url)
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [existing, other]
        rows = update_confirmed_store_items(self.repository, run_id="first", job_id=17)
        missing, present = rows
        self.assertEqual(missing, replace(existing, availability="unavailable"))
        self.assertEqual((present.store_sku, present.availability), (other.store_sku, "available"))
        self.assertEqual(self.fetch.call_count, 2)
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [missing]
        [restored] = update_confirmed_store_items(self.repository, run_id="later", job_id=18)
        self.assertEqual((restored.availability, restored.price, restored.source_url), ("available", "325.42", MATCH))
        self.assertEqual(self.repository.update_item_candidate_with_change_log.call_count, 3)
        self.repository.mark_item_candidate_inactive.assert_not_called()

    def test_store_update_reuses_all_lists_and_preserves_identity_after_move(self):
        existing = replace(offer(), source_listing_url=SHARE, price="273.42", availability="available",
                           availability_source=ml.PLATFORM, source_url_origin="https://articulo.mercadolibre.com.mx/MLM-4206181256")
        missing = replace(existing, store_sku="MLM999", store_item_id=72, source_listing_url=SECOND_LIST)
        self.repository.list_store_item_discovery_sources.return_value = [replace(self.source, website_url=MULTI)]
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [existing, missing]
        self.fetch.side_effect = [snapshot(card(SHUFFLER), 1), snapshot(card(), 1, SECOND_LIST)]
        moved, gone = update_confirmed_store_items(self.repository, run_id="move", job_id=20)
        self.assertEqual(moved, replace(existing, source_url=MATCH, source_listing_url=SECOND_LIST, raw_price="$ 273.42",
                                        image_url=IMAGE))
        self.assertEqual(gone, replace(missing, availability="unavailable"))
        self.assertEqual(self.repository.update_item_candidate_with_change_log.call_args_list[0].args, (existing, moved))
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST])
        self.factory.assert_called_once()

    def test_absence_requires_all_lists_complete_and_the_original_list_still_configured(self):
        unpriced = card(whole="0", cents="00")
        for record, first, second in (
            (offer(), snapshot(card(SHUFFLER), 1), snapshot(card(SHUFFLER), 2, SECOND_LIST)),
            (offer(), snapshot(card(SHUFFLER), 2), snapshot(card(SHUFFLER), 1, SECOND_LIST)),
            (offer(), empty_snapshot(), snapshot(unpriced, 1, SECOND_LIST)),
            (replace(offer(), source_listing_url="https://meli.la/removed"),
             snapshot(card(SHUFFLER), 1), snapshot(card(SHUFFLER), 1, SECOND_LIST)),
        ):
            self.fetch.side_effect = [first, second]
            with self.subTest(record=record.source_listing_url), self.assertRaises(ml.MissingListCard):
                ml.AffiliateListRefresher().refresh(record, MULTI)

    @patch("ludora.continuous_update_worker._log")
    def test_worker_scans_in_order_until_priced_hit_and_reuses_completed_lists(self, log):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [
            snapshot(card(), 1), snapshot(card(SHUFFLER) + card(whole="500"), 2, SECOND_LIST),
        ]
        first = replace(claim(offer()), website_url=MULTI)
        second = replace(first, record=replace(offer("MLM5961027308"), store_item_id=72))
        for attempt, expected_calls in [(first, 1), (second, 2), (first, 2), (second, 2)]:
            _process_claim(
                browser_fetcher=None, claim=attempt, item_title_extractor=None,
                job_id=12, repository=self.repository, request_headers_provider=None,
                run_id="test", throttle=Mock(), worker_id="worker", affiliate_lists=cache,
            )
            self.assertEqual(self.fetch.call_count, expected_calls)
        updated = [c.args[1] for c in self.repository.complete_claimed_store_item_update.call_args_list]
        self.assertEqual([r.source_listing_url for r in updated], [SHARE, SECOND_LIST] * 2)
        self.assertEqual([r.price for r in updated], ["273.42"] * 4)
        self.assertEqual(self.factory.call_count, 2)

    @patch("ludora.continuous_update_worker._log")
    def test_worker_reports_only_distinct_valid_multi_list_counts(self, log):
        for value, platform, expected in (
            (MULTI + "," + SHARE, ml.PLATFORM, 2), (SHARE + "," + SHARE, ml.PLATFORM, None),
            (SHARE + ",broken", ml.PLATFORM, None), (MULTI, "shopify", None),
        ):
            _log_claim_started(replace(claim(offer()), website_url=value, platform=platform))
            self.assertEqual(log.call_args.args[0], "worker.item.started")
            self.assertEqual(log.call_args.kwargs.get("affiliate_list_count"), expected)

    def test_worker_cools_down_a_failure_in_a_later_list_then_resumes_with_cached_first_list(self):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [
            snapshot(card(SHUFFLER), 1), FetchResult(SECOND_LIST, "", 429, retry_after_seconds=180),
            snapshot(card(), 1, SECOND_LIST),
        ]
        with patch("ludora.ml_affiliate.monotonic", return_value=0) as clock:
            with self.assertRaises(ml.ListRequestError) as error:
                cache.refresh(offer(), MULTI)
            self.assertEqual(error.exception.retry_after_seconds, 180)
            clock.return_value = 90
            with self.assertRaises(ml.ListLoadError):
                cache.refresh(offer(), MULTI)
            clock.return_value = 181
            self.assertEqual(cache.refresh(offer(), MULTI).source_listing_url, SECOND_LIST)
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST, SECOND_LIST])

    def test_worker_rechecks_old_misses_before_marking_a_moved_listing_unavailable(self):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [
            snapshot(card(SHUFFLER), 1), snapshot(card(SHUFFLER), 1, SECOND_LIST),
            snapshot(card() + card(SHUFFLER)),
        ]
        with patch("ludora.ml_affiliate.monotonic", return_value=0) as clock:
            cache.refresh(offer("MLM5961027308"), MULTI)
            clock.return_value = 120
            moved = cache.refresh(replace(offer(), source_listing_url=SECOND_LIST), MULTI)
            gone = cache.refresh(offer("MLM123"), MULTI)
        self.assertEqual((moved.source_listing_url, moved.availability), (SHARE, "available"))
        self.assertEqual(gone.availability, "unavailable")
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST, SHARE])
        self.assertEqual(self.factory.call_count, 2)

    def test_manual_retry_discards_incomplete_store_cache_before_confirming_absence(self):
        cache = ml.AffiliateListRefresher()
        self.fetch.side_effect = [
            snapshot(card(SHUFFLER), 1), FetchResult(SECOND_LIST, "", 403),
            snapshot(card(), 1), snapshot(card(SHUFFLER), 1, SECOND_LIST),
        ]
        with patch("ludora.ml_affiliate.monotonic", return_value=0) as clock:
            with self.assertRaises(ml.ListRequestError):
                cache.refresh(offer(), MULTI)
            clock.return_value = 61
            moved = cache.refresh(offer(), MULTI)
        self.assertEqual((moved.source_listing_url, moved.availability), (SHARE, "available"))
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST] * 2)

    def test_worker_drops_cached_lists_on_reorder_or_replacement(self):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [
            snapshot(card(), 1), snapshot(card(whole="99"), 1, SECOND_LIST), snapshot(card(whole="333"), 1),
        ]
        self.assertEqual(cache.refresh(offer(), MULTI).price, "273.42")
        self.assertEqual(cache.refresh(offer(), f"{SECOND_LIST}, {SHARE}").price, "99.42")
        self.assertEqual(cache.refresh(offer(), SHARE).price, "333.42")
        self.assertEqual([c.args[0] for c in self.fetch.call_args_list], [SHARE, SECOND_LIST, SHARE])

    def test_uncertain_coverage_wrong_list_and_invalid_listing_ids_never_confirm_absence(self):
        unidentifiable = MATCH.replace("&wid=MLM4206181256", "")
        for record, pages in (
            (offer(), [FetchResult(LIST, card(SHUFFLER))]),
            (offer(), [snapshot(card(SHUFFLER), total=0)]),
            (offer(), [snapshot(card(SHUFFLER) + card(SHUFFLER), total=2)]),
            (offer(), [snapshot(card(SHUFFLER) + card(unidentifiable), total=1)]),
            (offer(), [snapshot(card(SHUFFLER) + pager("?page=2")),
                       snapshot(card(MATCH.replace("4206181256", "4206181257")), total=3, url=LIST + "?page=2")]),
            (replace(offer(), source_listing_url=LIST.replace("/example/", "/other/")), [snapshot(card(SHUFFLER), 1)]),
            (offer(""), [snapshot(card(SHUFFLER), total=1)]),
            (offer("MLMU12345"), [snapshot(card(SHUFFLER), total=1)]),
        ):
            with self.subTest(record=record.store_sku, pages=len(pages)), self.assertRaises(ml.MissingListCard):
                self.fetch.side_effect = pages
                ml.AffiliateListRefresher().refresh(record, SHARE)

    def test_unpriced_seller_proves_presence_without_blocking_another_sellers_absence(self):
        self.fetch.return_value = snapshot(card(whole="0", cents="00") + card(SHUFFLER))
        cache = ml.AffiliateListRefresher()
        with self.assertRaises(ml.MissingListCard):
            cache.refresh(offer(), SHARE)
        missing = cache.refresh(offer("MLM99999999"), SHARE)
        self.assertEqual((missing.availability, missing.availability_source), ("unavailable", ml.PLATFORM))
        self.fetch.assert_called_once()

    def process(self, cache, record):
        _process_claim(
            browser_fetcher=None, claim=claim(record), item_title_extractor=None,
            job_id=12, repository=self.repository, request_headers_provider=None,
            run_id="test", throttle=Mock(), worker_id="worker", affiliate_lists=cache,
        )

    def test_single_store_failure_is_visible_but_other_stores_continue(self):
        self.fetch.return_value = FetchResult(LIST, "", 403)
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [offer()]
        with self.assertRaisesRegex(ml.ListLoadError, "403"):
            update_confirmed_store_items(self.repository, store_ids=[7])
        self.fetch.reset_mock()
        self.repository.list_store_item_discovery_sources.return_value = [
            self.source, StoreItemDiscoverySource(8, "Other", "https://other.test", "generic"),
        ]
        other = DiscoveryItemCandidateRecord(
            store_id=8, store_item_id=80, source_url="https://other.test/product", title="Other",
        )
        self.repository.list_confirmed_boardgame_item_candidates.return_value = [
            offer(), replace(offer("MLM5961027308"), store_item_id=72, source_url=SHUFFLER), other,
        ]
        self.detail.side_effect = None
        self.detail.return_value = replace(other, price="123.00")
        rows = update_confirmed_store_items(self.repository, run_id="mixed", job_id=14, trace_logger=self.trace)
        self.assertEqual([r.store_id for r in rows], [8])
        self.assertEqual(self.fetch.call_count, 1)
        self.detail.assert_called_once()
        self.assertIsNone(self.detail.call_args.kwargs["browser_fetcher"])
        self.assertTrue(any(c.args[0] == "item_update.store.list_failed" for c in self.trace.log.call_args_list))

    @patch("ludora.continuous_update_worker._log")
    def test_worker_recovers_after_a_verified_empty_list_and_snapshot_expiry(self, _log):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [empty_snapshot(), snapshot(card(), total=1)]
        existing = replace(offer(), source_listing_url=SHARE, availability="available")
        with patch("ludora.ml_affiliate.monotonic", return_value=0) as clock:
            self.process(cache, existing)
            missing = self.repository.complete_claimed_store_item_update.call_args.args[1]
            self.assertEqual(missing, replace(existing, availability="unavailable", availability_source=ml.PLATFORM))
            clock.return_value = 301
            self.process(cache, missing)
        restored = self.repository.complete_claimed_store_item_update.call_args.args[1]
        self.assertEqual((restored.availability, restored.price), ("available", "273.42"))
        self.repository.fail_claimed_store_item_update.assert_not_called()
        self.repository.deactivate_claimed_store_item_update.assert_not_called()

    @patch("ludora.continuous_update_worker._log")
    def test_worker_rejects_split_ambiguous_or_invalid_empty_list_metadata(self, _log):
        list_id = LIST.rsplit("/", 1)[-1]
        loading = (f'<title>Loading</title><script>window.route={{"listId":"{list_id}"}}</script>'
                   '<script>window.cart={"totalItems":0}</script>')
        valid = empty_snapshot().text
        for html in (
            loading,
            valid + valid,
            valid.replace("}}};", "};"),
            valid.replace('"polycards": []', '"polycards": [{}], "polycards": []'),
            valid.replace('"polycards": []', '"cart": {"polycards": []}'),
            empty_snapshot(polycards=[{"id": "MLM123"}]).text,
            empty_snapshot(totalItems=False).text,
            empty_snapshot(totalItems=0.0).text,
        ):
            with self.subTest(html=html):
                self.repository.reset_mock()
                self.fetch.return_value = FetchResult(LIST, html)
                self.process(ml.AffiliateListRefresher(), offer())
                self.repository.fail_claimed_store_item_update.assert_called_once()
                self.repository.complete_claimed_store_item_update.assert_not_called()

    @patch("ludora.continuous_update_worker._log")
    def test_worker_retries_partial_unreadable_or_interrupted_scans_without_writing_absence(self, _log):
        scans = (
            [snapshot(card(SHUFFLER), total=2)],
            [FetchResult(LIST, "<title>Account verification</title>")],
            [snapshot("", total=0)],
            [empty_snapshot("another-list")],
            [snapshot(card(SHUFFLER) + pager("?page=2")), FetchResult(LIST + "?page=2", "", 403)],
        )
        for pages in scans:
            self.fetch.side_effect = pages
            self.process(ml.AffiliateListRefresher(), offer())
        self.assertEqual(self.repository.fail_claimed_store_item_update.call_count, len(scans))
        self.repository.complete_claimed_store_item_update.assert_not_called()
        self.repository.deactivate_claimed_store_item_update.assert_not_called()

    @patch("ludora.continuous_update_worker._log")
    def test_worker_marks_priced_cards_available_before_and_after_snapshot_expiry(self, _log):
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.fetch.side_effect = [
            snapshot(card(suffix="<span>Agotado</span>") + card(SHUFFLER)),
            snapshot(card()),
        ]
        with patch("ludora.ml_affiliate.monotonic", return_value=0) as clock:
            self.process(cache, offer())
            self.process(cache, replace(offer("MLM5961027308"), store_item_id=72, source_url=SHUFFLER))
            self.assertEqual(self.fetch.call_count, 1)
            first = self.repository.complete_claimed_store_item_update.call_args_list[0]
            for change in self.repository.complete_claimed_store_item_update.call_args_list:
                saved = change.args[1]
                self.assertEqual((saved.availability, saved.availability_source), ("available", ml.PLATFORM))
            self.assertEqual(first.kwargs["lease_token"], "lease")
            clock.return_value = 301
            self.process(cache, first.args[1])
        self.assertEqual(self.fetch.call_count, 2)
        self.assertEqual(self.factory.call_count, 2)
        saved = self.repository.complete_claimed_store_item_update.call_args.args[1]
        self.assertEqual((saved.availability, saved.availability_source), ("available", ml.PLATFORM))
        self.detail.assert_not_called()

    @patch("ludora.continuous_update_worker._log")
    def test_worker_skips_matching_unpriced_card_even_with_other_valid_cards(self, _log):
        self.fetch.return_value = snapshot(card(whole="0", cents="00") + card(SHUFFLER))
        self.process(ml.AffiliateListRefresher(), offer())
        self.repository.fail_claimed_store_item_update.assert_called_once()
        self.repository.complete_claimed_store_item_update.assert_not_called()
        self.repository.deactivate_claimed_store_item_update.assert_not_called()

    @patch("ludora.continuous_update_worker._log")
    def test_worker_failure_cools_down_entire_list_and_never_deactivates(self, _log):
        self.fetch.return_value = FetchResult(LIST, "", 429, retry_after_seconds=180)
        cache = ml.AffiliateListRefresher(ttl_seconds=300)
        self.process(cache, offer())
        self.process(cache, offer("MLM5961027308"))
        self.assertEqual(self.fetch.call_count, 1)
        failures = self.repository.fail_claimed_store_item_update.call_args_list
        self.assertEqual(failures[0].kwargs["http_status"], 429)
        self.assertIsNotNone(failures[0].kwargs["store_blocked_until"])
        self.repository.complete_claimed_store_item_update.assert_not_called()
        self.repository.deactivate_claimed_store_item_update.assert_not_called()
        self.detail.assert_not_called()
