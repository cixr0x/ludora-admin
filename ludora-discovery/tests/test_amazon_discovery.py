import sys
import unittest
from pathlib import Path
from unittest.mock import Mock


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.amazon_discovery import (
    _amazon_retry_delay_seconds,
    _extract_amazon_detail_candidate,
    build_amazon_store_search_url,
    crawl_amazon_brand_inventory,
    crawl_amazon_store_inventory,
)
from ludora.database import ItemCandidateUpsertResult
from ludora.webfetch import FetchResult


class FakeRepository:
    def __init__(self, existing_urls=None):
        self.existing_urls = set(existing_urls or [])
        self.exists_checks = []
        self.item_records = []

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
        return ItemCandidateUpsertResult(candidate_id=101, listing_status="PENDING", item_id=None, should_process=True)


class FakeTraceLogger:
    def __init__(self):
        self.entries = []

    def log(self, event, **fields):
        self.entries.append((event, fields))


class AmazonDiscoveryTests(unittest.TestCase):
    def test_accepts_valid_same_asin_redirect_and_reports_only_exhausted_fetch_as_skipped(self):
        redirected_url = "https://www.amazon.com.mx/dp/B0DZL3YFC5"
        final_url = "https://www.amazon.com.mx/Canonical/dp/B0DZL3YFC5"
        valid_url = "https://www.amazon.com.mx/dp/B0B7QXY8ZS"
        failed_url = "https://www.amazon.com.mx/dp/B0TEST1234"
        search_html = (
            f'<a href="{redirected_url}">Catfe game</a>'
            f'<a href="{valid_url}">Disney game</a>'
            f'<a href="{failed_url}">Failed game</a>'
        )
        trace = FakeTraceLogger()
        repository = FakeRepository()
        detail_requests = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_requests.append(url)
            if url == failed_url:
                return None
            asin = url.rsplit("/", 1)[-1]
            html = (
                '<span id="productTitle">Juego de Mesa</span>'
                '<input id="add-to-cart-button" type="submit">'
                f'<table><tr><th>ASIN</th><td>{asin}</td></tr></table>'
            )
            return FetchResult(url=final_url if url == redirected_url else url, text=html)

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            repository,
            browser_fetcher=fetcher,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(detail_requests, [redirected_url, valid_url, failed_url, failed_url, failed_url])
        self.assertEqual([record.source_url for record in records], [final_url, valid_url])
        self.assertEqual([record.source_url_origin for record in records], [redirected_url, None])
        self.assertEqual([record.source_url for record in repository.item_records], [final_url, valid_url])
        self.assertEqual(
            [fields for event, fields in trace.entries if event == "amazon_inventory.crawl.completed_with_skips"],
            [{
                "skipped_detail_pages": 1,
                "skipped_source_urls": [failed_url],
                "processed_items": 2,
                "store_id": 11,
            }],
        )

    def test_brand_discovery_accepts_valid_same_asin_redirect(self):
        source_url = "https://www.amazon.com.mx/dp/B0HASBRO01"
        final_url = "https://www.amazon.com.mx/Hasbro-Clue/dp/B0HASBRO01"
        search_url = "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming"
        detail_html = (
            '<span id="productTitle">Hasbro Gaming Clue</span>'
            '<a id="bylineInfo">Marca: Hasbro Gaming</a>'
            '<table><tr><th>Marca</th><td>Hasbro Gaming</td></tr>'
            '<tr><th>ASIN</th><td>B0HASBRO01</td></tr></table>'
        )
        repository = FakeRepository()
        trace = FakeTraceLogger()
        detail_requests = []

        def fetcher(url):
            if url == search_url:
                return FetchResult(url=url, text=f'<a href="{source_url}">Hasbro Gaming Clue</a>')
            if "/s?" in url:
                return FetchResult(url=url, text="<html>No more results</html>")
            detail_requests.append(url)
            return FetchResult(url=final_url, text=detail_html)

        records = crawl_amazon_brand_inventory(
            search_url,
            12,
            repository,
            brand_name="Hasbro Gaming",
            browser_fetcher=fetcher,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(detail_requests, [source_url])
        self.assertEqual([record.source_url for record in records], [final_url])
        self.assertEqual([record.source_url_origin for record in records], [source_url])
        self.assertEqual([record.source_url for record in repository.item_records], [final_url])
        self.assertFalse(any(event == "amazon_inventory.crawl.completed_with_skips" for event, _ in trace.entries))

    def test_redirected_amazon_pages_still_require_valid_product_and_matching_asin(self):
        source_url = "https://www.amazon.com.mx/dp/B0TEST1234"
        search_url = "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC"
        cases = (
            (
                "different_asin",
                "https://www.amazon.com.mx/Other/dp/B0B7QXY8ZS",
                '<span id="productTitle">Other game</span><div>ASIN: B0TEST1234</div>',
                "redirected_asin",
            ),
            (
                "non_product",
                "https://www.amazon.com.mx/gp/aw/landing",
                "<html><title>Amazon.com.mx</title><body>Inicio</body></html>",
                "missing_product_title",
            ),
        )
        for case, final_url, html, reason in cases:
            with self.subTest(case=case):
                repository = FakeRepository()
                trace = FakeTraceLogger()
                detail_requests = []

                def fetcher(url):
                    if "/search?" in url:
                        return FetchResult(url=url, text=f'<a href="{source_url}">Test game</a>')
                    detail_requests.append(url)
                    return FetchResult(url=final_url, text=html)

                records = crawl_amazon_store_inventory(
                    search_url,
                    11,
                    repository,
                    browser_fetcher=fetcher,
                    trace_logger=trace,
                    delay_seconds=0,
                )

                self.assertEqual(records, [])
                self.assertEqual(repository.item_records, [])
                self.assertEqual(detail_requests, [source_url] * 3)
                self.assertEqual(
                    [fields["reason"] for event, fields in trace.entries if event == "amazon_inventory.candidate.detail_fetch.invalid"],
                    [reason] * 3,
                )
                self.assertEqual(
                    [fields["skipped_source_urls"] for event, fields in trace.entries if event == "amazon_inventory.crawl.completed_with_skips"],
                    [[source_url]],
                )

    def test_builds_storefront_search_url_from_named_store_page(self):
        url = build_amazon_store_search_url(
            "https://www.amazon.com.mx/stores/LaCompa%C3%B1%C3%ADadelosJuegos/page/00565807-102E-497A-894A-3434B4619BD2",
            "jue",
        )

        self.assertEqual(
            url,
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2/search?terms=jue",
        )

    def test_configured_category_uses_embedded_grid_instead_of_search_or_storefront_links(self):
        category_id = "CB25CE1B-CD1F-4443-8F12-10A22247E24D"
        category_url = f"https://www.amazon.com.mx/stores/page/{category_id}"
        store_url = "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC"
        search_url = build_amazon_store_search_url(store_url, "jue")
        grid_asins = ["B0GKQNP6PS", "B0GL9DCCW4"]
        grid_html = (
            '<script type="application/json">'
            '{"ASINList":["B0GKQNP6PS","B0GL9DCCW4","B0GKQNP6PS"]}'
            '</script><a href="/dp/B0GKQNP6PS">Visible product</a>'
            '<a href="/dp/B0OTHER123">Storefront recommendation</a>'
        )

        def fetcher(url):
            if url == category_url:
                return FetchResult(url=f"{url}?ref_=storefront", text=grid_html)
            if url == search_url:
                return FetchResult(url=url, text='<a href="/dp/B0OTHER123">Store search product</a>')
            asin = url.rsplit("/", 1)[-1]
            return FetchResult(
                url=f"{url}/ref=ast_sto_dp?tracking=1",
                text=f'<span id="productTitle">Juego de mesa</span><div>ASIN: {asin}</div>',
            )

        tracked_category_url = f"https://amazon.com.mx/stores/Novelty/page/{category_id.lower()}?terms=jue#grid"
        for configured_url in (tracked_category_url, None, "  "):
            with self.subTest(configured_url=configured_url):
                browser = Mock(side_effect=fetcher)
                trace = FakeTraceLogger()
                repository = FakeRepository()
                processor = Mock()
                classifier = Mock()
                records = crawl_amazon_store_inventory(
                    store_url, 11, repository, browser_fetcher=browser, trace_logger=trace,
                    item_classifier=classifier, item_processor=processor, delay_seconds=0,
                    item_discovery_url=configured_url,
                )

                direct = bool((configured_url or "").strip())
                listing_url = category_url if direct else search_url
                asins = grid_asins if direct else ["B0OTHER123"]
                detail_urls = [f"https://www.amazon.com.mx/dp/{asin}" for asin in asins]
                self.assertEqual([call.args[0] for call in browser.call_args_list], [listing_url, *detail_urls])
                self.assertEqual([record.store_sku for record in records], asins)
                self.assertEqual([record.source_listing_url for record in records], [listing_url] * len(asins))
                self.assertEqual(repository.item_records, records)
                self.assertEqual(classifier.call_count, len(asins))
                self.assertEqual(processor.process_candidate.call_count, len(asins))
                if direct:
                    self.assertEqual([record.source_url for record in records], detail_urls)
                    self.assertIn(("amazon_inventory.category_extract.completed", {
                        "category_url": category_url, "listing_count": 2, "page_number": 1,
                        "status_code": 200, "store_id": 11,
                    }), trace.entries)

    def test_category_rejects_external_configuration_and_unidentified_grid(self):
        category_path = "/stores/page/CB25CE1B-CD1F-4443-8F12-10A22247E24D"
        category_url = f"https://www.amazon.com.mx{category_path}"
        browser = Mock()
        with self.assertRaisesRegex(ValueError, "HTTPS Amazon Mexico store page"):
            crawl_amazon_store_inventory(
                category_url, 11, FakeRepository(), browser_fetcher=browser, delay_seconds=0,
                item_discovery_url=f"https://www.amazon.com.mx.example.test{category_path}",
            )
        browser.assert_not_called()

        grid = '<script type="application/json">{"ASINList":["B0GKQNP6PS"]}</script>'
        another_grid = '<script type="application/json">{"ASINList":["B0GL9DCCW4"]}</script>'
        browser.side_effect = [
            FetchResult(url=f"https://example.test{category_path}", text=grid),
            FetchResult(url=category_url, text='<a href="/dp/B0OTHER123">Unidentified product</a>'),
            FetchResult(url=category_url, text=grid + another_grid),
        ]
        with self.assertRaisesRegex(RuntimeError, "Failed to fetch valid Amazon category page"):
            crawl_amazon_store_inventory(
                category_url, 11, FakeRepository(), browser_fetcher=browser, delay_seconds=0,
                item_discovery_url=category_url,
            )
        self.assertEqual([call.args[0] for call in browser.call_args_list], [category_url] * 3)
        self.assertEqual(browser.reset_context.call_count, 2)

    def test_crawls_storefront_search_products_and_extracts_detail_rows(self):
        search_html = """
        <html><body>
          <a href="/Compa%C3%B1%C3%ADa-Juegos-Catfe/dp/B0DZL3YFC5?ref_=ast_sto_dp">
            La Compañía de los Juegos | Catfé | Juego en Español
          </a>
          <a href="/Compa%C3%B1%C3%ADa-Juegos-Catfe/dp/B0DZL3YFC5?ref_=ast_sto_dp">Ver opciones</a>
        </body></html>
        """
        product_html = """
        <html><body>
          <span id="productTitle">La Compañía de los Juegos | Catfé | Juego en Español</span>
          <img id="landingImage" src="https://m.media-amazon.com/images/I/catfe.jpg">
          <span class="a-offscreen">$417.00</span>
          <div id="availability">Disponible</div>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <input id="buy-now-button" type="submit" value="Comprar ahora">
          <table>
            <tr><th>Marca</th><td>CJ LA COMPAÑÍA DE LOS JUEGOS</td></tr>
            <tr><th>Fabricante</th><td>Meeple Angel</td></tr>
            <tr><th>Cantidad de jugadores</th><td>2-5</td></tr>
            <tr><th>Tiempo de juego estimado</th><td>20 Minutos</td></tr>
            <tr><th>Edad mínima recomendada por el fabricante</th><td>96</td></tr>
            <tr><th>ASIN</th><td>B0DZL3YFC5</td></tr>
          </table>
          <div id="feature-bullets">
            <ul>
              <li>Para 2-5 Jugadores. Tiempo promedio de Partida: 20 minutos</li>
              <li>Juego perfecto para jugar en familia o con amigos.</li>
            </ul>
          </div>
        </body></html>
        """
        fetched_urls = []

        def fetcher(url):
            fetched_urls.append(url)
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            return FetchResult(url=url, text=product_html)

        classified = []

        def classifier(record):
            classified.append(record.title)
            record.is_boardgame = True
            record.category_confidence = 0.95
            record.classification_reasons = ["amazon test"]
            return record

        repository = FakeRepository()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/LaComp/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            repository,
            browser_fetcher=fetcher,
            item_classifier=classifier,
            delay_seconds=0,
        )

        self.assertEqual(
            fetched_urls[0],
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2/search?terms=jue",
        )
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record.source_url, "https://www.amazon.com.mx/dp/B0DZL3YFC5")
        self.assertEqual(record.source_listing_url, fetched_urls[0])
        self.assertEqual(record.title, "La Compañía de los Juegos | Catfé | Juego en Español")
        self.assertEqual(record.publisher, "Meeple Angel")
        self.assertEqual(record.image_url, "https://m.media-amazon.com/images/I/catfe.jpg")
        self.assertEqual(record.raw_price, "$417.00")
        self.assertEqual(record.price, "417.00")
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.min_players, 2)
        self.assertEqual(record.max_players, 5)
        self.assertEqual(record.min_minutes, 20)
        self.assertEqual(record.max_minutes, 20)
        self.assertEqual(record.min_age, 8)
        self.assertEqual(record.language, "es")
        self.assertEqual(record.store_sku, "B0DZL3YFC5")
        self.assertEqual(record.raw_payload["amazon"]["asin"], "B0DZL3YFC5")
        self.assertEqual(record.raw_payload["amazon"]["product_details"]["Cantidad de jugadores"], "2-5")
        self.assertEqual(classified, [record.title])
        self.assertEqual(repository.item_records[0].classification_reasons, ["amazon test"])

    def test_marks_amazon_product_without_direct_buy_option_out_of_stock(self):
        product_html = """
        <html><body>
          <span id="productTitle">Asmodee Survive The Island Monster Pack</span>
          <div id="availability">
            <div id="all-offers-display"></div>
          </div>
          <div id="recommendations">
            <span class="a-offscreen">$635.11</span>
          </div>
          <table><tr><th>ASIN</th><td>B0DQVHVBX6</td></tr></table>
        </body></html>
        """

        record = _extract_amazon_detail_candidate(
            html=product_html,
            product_url="https://www.amazon.com.mx/dp/B0DQVHVBX6",
            store_id=12,
            source_listing_url="https://www.amazon.com.mx/stores/page/store-id/search?terms=jue",
            search_title="Survive The Island Monster Pack",
        )

        self.assertEqual(record.availability, "out_of_stock")
        self.assertEqual(record.availability_source, "amazon_detail")
        self.assertEqual(record.raw_price, "")
        self.assertEqual(record.price, "")
        self.assertEqual(record.price_source, "none")
        self.assertFalse(record.raw_payload["amazon"]["has_add_to_cart"])
        self.assertFalse(record.raw_payload["amazon"]["has_buy_now"])

    def test_applies_title_extractor_before_classification_and_upsert(self):
        search_html = """
        <html><body>
          <a href="/Compania-Juegos-Yokai-Pagoda/dp/B0TEST1234?ref_=ast_sto_dp">
            La Compania de los Juegos | Yokai Pagoda | Juego en Espanol
          </a>
        </body></html>
        """
        product_html = """
        <html><body>
          <span id="productTitle">
            La Compania de los Juegos | Yokai Pagoda | Juega Cartas para Evitar Recibir Puntos Negativos | Juego en Espanol
          </span>
          <table><tr><th>ASIN</th><td>B0TEST1234</td></tr></table>
        </body></html>
        """

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            return FetchResult(url=url, text=product_html)

        classified = []

        def classifier(record):
            classified.append(record.title)
            return record

        repository = FakeRepository()
        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            repository,
            browser_fetcher=fetcher,
            item_classifier=classifier,
            item_title_extractor=lambda record: "Yokai Pagoda",
            delay_seconds=0,
        )

        self.assertEqual(records[0].title, "Yokai Pagoda")
        self.assertEqual(
            records[0].original_title,
            "La Compania de los Juegos | Yokai Pagoda | Juega Cartas para Evitar Recibir Puntos Negativos | Juego en Espanol",
        )
        self.assertEqual(classified, ["Yokai Pagoda"])
        self.assertEqual(repository.item_records[0].title, "Yokai Pagoda")
        self.assertEqual(repository.item_records[0].original_title, records[0].original_title)
        self.assertEqual(
            records[0].raw_payload["amazon"]["product_title"],
            "La Compania de los Juegos | Yokai Pagoda | Juega Cartas para Evitar Recibir Puntos Negativos | Juego en Espanol",
        )
        self.assertEqual(records[0].raw_payload["amazon"]["extracted_game_title"], "Yokai Pagoda")

    def test_raises_when_amazon_search_fetch_fails(self):
        repository = FakeRepository()

        with self.assertRaisesRegex(RuntimeError, "Failed to fetch Amazon search page"):
            crawl_amazon_store_inventory(
                "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
                12,
                repository,
                browser_fetcher=lambda _url: None,
                delay_seconds=0,
            )

        self.assertEqual(repository.item_records, [])

    def test_retries_throttled_amazon_store_search_in_a_clean_context(self):
        product_url = "https://www.amazon.com.mx/dp/B0TEST1234"
        search_html = f'<html><body><a href="{product_url}">Juego recuperado</a></body></html>'
        product_html = """
        <html><head><title>Juego recuperado</title></head><body>
          <span id="productTitle">Juego recuperado</span>
          <div>ASIN: B0TEST1234</div>
        </body></html>
        """

        class RecoveringFetcher:
            def __init__(self):
                self.context_resets = 0
                self.search_fetches = 0

            def fetch(self, url):
                if "/search?" not in url:
                    return FetchResult(url=url, text=product_html)
                self.search_fetches += 1
                if self.context_resets == 0:
                    return FetchResult(
                        url=url,
                        text="<html><head><title>Documento no encontrado</title></head></html>",
                        status_code=429,
                    )
                return FetchResult(url=url, text=search_html)

            def reset_context(self):
                self.context_resets += 1

        fetcher = RecoveringFetcher()
        trace = FakeTraceLogger()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            FakeRepository(),
            browser_fetcher=fetcher.fetch,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(fetcher.search_fetches, 2)
        self.assertEqual(fetcher.context_resets, 1)
        self.assertEqual([record.title for record in records], ["Juego recuperado"])
        invalid_entries = [fields for event, fields in trace.entries if event == "amazon_inventory.search_fetch.invalid"]
        self.assertEqual(len(invalid_entries), 1)
        self.assertEqual(invalid_entries[0]["status_code"], 429)
        self.assertEqual(invalid_entries[0]["reason"], "http_status")

    def test_rejects_empty_amazon_storefront_shell_after_retries(self):
        search_url = "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2/search?terms=jue"
        shell_html = "<html><head><title>Amazon.com.mx</title></head><body>Inicio</body></html>"
        fetched_urls = []

        def fetcher(url):
            fetched_urls.append(url)
            return FetchResult(url=url, text=shell_html)

        trace = FakeTraceLogger()
        with self.assertRaisesRegex(RuntimeError, "Failed to fetch valid Amazon search page"):
            crawl_amazon_store_inventory(
                "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
                12,
                FakeRepository(),
                browser_fetcher=fetcher,
                trace_logger=trace,
                delay_seconds=0,
            )

        self.assertEqual(fetched_urls, [search_url, search_url, search_url])
        invalid_entries = [fields for event, fields in trace.entries if event == "amazon_inventory.search_fetch.invalid"]
        self.assertEqual(len(invalid_entries), 3)
        self.assertTrue(all(entry["reason"] == "missing_listing_candidates" for entry in invalid_entries))
        self.assertFalse(invalid_entries[-1]["will_retry"])

    def test_uses_long_backoff_for_amazon_throttling(self):
        self.assertEqual(
            _amazon_retry_delay_seconds(
                {"reason": "http_status", "status_code": 429, "page_title": "Documento no encontrado"},
                attempt=1,
                base_delay_seconds=1,
                jitter_fraction=0,
            ),
            60,
        )
        self.assertEqual(
            _amazon_retry_delay_seconds(
                {"reason": "http_status", "status_code": 503, "page_title": "Service unavailable"},
                attempt=2,
                base_delay_seconds=1,
                jitter_fraction=0,
            ),
            180,
        )

        jittered_delay = _amazon_retry_delay_seconds(
            {"reason": "missing_product_title", "status_code": 200, "page_title": "Amazon.com.mx"},
            attempt=1,
            base_delay_seconds=1,
        )
        self.assertGreaterEqual(jittered_delay, 48)
        self.assertLessEqual(jittered_delay, 72)

    def test_skips_when_amazon_detail_fetch_fails_after_retries(self):
        search_html = """
        <html><body>
          <a href="/Compania-Juegos-Yokai-Pagoda/dp/B0TEST1234?ref_=ast_sto_dp">
            La Compania de los Juegos | Yokai Pagoda | Juego en Espanol
          </a>
        </body></html>
        """

        detail_fetches = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_fetches.append(url)
            return None

        trace = FakeTraceLogger()
        repository = FakeRepository()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            repository,
            browser_fetcher=fetcher,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(records, [])
        self.assertEqual(detail_fetches, ["https://www.amazon.com.mx/dp/B0TEST1234"] * 3)
        self.assertEqual(repository.item_records, [])
        self.assertEqual(
            [
                fields
                for event, fields in trace.entries
                if event == "amazon_inventory.crawl.completed_with_skips"
            ],
            [
                {
                    "skipped_detail_pages": 1,
                    "skipped_source_urls": ["https://www.amazon.com.mx/dp/B0TEST1234"],
                    "processed_items": 0,
                    "store_id": 12,
                }
            ],
        )

    def test_retries_generic_amazon_detail_page_before_title_extraction(self):
        product_url = "https://www.amazon.com.mx/dp/B0B7QXY8ZS"
        search_html = f'<html><body><a href="{product_url}"></a></body></html>'
        generic_html = "<html><head><title>Amazon.com.mx</title></head><body>Inicio</body></html>"
        product_html = """
        <html><head><title>Disney Juego de Mesa : Amazon.com.mx</title></head><body>
          <span id="productTitle">Disney Juego de Mesa Infantil ¿Sabes Quién Es?</span>
          <input id="add-to-cart-button" type="submit" value="Agregar al carrito">
          <table><tr><th>ASIN</th><td>B0B7QXY8ZS</td></tr></table>
        </body></html>
        """
        detail_fetches = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_fetches.append(url)
            html = generic_html if len(detail_fetches) == 1 else product_html
            return FetchResult(url=url, text=html)

        extractor_inputs = []

        def title_extractor(record):
            extractor_inputs.append(record.title)
            return "¿Sabes Quién Es?"

        trace = FakeTraceLogger()
        repository = FakeRepository()
        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            repository,
            browser_fetcher=fetcher,
            item_title_extractor=title_extractor,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(detail_fetches, [product_url, product_url])
        self.assertEqual(extractor_inputs, ["Disney Juego de Mesa Infantil ¿Sabes Quién Es?"])
        self.assertEqual(records[0].title, "¿Sabes Quién Es?")
        invalid_entries = [fields for event, fields in trace.entries if event == "amazon_inventory.candidate.detail_fetch.invalid"]
        self.assertEqual(len(invalid_entries), 1)
        self.assertEqual(
            invalid_entries[0],
            {
                "attempt": 1,
                "expected_asin": "B0B7QXY8ZS",
                "expected_asin_present": False,
                "final_url": product_url,
                "max_attempts": 3,
                "page_title": "Amazon.com.mx",
                "product_title_present": False,
                "reason": "missing_product_title",
                "retry_in_seconds": 0.0,
                "source_url": product_url,
                "status_code": 200,
                "store_id": 11,
                "will_retry": True,
            },
        )

    def test_skips_invalid_amazon_detail_page_after_retries_without_failing_run(self):
        product_url = "https://www.amazon.com.mx/dp/B0B7QXY8ZS"
        search_html = f'<html><body><a href="{product_url}"></a></body></html>'
        generic_html = "<html><head><title>Amazon.com.mx</title></head><body>Inicio</body></html>"
        detail_fetches = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_fetches.append(url)
            return FetchResult(url=url, text=generic_html)

        extractor_inputs = []
        trace = FakeTraceLogger()
        repository = FakeRepository()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            repository,
            browser_fetcher=fetcher,
            item_title_extractor=lambda record: extractor_inputs.append(record.title) or record.title,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(records, [])
        self.assertEqual(detail_fetches, [product_url, product_url, product_url])
        self.assertEqual(extractor_inputs, [])
        self.assertEqual(repository.item_records, [])
        invalid_entries = [fields for event, fields in trace.entries if event == "amazon_inventory.candidate.detail_fetch.invalid"]
        self.assertEqual(len(invalid_entries), 3)
        self.assertEqual([entry["attempt"] for entry in invalid_entries], [1, 2, 3])
        self.assertEqual(invalid_entries[-1]["page_title"], "Amazon.com.mx")
        self.assertFalse(invalid_entries[-1]["will_retry"])
        self.assertEqual(
            len(
                [
                    fields
                    for event, fields in trace.entries
                    if event == "amazon_inventory.candidate.detail_fetch.exhausted"
                ]
            ),
            1,
        )
        self.assertEqual(
            [
                fields
                for event, fields in trace.entries
                if event == "amazon_inventory.crawl.completed_with_skips"
            ],
            [
                {
                    "skipped_detail_pages": 1,
                    "skipped_source_urls": [product_url],
                    "processed_items": 0,
                    "store_id": 11,
                }
            ],
        )

    def test_hard_browser_timeout_skips_one_detail_after_two_worker_attempts(self):
        from ludora.supervised_browser import BrowserFetchTimeout

        failed_url = "https://www.amazon.com.mx/dp/B0BAD00001"
        valid_url = "https://www.amazon.com.mx/dp/B0GOOD0001"
        search_html = f'<a href="{failed_url}">Bad</a><a href="{valid_url}">Good</a>'
        valid_html = '<span id="productTitle">Good</span><div>ASIN: B0GOOD0001</div>'
        detail_fetches = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_fetches.append(url)
            if url == failed_url:
                raise BrowserFetchTimeout("two supervised attempts timed out")
            return FetchResult(url=url, text=valid_html)

        trace = FakeTraceLogger()
        repository = FakeRepository()
        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11, repository, browser_fetcher=fetcher, trace_logger=trace, delay_seconds=0,
        )

        self.assertEqual(detail_fetches, [failed_url, valid_url])
        self.assertEqual([record.source_url for record in records], [valid_url])
        skipped = [fields for event, fields in trace.entries if event == "amazon_inventory.candidate.detail_fetch.skipped_transient"]
        self.assertEqual(len(skipped), 1)
        self.assertEqual(skipped[0]["source_url"], failed_url)

    def test_calls_product_callback_for_each_detail_retry_but_not_search_enumeration(self):
        product_url = "https://www.amazon.com.mx/dp/B0B7QXY8ZS"
        search_html = f'<html><body><a href="{product_url}"></a></body></html>'
        invalid_html = "<html><head><title>Amazon.com.mx</title></head><body>Inicio</body></html>"
        valid_html = "<html><body><span id='productTitle'>Catan</span><div>ASIN: B0B7QXY8ZS</div></body></html>"
        callback = Mock()
        fetches = []

        def fetcher(url):
            fetches.append(url)
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            return FetchResult(url=url, text=invalid_html if fetches.count(product_url) == 1 else valid_html)

        crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            FakeRepository(),
            browser_fetcher=fetcher,
            before_product_request=callback,
            delay_seconds=0,
        )

        self.assertEqual(callback.call_args_list, [((product_url,), {}), ((product_url,), {})])
        self.assertNotIn(fetches[0], [call.args[0] for call in callback.call_args_list])

    def test_returns_valid_products_and_reports_skipped_exhausted_detail_page(self):
        failed_url = "https://www.amazon.com.mx/dp/B0BAD00001"
        valid_url = "https://www.amazon.com.mx/dp/B0GOOD0001"
        search_html = f"""
        <html><body>
          <a href="{failed_url}">Producto bloqueado</a>
          <a href="{valid_url}">Producto valido</a>
        </body></html>
        """
        shell_html = "<html><head><title>Amazon.com.mx</title></head><body>Inicio</body></html>"
        valid_html = """
        <html><head><title>Producto valido</title></head><body>
          <span id="productTitle">Novelty Producto Valido</span>
          <div>ASIN: B0GOOD0001</div>
        </body></html>
        """
        detail_fetches = []

        def fetcher(url):
            if "/search?" in url:
                return FetchResult(url=url, text=search_html)
            detail_fetches.append(url)
            return FetchResult(url=url, text=shell_html if url == failed_url else valid_html)

        trace = FakeTraceLogger()
        repository = FakeRepository()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            repository,
            browser_fetcher=fetcher,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(detail_fetches, [failed_url, failed_url, failed_url, valid_url])
        self.assertEqual([record.source_url for record in records], [valid_url])
        self.assertEqual([record.source_url for record in repository.item_records], [valid_url])
        exhausted_entries = [
            fields
            for event, fields in trace.entries
            if event == "amazon_inventory.candidate.detail_fetch.exhausted"
        ]
        self.assertEqual(
            exhausted_entries,
            [
                {
                    "attempts": 3,
                    "error": f"Failed to fetch valid Amazon product detail page: {failed_url}",
                    "resume_in_seconds": 0.0,
                    "source_url": failed_url,
                    "store_id": 11,
                    "title": "Producto bloqueado",
                }
            ],
        )
        completed_with_skips_entries = [
            fields
            for event, fields in trace.entries
            if event == "amazon_inventory.crawl.completed_with_skips"
        ]
        self.assertEqual(
            completed_with_skips_entries,
            [
                {
                    "skipped_detail_pages": 1,
                    "skipped_source_urls": [failed_url],
                    "processed_items": 1,
                    "store_id": 11,
                }
            ],
        )

    def test_resets_browser_context_before_retrying_invalid_amazon_detail_page(self):
        product_url = "https://www.amazon.com.mx/dp/B0B7QXY8ZS"
        search_html = f'<html><body><a href="{product_url}"></a></body></html>'
        generic_html = "<html><head><title>Amazon.com.mx</title></head><body>B0B7QXY8ZS</body></html>"
        valid_html = """
        <html><head><title>Valid product</title></head><body>
          <span id="productTitle">Novelty Corp Juego Recuperado</span>
          <div>ASIN: B0B7QXY8ZS</div>
        </body></html>
        """

        class RecoveringFetcher:
            def __init__(self):
                self.context_resets = 0
                self.detail_fetches = 0

            def fetch(self, url):
                if "/search?" in url:
                    return FetchResult(url=url, text=search_html)
                self.detail_fetches += 1
                html = generic_html if self.context_resets == 0 else valid_html
                return FetchResult(url=url, text=html)

            def reset_context(self):
                self.context_resets += 1

        fetcher = RecoveringFetcher()
        trace = FakeTraceLogger()
        repository = FakeRepository()

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/Novelty/page/63DBDD5C-19BE-4897-A1AE-57B94E8DA3FC",
            11,
            repository,
            browser_fetcher=fetcher.fetch,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(fetcher.detail_fetches, 2)
        self.assertEqual(fetcher.context_resets, 1)
        self.assertEqual([record.title for record in records], ["Novelty Corp Juego Recuperado"])
        reset_entries = [
            fields
            for event, fields in trace.entries
            if event == "amazon_inventory.candidate.detail_fetch.context_reset.completed"
        ]
        self.assertEqual(
            reset_entries,
            [{"attempt": 1, "source_url": product_url, "store_id": 11}],
        )

    def test_crawls_brand_search_and_stores_only_matching_brand_products(self):
        brand_search_url = "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming"
        search_html = """
        <html><body>
          <a href="/Hasbro-Gaming-Clue/dp/B0HASBRO01">Hasbro Gaming | Clue | Juego de mesa</a>
          <a href="/Mattel-Games-Uno/dp/B0MATTEL01">Mattel Games | UNO</a>
        </body></html>
        """
        hasbro_product_html = """
        <html><body>
          <span id="productTitle">Hasbro Gaming | Clue | Juego de misterio</span>
          <a id="bylineInfo">Marca: Hasbro Gaming</a>
          <table>
            <tr><th>Marca</th><td>Hasbro Gaming</td></tr>
            <tr><th>ASIN</th><td>B0HASBRO01</td></tr>
          </table>
        </body></html>
        """
        mattel_product_html = """
        <html><body>
          <span id="productTitle">Mattel Games | UNO | Juego de cartas</span>
          <a id="bylineInfo">Marca: Mattel Games</a>
          <table>
            <tr><th>Marca</th><td>Mattel Games</td></tr>
            <tr><th>ASIN</th><td>B0MATTEL01</td></tr>
          </table>
        </body></html>
        """
        fetched_urls = []

        def fetcher(url):
            fetched_urls.append(url)
            if url == brand_search_url:
                return FetchResult(url=url, text=search_html)
            if "/s?" in url:
                return FetchResult(url=url, text="<html><body>No more results</body></html>")
            if url.endswith("/B0HASBRO01"):
                return FetchResult(url=url, text=hasbro_product_html)
            return FetchResult(url=url, text=mattel_product_html)

        classified = []

        def classifier(record):
            classified.append(record.title)
            return record

        repository = FakeRepository()
        trace = FakeTraceLogger()
        records = crawl_amazon_brand_inventory(
            brand_search_url,
            12,
            repository,
            brand_name="Hasbro Gaming",
            browser_fetcher=fetcher,
            item_classifier=classifier,
            item_title_extractor=lambda record: "Clue",
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(
            fetched_urls,
            [
                brand_search_url,
                "https://www.amazon.com.mx/dp/B0HASBRO01",
                "https://www.amazon.com.mx/dp/B0MATTEL01",
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming&page=2",
            ],
        )
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].title, "Clue")
        self.assertEqual(records[0].publisher, "Hasbro Gaming")
        self.assertEqual(records[0].raw_payload["amazon"]["brand"], "Hasbro Gaming")
        self.assertEqual(records[0].raw_payload["amazon"]["extracted_game_title"], "Clue")
        self.assertEqual(classified, ["Clue"])
        self.assertEqual([record.source_url for record in repository.item_records], ["https://www.amazon.com.mx/dp/B0HASBRO01"])
        mismatch_entries = [
            fields
            for event, fields in trace.entries
            if event == "amazon_inventory.candidate.skipped_brand_mismatch"
        ]
        self.assertEqual(
            mismatch_entries,
            [
                {
                    "actual_brand": "Mattel Games",
                    "expected_brand": "Hasbro Gaming",
                    "source_url": "https://www.amazon.com.mx/dp/B0MATTEL01",
                    "store_id": 12,
                    "title": "Mattel Games | UNO | Juego de cartas",
                }
            ],
        )

    def test_brand_search_uses_rendered_byline_for_asmodee_validation(self):
        brand_search_url = "https://www.amazon.com.mx/s?srs=13145563011&rh=p_89%3AAsmodee"
        product_url = "https://www.amazon.com.mx/dp/B0BJJ9TNRM"

        def fetcher(url):
            if url == brand_search_url:
                return FetchResult(url=url, text=f'<a href="{product_url}">Con toda tranquilidad</a>')
            if "/s?" in url:
                return FetchResult(url=url, text="<html><body>No more results</body></html>")
            return FetchResult(
                url=url,
                text="""
                <html><body>
                  <span id="productTitle">Con toda tranquilidad</span>
                  <a id="bylineInfo" href="/Asmodee/b/">Marca: Asmodee</a>
                  <div>ASIN: B0BJJ9TNRM</div>
                </body></html>
                """,
            )

        repository = FakeRepository()
        records = crawl_amazon_brand_inventory(
            brand_search_url,
            8,
            repository,
            brand_name="Asmodee",
            browser_fetcher=fetcher,
            delay_seconds=0,
        )

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].source_url, product_url)
        self.assertEqual(records[0].raw_payload["amazon"]["brand"], "Asmodee")
        self.assertEqual(records[0].raw_payload["amazon"]["brand_byline"], "Marca: Asmodee")
        self.assertEqual([record.source_url for record in repository.item_records], [product_url])

    def test_brand_search_skips_missing_byline_after_retries_without_failing_run(self):
        brand_search_url = "https://www.amazon.com.mx/s?srs=13145563011&rh=p_89%3AAsmodee"
        product_url = "https://www.amazon.com.mx/dp/B0BJJ9TNRM"
        detail_fetches = []

        def fetcher(url):
            if url == brand_search_url:
                return FetchResult(url=url, text=f'<a href="{product_url}">Con toda tranquilidad</a>')
            if "/s?" in url:
                return FetchResult(url=url, text="<html><body>No more results</body></html>")
            detail_fetches.append(url)
            return FetchResult(
                url=url,
                text="""
                <html><body>
                  <span id="productTitle">Con toda tranquilidad</span>
                  <div>ASIN: B0BJJ9TNRM</div>
                </body></html>
                """,
            )

        trace = FakeTraceLogger()
        repository = FakeRepository()
        records = crawl_amazon_brand_inventory(
            brand_search_url,
            8,
            repository,
            brand_name="Asmodee",
            browser_fetcher=fetcher,
            trace_logger=trace,
            delay_seconds=0,
        )

        self.assertEqual(records, [])
        self.assertEqual(detail_fetches, [product_url, product_url, product_url])
        invalid_entries = [
            fields
            for event, fields in trace.entries
            if event == "amazon_inventory.candidate.detail_fetch.invalid"
        ]
        self.assertEqual([entry["reason"] for entry in invalid_entries], ["missing_brand_byline"] * 3)
        self.assertTrue(all(entry["brand_byline_present"] is False for entry in invalid_entries))
        self.assertFalse(
            any(event == "amazon_inventory.candidate.skipped_brand_mismatch" for event, _fields in trace.entries)
        )
        self.assertEqual(repository.item_records, [])
        self.assertEqual(
            [
                fields
                for event, fields in trace.entries
                if event == "amazon_inventory.crawl.completed_with_skips"
            ],
            [
                {
                    "skipped_detail_pages": 1,
                    "skipped_source_urls": [product_url],
                    "processed_items": 0,
                    "store_id": 8,
                }
            ],
        )

    def test_crawls_brand_search_up_to_five_pages(self):
        brand_search_url = "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming"
        fetched_urls = []

        def fetcher(url):
            fetched_urls.append(url)
            if "/s?" in url:
                page = _page_number(url)
                return FetchResult(
                    url=url,
                    text=f'<a href="/Hasbro-Gaming-Game-{page}/dp/B0PAGE{page:04d}">Hasbro Gaming | Game {page}</a>',
                )
            asin = url.rsplit("/", 1)[-1]
            return FetchResult(
                url=url,
                text=f"""
                <html><body>
                  <span id="productTitle">Hasbro Gaming | Game {asin[-4:]}</span>
                  <a id="bylineInfo">Marca: Hasbro Gaming</a>
                  <table>
                    <tr><th>Marca</th><td>Hasbro Gaming</td></tr>
                    <tr><th>ASIN</th><td>{asin}</td></tr>
                  </table>
                </body></html>
                """,
            )

        repository = FakeRepository()
        records = crawl_amazon_brand_inventory(
            brand_search_url,
            12,
            repository,
            brand_name="Hasbro Gaming",
            browser_fetcher=fetcher,
            delay_seconds=0,
        )

        search_urls = [url for url in fetched_urls if "/s?" in url]
        self.assertEqual(
            search_urls,
            [
                brand_search_url,
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming&page=2",
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming&page=3",
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming&page=4",
                "https://www.amazon.com.mx/s?srs=19815643011&rh=p_89%3AHasbro%2BGaming&page=5",
            ],
        )
        self.assertEqual(len(records), 5)
        self.assertEqual(len(repository.item_records), 5)
        self.assertNotIn("page=6", " ".join(fetched_urls))

    def test_skips_existing_amazon_store_urls_before_fetch_and_product_work(self):
        product_url = "https://www.amazon.com.mx/dp/B0DZL3YFC5"
        repository = FakeRepository(existing_urls={(12, product_url)})
        fetched_urls = []
        trace = FakeTraceLogger()
        throttle = Mock()
        classifier = Mock()
        processor = Mock()
        title_extractor = Mock()

        def fetcher(url):
            fetched_urls.append(url)
            if "/dp/" in url:
                return FetchResult(url=url, text='<span id="productTitle">Catfe</span><input id="add-to-cart-button"><span>B0DZL3YFC5</span>')
            return FetchResult(
                url=url,
                text='<a href="/Compa%C3%B1%C3%ADa-Juegos-Catfe/dp/B0DZL3YFC5?ref_=ast_sto_dp">Catfé</a>',
            )

        records = crawl_amazon_store_inventory(
            "https://www.amazon.com.mx/stores/page/00565807-102E-497A-894A-3434B4619BD2",
            12,
            repository,
            browser_fetcher=fetcher,
            delay_seconds=0,
            trace_logger=trace,
            before_product_request=throttle,
            item_classifier=classifier,
            item_processor=processor,
            item_title_extractor=title_extractor,
        )

        self.assertEqual(records, [])
        self.assertEqual(repository.exists_checks, [(12, product_url)])
        self.assertEqual(len(fetched_urls), 1)
        for dependency in (throttle, classifier, processor.process_candidate, title_extractor):
            dependency.assert_not_called()
        self.assertEqual(repository.item_records, [])
        skip_fields = [fields for event, fields in trace.entries if event == "amazon_inventory.candidate.skipped_existing"]
        self.assertEqual(len(skip_fields), 1)
        self.assertEqual(skip_fields[0]["stage"], "before_fetch")
        self.assertFalse(any(event == "amazon_inventory.candidate.detail_fetch.start" for event, _ in trace.entries))

    def test_known_amazon_brand_url_skips_while_new_product_is_validated_and_processed(self):
        known_url = "https://www.amazon.com.mx/dp/B0HASBRO01"
        new_url = "https://www.amazon.com.mx/dp/B0HASBRO02"
        search_url = "https://www.amazon.com.mx/s?rh=p_89%3AHasbro%2BGaming"
        repository = FakeRepository(existing_urls={(12, known_url)})
        fetched_urls = []
        throttle = Mock()
        classifier = Mock()
        processor = Mock()
        trace = FakeTraceLogger()

        def fetcher(url):
            fetched_urls.append(url)
            if url == search_url:
                return FetchResult(url=url, text=f'<a href="{known_url}">Known Clue</a><a href="{new_url}">New Clue</a>')
            if "/s?" in url:
                return FetchResult(url=url, text="<html>No more results</html>")
            return FetchResult(url=url, text='<span id="productTitle">Hasbro Gaming Clue</span>'
                               '<a id="bylineInfo">Marca: Hasbro Gaming</a>'
                               '<table><tr><th>Marca</th><td>Hasbro Gaming</td></tr>'
                               '<tr><th>ASIN</th><td>B0HASBRO02</td></tr></table>')

        records = crawl_amazon_brand_inventory(
            search_url, 12, repository, brand_name="Hasbro Gaming", browser_fetcher=fetcher,
            trace_logger=trace, delay_seconds=0, before_product_request=throttle,
            item_classifier=classifier, item_processor=processor)

        self.assertEqual([url for url in fetched_urls if "/dp/" in url], [new_url])
        self.assertEqual([call.args[0] for call in throttle.call_args_list], [new_url])
        self.assertEqual([record.source_url for record in records], [new_url])
        self.assertEqual([record.source_url for record in repository.item_records], [new_url])
        classifier.assert_called_once()
        processor.process_candidate.assert_called_once()
        self.assertEqual([fields["source_url"] for event, fields in trace.entries
                          if event == "amazon_inventory.candidate.detail_fetch.start"], [new_url])


def _page_number(url):
    if "page=" not in url:
        return 1
    return int(url.rsplit("page=", 1)[1].split("&", 1)[0])


if __name__ == "__main__":
    unittest.main()
