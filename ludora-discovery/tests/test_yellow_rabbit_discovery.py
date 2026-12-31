import sys
import unittest
from html import escape
from pathlib import Path
from unittest.mock import Mock, call


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.webfetch import FetchResult
from ludora.yellow_rabbit_discovery import discover_yellow_rabbit_product_urls


ORIGIN = "https://yellowrabbit.mx"
COLLECTION = ORIGIN + "/collections/juegos-de-mesa-1"
BOARD_GAME = ORIGIN + "/collections/types?q=Board%20Game"
BOARD_GAME_PAGE_2 = ORIGIN + "/collections/types?page=2&q=Board+Game"
BOARD_GAME_PAGE_3 = ORIGIN + "/collections/types?page=3&q=Board+Game"


def _card(title_href, media_href=None):
    return (
        '<div class="card product-card product-card--card">'
        f'<div class="product-card__media"><a class="block relative media" '
        f'href="{escape(media_href or title_href)}"><img src="box.jpg"></a></div>'
        '<div class="product-card__content">'
        f'<a class="product-card__title reversed-link" href="{escape(title_href)}">Game</a>'
        '</div></div>'
    )


def _page_link(number, href):
    return f'<a class="page rounded-full" aria-label="Página {number}" href="{escape(href)}">{number}</a>'


def _next_link(href):
    return f'<a class="next font-medium" aria-label="Siguiente" href="{escape(href)}">Siguiente</a>'


def _listing(*cards, count, pager="", head="", before_catalog=""):
    unit = "producto" if count == 1 else "productos"
    catalog_cards = "".join(cards)
    recommendation = _card("/products/recommended")
    overlay = _card("/products/overlay")
    return (
        f'<html><head>{head}</head><body>'
        '<div class="pagination"><a class="next" href="/pages/events">Next event</a></div>'
        f'<motion-list class="card-grid">{recommendation}</motion-list>'
        f'{before_catalog}'
        f'<p id="ProductCount" role="status">{count} {unit}</p>'
        '<div id="ProductGridContainer">'
        f'<motion-list class="card-grid card-grid--4">{catalog_cards}'
        '<a class="product-card__title" href="/products/non-card">Other</a></motion-list>'
        f'{overlay}{pager}</div></body></html>'
    )


