from __future__ import annotations

import re
from collections.abc import Callable
from html.parser import HTMLParser
from urllib.parse import SplitResult, parse_qs, quote, unquote, urldefrag, urljoin, urlsplit

from ludora.cancellation import CancellationToken, raise_if_cancelled
from ludora.trace import NullTraceLogger, TraceLogger
from ludora.webfetch import FetchResult, fetch_with_transient_retries


YELLOW_RABBIT_ORIGIN = "https://yellowrabbit.mx"
YELLOW_RABBIT_HOSTS = {"yellowrabbit.mx", "www.yellowrabbit.mx"}
YELLOW_RABBIT_LISTINGS = ("/collections/juegos-de-mesa-1", "/collections/types?q=Board%20Game")
MAX_LISTING_PAGES = 500
PRODUCT_PATH = re.compile(r"/(?:collections/[^/]+/)?products/([^/]+)/?")
PRODUCT_COUNT = re.compile(r"\s*([0-9]{1,6})\s+(?:artículos?|productos?)\s*", re.IGNORECASE)
TRACE_PREFIX = "inventory.yellow_rabbit_listing"
_VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
_EXCLUDED_TAGS = {"dialog", "nav", "noscript", "overlay-element", "quick-view", "template"}


class _ListingParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.product_links: list[str] = []
        self.page_links: list[tuple[str, bool]] = []
        self.advertised_product_count = 0
        self._legacy_grid_depth = 0
        self._legacy_pagination_depth = 0
        self._count_text: list[str] | None = None
        self._elements: list[tuple[str, str | None]] = []
        self._unclosed_current_grid = False

    @property
    def has_unclosed_grid(self) -> bool:
        return (
            bool(self._legacy_grid_depth)
            or self._unclosed_current_grid
            or any(scope == "grid" for _, scope in self._elements)
        )

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        classes = (attributes.get("class") or "").split()
        element_id = attributes.get("id")
        if tag == "ul" and (self._legacy_grid_depth or element_id == "main-collection-product-grid"):
            self._legacy_grid_depth += 1
        if tag == "div" and (self._legacy_pagination_depth or "pagination_collection" in classes):
            self._legacy_pagination_depth += 1

        scope = self._current_scope(tag, attributes, classes)
        if tag not in _VOID_TAGS:
            self._elements.append((tag, scope))

        if tag == "p" and (
            "mobile-facets__count" in classes or (element_id == "ProductCount" and scope != "excluded")
        ):
            self._count_text = []
        href = (attributes.get("href") or "").strip()
        explicit_next = tag in {"link", "a"} and "next" in (attributes.get("rel") or "").casefold().split()
        if explicit_next and scope == "excluded" and any(
            ancestor_scope == "container" for _, ancestor_scope in self._elements
        ):
            explicit_next = False
        numbered_page = False
        if tag == "a":
            if scope == "pager":
                explicit_next = explicit_next or "next" in classes
                numbered_page = "page" in classes
            if self._legacy_pagination_depth:
                numbered_page = numbered_page or {"item", "link"}.issubset(classes)
        if explicit_next or numbered_page:
            self.page_links.append((href, explicit_next))
        card_link = scope == "card" and ("media" in classes or "product-card__title" in classes)
        if tag == "a" and href and (self._legacy_grid_depth or card_link):
            self.product_links.append(href)

    def _current_scope(self, tag: str, attributes: dict[str, str | None], classes: list[str]) -> str | None:
        parent_scope = self._elements[-1][1] if self._elements else None
        if parent_scope == "excluded" or tag in _EXCLUDED_TAGS or "inert" in attributes:
            return "excluded"
        if tag == "div" and attributes.get("id") == "ProductGridContainer":
            return "container"
        # Match the grid, pager, and card roots as direct children of their expected parents.
        if parent_scope == "container" and tag == "motion-list" and "card-grid" in classes:
            return "grid"
        if parent_scope == "container" and tag == "div" and "pagination" in classes:
            return "pager"
        if parent_scope == "grid" and tag == "div" and "product-card" in classes:
            return "card"
        if parent_scope == "card" and (tag == "motion-list" or "product-card" in classes):
            return "excluded"
        if parent_scope in {"card", "pager"}:
            return parent_scope
        return None

    def handle_endtag(self, tag: str) -> None:
        if tag == "ul" and self._legacy_grid_depth:
            self._legacy_grid_depth -= 1
        if tag == "div" and self._legacy_pagination_depth:
            self._legacy_pagination_depth -= 1
        for index in range(len(self._elements) - 1, -1, -1):
            if self._elements[index][0] == tag:
                if any(scope == "grid" for _, scope in self._elements[index + 1:]):
                    self._unclosed_current_grid = True
                del self._elements[index:]
                break
        if tag == "p" and self._count_text is not None:
            count = PRODUCT_COUNT.fullmatch("".join(self._count_text))
            if count is not None:
                self.advertised_product_count = max(self.advertised_product_count, int(count[1]))
            self._count_text = None

    def handle_data(self, data: str) -> None:
        if self._count_text is not None:
            self._count_text.append(data)


def is_yellow_rabbit_store_url(url: str) -> bool:
    return _store_url_parts(url) is not None


def discover_yellow_rabbit_product_urls(
    *,
    fetcher: Callable[[str], FetchResult | None],
    store_id: int | None,
    trace_logger: TraceLogger | None = None,
    cancellation_token: CancellationToken | None = None,
) -> list[tuple[str, str]]:
    """Return ordered (product URL, first listing page URL) pairs for both catalogs."""
    trace = trace_logger or NullTraceLogger()
    products: dict[str, str] = {}
    for listing in YELLOW_RABBIT_LISTINGS:
        page_url = YELLOW_RABBIT_ORIGIN + listing
        listing_parts = urlsplit(page_url)
        listing_query = parse_qs(listing_parts.query)
        last_advertised_page = 1
        advertised_product_count = 0
        source_products: set[str] = set()
        trace.log(f"{TRACE_PREFIX}.start", source_url=page_url, store_id=store_id)
        for page_number in range(1, MAX_LISTING_PAGES + 1):
            raise_if_cancelled(cancellation_token)
            trace_fields = {"store_id": store_id, "page_number": page_number, "fetch_method": "static"}
            trace.log(f"{TRACE_PREFIX}.page_fetch.start", source_url=page_url, **trace_fields)
            fetched = fetch_with_transient_retries(
                page_url, fetcher, trace_event=f"{TRACE_PREFIX}.page_fetch.http_error",
                trace_logger=trace, trace_fields=trace_fields, cancellation_token=cancellation_token,
            )
            raise_if_cancelled(cancellation_token)
            if fetched is None or not 200 <= fetched.status_code < 300:
                status = f" (HTTP {fetched.status_code})" if fetched is not None else ""
                raise RuntimeError(f"Yellow Rabbit listing fetch failed: {page_url}{status}")
            if _listing_page_number(fetched.url, listing_parts.path, listing_query) != page_number:
                raise RuntimeError(f"Yellow Rabbit unexpected listing page URL: {page_url} resolved to {fetched.url}")

            parser = _ListingParser()
            try:
                parser.feed(fetched.text)
                parser.close()
            except (AssertionError, ValueError) as exc:
                raise RuntimeError(f"Yellow Rabbit listing HTML could not be parsed: {fetched.url}") from exc
            page_products = dict.fromkeys(
                product_url for href in parser.product_links
                if (product_url := _product_url(href, fetched.url)) is not None
            )
            if not page_products or parser.has_unclosed_grid:
                raise RuntimeError(f"Yellow Rabbit listing missing a usable product grid: {fetched.url}")
            advertised_product_count = max(advertised_product_count, parser.advertised_product_count)
            source_products.update(page_products)
            for product_url in page_products:
                products.setdefault(product_url, fetched.url)

            next_url = None
            for href, explicit_next in parser.page_links:
                linked_url = _resolved_url(href, fetched.url)
                linked_page = _listing_page_number(linked_url, listing_parts.path, listing_query)
                if linked_page is None or (explicit_next and linked_page != page_number + 1):
                    raise RuntimeError(f"Yellow Rabbit invalid pagination link on {fetched.url}: {href!r}")
                last_advertised_page = max(last_advertised_page, linked_page)
                if linked_page == page_number + 1 and next_url is None:
                    next_url = linked_url
            if next_url is None and page_number < last_advertised_page:
                raise RuntimeError(f"Yellow Rabbit pagination missing page {page_number + 1}: {fetched.url}")
            trace.log(f"{TRACE_PREFIX}.page.completed", source_url=fetched.url, next_url=next_url,
                      page_product_count=len(page_products), product_url_count=len(products), **trace_fields)
            if next_url is None:
                if len(source_products) < advertised_product_count:
                    raise RuntimeError(
                        f"Yellow Rabbit listing advertised {advertised_product_count} products but found "
                        f"{len(source_products)} unique product URLs: {fetched.url}"
                    )
                break
            page_url = next_url
        else:
            raise RuntimeError(f"Yellow Rabbit listing exceeded {MAX_LISTING_PAGES} pages: {listing}")
    trace.log(f"{TRACE_PREFIX}.completed", store_id=store_id, product_url_count=len(products))
    return list(products.items())


def _store_url_parts(url: str) -> SplitResult | None:
    try:
        parsed = urlsplit(url)
        if (parsed.scheme in {"https", "http"} and parsed.hostname in YELLOW_RABBIT_HOSTS
                and parsed.username is None and parsed.password is None and parsed.port in {None, 80, 443}):
            return parsed
    except ValueError:
        pass
    return None


def _listing_page_number(url: str, path: str, listing_query: dict[str, list[str]]) -> int | None:
    parsed = _store_url_parts(url)
    if parsed is None or parsed.path.rstrip("/") != path:
        return None
    query = parse_qs(parsed.query, keep_blank_values=True)
    page = query.pop("page", ["1"])
    if query != listing_query or len(page) != 1 or not re.fullmatch(r"[1-9][0-9]{0,5}", page[0]):
        return None
    return int(page[0])


def _product_url(href: str, page_url: str) -> str | None:
    parsed = _store_url_parts(_resolved_url(href, page_url))
    match = PRODUCT_PATH.fullmatch(parsed.path) if parsed is not None else None
    if match is None:
        return None
    handle = unquote(match[1]).lower()
    if not re.fullmatch(r"[\w-]+", handle):
        return None
    return f"{YELLOW_RABBIT_ORIGIN}/products/{quote(handle)}"


def _resolved_url(href: str, page_url: str) -> str:
    try:
        return urldefrag(urljoin(page_url, href)).url if href else ""
    except ValueError:
        return ""