class YellowRabbitDiscoveryTests(unittest.TestCase):
    def test_enumerates_current_catalogs_and_keeps_first_seen_canonical_products(self):
        collection_page_2 = COLLECTION + "?page=2"
        pages = {
            COLLECTION: _listing(
                _card("/products/shared", "/collections/juegos-de-mesa-1/products/SHARED?variant=1"),
                count=2,
                head='<link rel="next" href="/collections/juegos-de-mesa-1?page=2">',
                pager=f'<div class="pagination">{_page_link(2, collection_page_2)}{_next_link(collection_page_2)}</div>',
            ),
            collection_page_2: _listing(
                _card("/products/collection-only"), count=2,
                pager=f'<div class="pagination">{_page_link(1, COLLECTION)}<span class="page current">2</span></div>',
            ),
            BOARD_GAME: _listing(
                _card("/products/type-first"), _card("/collections/types/products/SHARED?variant=2"),
                count=4,
                pager=(f'<div class="pagination">{_page_link(3, BOARD_GAME_PAGE_3)}'
                       f'<div>{_next_link(BOARD_GAME_PAGE_2)}</div></div>'),
            ),
            BOARD_GAME_PAGE_2: _listing(
                _card("/products/type-second", "https://www.yellowrabbit.mx/products/TYPE-SECOND?variant=42"),
                count=4,
                pager=f'<div class="pagination">{_page_link(3, BOARD_GAME_PAGE_3)}</div>',
            ),
            BOARD_GAME_PAGE_3: _listing(_card("/products/type-third"), count=4),
        }
        fetcher = Mock(side_effect=lambda url: FetchResult(url, pages[url]))

        products = discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

        self.assertEqual(fetcher.call_args_list, [call(url) for url in pages])
        self.assertEqual(products, [
            (ORIGIN + "/products/shared", COLLECTION),
            (ORIGIN + "/products/collection-only", collection_page_2),
            (ORIGIN + "/products/type-first", BOARD_GAME),
            (ORIGIN + "/products/type-second", BOARD_GAME_PAGE_2),
            (ORIGIN + "/products/type-third", BOARD_GAME_PAGE_3),
        ])

    def test_rejects_a_malformed_next_link_even_with_a_valid_numbered_link(self):
        for href in ("", COLLECTION + "?page=3", BOARD_GAME_PAGE_2, COLLECTION + "?page=2&sort_by=title"):
            with self.subTest(href=href):
                page = _listing(
                    _card("/products/first"), count=1,
                    pager=(f'<div class="pagination">{_page_link(2, COLLECTION + "?page=2")}'
                           f'{_next_link(href)}</div>'),
                )
                fetcher = Mock(return_value=FetchResult(COLLECTION, page))

                with self.assertRaisesRegex(RuntimeError, "invalid pagination link"):
                    discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

                fetcher.assert_called_once_with(COLLECTION)

    def test_rejects_early_end_after_an_advertised_later_page(self):
        page_2 = COLLECTION + "?page=2"
        page_3 = COLLECTION + "?page=3"
        pages = {
            COLLECTION: _listing(
                _card("/products/first"), count=2,
                pager=f'<div class="pagination">{_page_link(3, page_3)}{_next_link(page_2)}</div>',
            ),
            page_2: _listing(_card("/products/second"), count=2),
        }
        fetcher = Mock(side_effect=lambda url: FetchResult(url, pages[url]))

        with self.assertRaisesRegex(RuntimeError, "pagination missing page 3"):
            discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

        self.assertEqual(fetcher.call_args_list, [call(COLLECTION), call(page_2)])

    def test_rejects_a_terminal_page_short_of_the_advertised_distinct_count(self):
        page = _listing(
            _card("/products/first"), _card("/collections/juegos-de-mesa-1/products/FIRST?variant=1"), count=2,
        )
        fetcher = Mock(return_value=FetchResult(COLLECTION, page))

        with self.assertRaisesRegex(RuntimeError, "advertised 2 products but found 1 unique product URL"):
            discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

        fetcher.assert_called_once_with(COLLECTION)

    def test_ignores_nested_non_catalog_markup_inside_the_current_container(self):
        other_card = _card("/products/recommendation")
        next_link = _next_link("/pages/recommendations?page=2")
        title_link = '<a class="product-card__title" href="/products/preview">Preview</a>'
        decoys = (
            ("container", f'<quick-view><motion-list class="card-grid">{other_card}</motion-list></quick-view>'),
            ("container", f'<nav><div class="pagination">{next_link}</div></nav>'),
            ("container", '<template><a rel="next" href="/pages/recommendations?page=2">Next</a></template>'),
            ("grid", f'<section>{other_card}</section>'),
            ("card", f'<template>{title_link}</template>'),
            ("card", f'<quick-view><overlay-element>{title_link}</overlay-element></quick-view>'),
            ("card", f'<div inert>{title_link}</div>'),
        )
        for placement, decoy in decoys:
            with self.subTest(placement=placement, decoy=decoy):
                pages = {
                    COLLECTION: f'''
                        <p id="ProductCount" role="status">1 producto</p>
                        <div id="ProductGridContainer">
                            {decoy if placement == "container" else ""}
                            <motion-list class="card-grid">
                                {decoy if placement == "grid" else ""}
                                <div class="card product-card">
                                    {decoy if placement == "card" else ""}
                                    <a class="product-card__title" href="/products/first">Game</a>
                                </div>
                            </motion-list>
                        </div>
                    ''',
                    BOARD_GAME: _listing(_card("/products/second"), count=1),
                }
                fetcher = Mock(side_effect=lambda url: FetchResult(url, pages[url]))

                products = discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

                self.assertEqual(fetcher.call_args_list, [call(COLLECTION), call(BOARD_GAME)])
                self.assertEqual(products, [
                    (ORIGIN + "/products/first", COLLECTION),
                    (ORIGIN + "/products/second", BOARD_GAME),
                ])

    def test_uses_rel_next_outside_the_current_catalog_container(self):
        collection_page_2 = COLLECTION + "?page=2"
        placements = {
            "head": f'<link rel="next" href="{collection_page_2}">',
            "before_catalog": f'<a rel="next" href="{collection_page_2}">Next</a>',
        }
        for placement, link in placements.items():
            with self.subTest(placement=placement):
                pages = {
                    COLLECTION: _listing(_card("/products/first"), count=2, **{placement: link}),
                    collection_page_2: _listing(_card("/products/second"), count=2),
                    BOARD_GAME: _listing(_card("/products/third"), count=1),
                }
                fetcher = Mock(side_effect=lambda url: FetchResult(url, pages[url]))

                products = discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

                self.assertEqual(fetcher.call_args_list, [call(url) for url in pages])
                self.assertEqual(products, [
                    (ORIGIN + "/products/first", COLLECTION),
                    (ORIGIN + "/products/second", collection_page_2),
                    (ORIGIN + "/products/third", BOARD_GAME),
                ])

    def test_rejects_missing_and_unclosed_catalog_grids(self):
        unclosed_grid = '<div id="ProductGridContainer"><motion-list class="card-grid">' + _card("/products/first")
        for page in (
            _listing(count=1),
            unclosed_grid,
            unclosed_grid + '</div>',
        ):
            with self.subTest(page=page):
                fetcher = Mock(return_value=FetchResult(COLLECTION, page))

                with self.assertRaisesRegex(RuntimeError, "missing a usable product grid"):
                    discover_yellow_rabbit_product_urls(fetcher=fetcher, store_id=86)

                fetcher.assert_called_once_with(COLLECTION)
