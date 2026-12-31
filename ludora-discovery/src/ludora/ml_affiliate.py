"""Mercado Libre México affiliate lists. Only list pages are ever requested."""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass, field, replace
from html.parser import HTMLParser
from time import monotonic
from urllib.parse import parse_qs, urljoin, urlsplit

from ludora.cancellation import CancellationToken, OperationCancelled, raise_if_cancelled
from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_detail_extraction import _detect_item_language_detail
from ludora.trace import NullTraceLogger, TraceLogger
from ludora.webfetch import FetchResult, retry_after_seconds_from_headers

PLATFORM = "ml_affiliate"
_LIST_HOSTS = {"www.mercadolibre.com.mx", "mercadolibre.com.mx"}
_PRODUCT_HOSTS = _LIST_HOSTS | {"articulo.mercadolibre.com.mx"}
_LIST_PATH = re.compile(r"/social/[\w.-]+/lists/[\w-]+/?")
_SELLER_ID = re.compile(r"MLM[0-9]+")
_PAGE_CONTEXT = re.compile(r"_n\.ctx\.r\s*=\s*")
_MONEY = re.compile(
    r"(?:Ahora:\s*)?([\d,. ]+?)\s+pesos? mexicanos?(?: con (\d{1,2}) centavos?)?", re.I
)
_VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
         "param", "source", "track", "wbr"}


def _list_path(url: str) -> str:
    parsed = urlsplit(url)
    if (parsed.scheme == "https" and parsed.netloc.lower() in _LIST_HOSTS
            and _LIST_PATH.fullmatch(parsed.path)):
        return parsed.path.rstrip("/")
    return ""


def _is_list_url(url: str) -> bool:
    if re.search(r"[\\\s\x00-\x1f\x7f-\x9f]", url):
        return False
    parsed = urlsplit(url)
    if any(segment in {".", ".."} for segment in parsed.path.split("/")):
        return False
    return bool(_list_path(url) or (
        parsed.scheme == "https" and parsed.netloc.lower() == "meli.la"
        and re.fullmatch(r"/[A-Za-z0-9_-]+/?", parsed.path)
    ))


def _request_identity(url: str) -> tuple[str, str, str, str]:
    # Chromium omits fragments from requests and normalizes the scheme and host.
    parsed = urlsplit(url)
    return parsed.scheme.lower(), parsed.netloc.lower(), parsed.path, parsed.query


def list_urls(store_url: str) -> tuple[str, ...]:
    """Validate all entries before opening a browser and keep the first spelling of each URL."""
    unique = {}
    for index, value in enumerate(store_url.split(","), start=1):
        url = value.strip()
        if not _is_list_url(url):
            raise ValueError(
                f"ml_affiliate requires a Mercado Libre México list URL or meli.la share link at position {index}"
            )
        unique.setdefault(_request_identity(url), url)
    return tuple(unique.values())


def _total_items(html: str) -> int | None:
    totals = set(re.findall(r'"totalItems"\s*:\s*([^,}\s]+)', html))
    if len(totals) != 1:
        return None
    value = totals.pop()
    return int(value) if re.fullmatch(r"0|[1-9][0-9]{0,8}", value) else None


def fetch_list_page(
    page, url: str, *, timeout_ms: int, before_navigation: Callable[[str], None] | None,
    cancellation_token: CancellationToken | None, trace_logger: TraceLogger | None,
) -> FetchResult:
    """Navigate once in a dedicated Chromium context, including checks on every redirect."""
    from playwright.sync_api import Error as PlaywrightError, TimeoutError as PlaywrightTimeout

    raise_if_cancelled(cancellation_token)
    if not _is_list_url(url):
        raise ValueError("Mercado Libre navigation requires a list URL")
    trace = trace_logger or NullTraceLogger()
    path = _list_path(url)
    share = _request_identity(url) if not path else None
    context = page.context
    # Playwright routes only see the first request of an HTTP redirect chain.
    # Chromium's Fetch domain pauses each hop before sending it to the server.
    session = context.new_cdp_session(page)
    frame_id = session.send("Page.getFrameTree")["frameTree"]["frame"]["id"]

    def check_document(event):
        nonlocal path
        target = event["request"]["url"]
        destination = _list_path(target)
        allowed = (
            event.get("frameId") == frame_id and event["request"]["method"] == "GET"
            and ((destination and (not path or destination == path))
                 or (not path and _request_identity(target) == share))
        )
        if allowed:
            path = path or destination
            session.send("Fetch.continueRequest", {"requestId": event["requestId"]})
        else:
            session.send("Fetch.failRequest", {"requestId": event["requestId"], "errorReason": "BlockedByClient"})
            trace.log("ml_affiliate.navigation.blocked", host=urlsplit(target).hostname)

    def block_other_pages(route):
        # A popup can issue its first request before a CDP session can attach.
        if route.request.is_navigation_request():
            try:
                main = route.request.frame == page.main_frame
            except PlaywrightError:
                main = False
            if not main:
                route.abort()
                return
        route.fallback()

    session.on("Fetch.requestPaused", check_document)
    session.send("Fetch.enable", {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]})
    context.route("**/*", block_other_pages)
    try:
        if before_navigation:
            before_navigation(url)
        raise_if_cancelled(cancellation_token)
        response = page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        if response is None:
            raise ValueError("Mercado Libre list navigation returned no response")
        if response.status != 200:
            return FetchResult(url=page.url, text="", status_code=response.status,
                               retry_after_seconds=retry_after_seconds_from_headers(response.headers))
        if not path or _list_path(page.url) != path:
            raise ValueError("Mercado Libre did not open the requested list")
        try:
            page.wait_for_selector(
                '.poly-card:has(a.poly-component__title[href*="source=lists"]) '
                ':is(.poly-price__current .andes-money-amount__fraction, [aria-label^="Ahora:"])',
                state="attached", timeout=min(timeout_ms, 8_000),
            )
        except PlaywrightTimeout:
            trace.log("ml_affiliate.cards.wait_timeout", source_url=url)
        raise_if_cancelled(cancellation_token)
        html = page.content()
        total = _total_items(html)
        # The affiliate pager hydrates after the priced cards, even on the
        # final page. Small lists have no pager and need no additional wait.
        if total and total > page.locator('.poly-card a.poly-component__title[href*="source=lists"]').count():
            try:
                page.wait_for_selector(
                    ".aff-social-pagination__container .andes-pagination__button--next > a.andes-pagination__link",
                    state="attached", timeout=min(timeout_ms, 3_000),
                )
            except PlaywrightTimeout:
                trace.log("ml_affiliate.pagination.wait_timeout", source_url=url)
            raise_if_cancelled(cancellation_token)
            html = page.content()
        return FetchResult(url=page.url, text=html, status_code=response.status)
    finally:
        context.unroute("**/*", block_other_pages)


def _listing_id(href: str) -> str:
    """The catalog product (/p/MLM...) may have several distinct seller listings."""
    parsed = urlsplit(href)
    if parsed.scheme != "https" or parsed.netloc.lower() not in _PRODUCT_HOSTS:
        return ""
    params = parse_qs(f"{parsed.query}&{parsed.fragment}", keep_blank_values=True)
    if set(params.get("source", ())) != {"lists"}:
        return ""
    wids = set(params.get("wid", ()))
    article = re.match(r"^/MLM-(\d+)(?:-|/|$)", parsed.path)
    if article:
        wids.add("MLM" + article[1])
    elif not re.search(r"/(?:up|p)/MLMU?\d+/?$", parsed.path):
        return ""
    if len(wids) != 1:
        return ""
    sku = wids.pop()
    return sku if _SELLER_ID.fullmatch(sku) else ""


@dataclass
class _Card:
    href: str = ""
    title: str = ""
    image: str = ""
    whole: str = ""
    cents: str = ""

    def candidate(self, sku: str, store_id: int | None, store_url: str) -> DiscoveryItemCandidateRecord | None:
        title = " ".join(self.title.split())
        if not title or not re.fullmatch(r"[0-9]{0,2}", self.cents):
            return None
        if not re.fullmatch(r"[0-9]+|[0-9]{1,3}(?:[,. ][0-9]{3})+", self.whole):
            return None
        whole = re.sub(r"[,. ]", "", self.whole)
        if len(whole) > 10 or (int(whole) == 0 and not int(self.cents or 0)):
            return None
        price = f"{whole}.{self.cents.zfill(2)}"
        language = _detect_item_language_detail(title, urlsplit(self.href).path, "", "")
        return DiscoveryItemCandidateRecord(
            store_id=store_id, source_listing_url=store_url, source_url=self.href,
            # This stable key is used solely for deduplication, never for navigation.
            source_url_origin=f"https://articulo.mercadolibre.com.mx/MLM-{sku[3:]}",
            store_sku=sku, title=title, image_url=self.image,
            language=language.language, language_source=language.source, language_evidence=language.evidence,
            raw_price=f"$ {price}", price=price, price_source=PLATFORM,
            # A readable priced listing counts as available even if its card says sold out or paused.
            availability="available", availability_source=PLATFORM,
            raw_payload={"platform": PLATFORM, "listing_id": sku},
        )


class _ListParser(HTMLParser):
    """Read rendered anchors rather than metadata URL templates with tracking placeholders."""
    def __init__(self):
        super().__init__()
        self.cards: list[_Card] = []
        self.card_count = 0
        self.next_url = ""
        self._in_script = False
        self._contexts: list[tuple[str, int]] = []
        self._pagination: list[tuple[str, list[str]]] = []
        self._card: _Card | None = None
        self._stack: list[tuple[str, str]] = []

    def handle_starttag(self, tag, attrs):
        self._in_script = tag == "script"
        attrs = dict(attrs)
        classes = (attrs.get("class") or "").split()
        if tag in {"a", "link"} and attrs.get("href"):
            # The rendered affiliate pager marks the parent button, not the link.
            parent, buttons = self._pagination[-1] if self._pagination else ("", [])
            disabled = ("andes-pagination__button--disabled" in buttons
                        or attrs.get("aria-disabled") == "true" or "disabled" in attrs)
            next_button = (parent == "li" and "andes-pagination__button--next" in buttons
                           and tag == "a" and "andes-pagination__link" in classes)
            if not disabled and (next_button or "next" in (attrs.get("rel") or "").split()
                                 or "andes-pagination__link--next" in classes):
                self.next_url = attrs["href"]
        if tag not in _VOID and (self._pagination or "aff-social-pagination__container" in classes):
            self._pagination.append((tag, classes))
        if "poly-card" in classes:
            self.card_count += 1
            self._card = _Card()
            self._stack.clear()
        card = self._card
        if card is None:
            return
        field = self._stack[-1][1] if self._stack else ""
        if tag == "a" and "poly-component__title" in classes:
            card.href = (attrs.get("href") or "").strip()
            field = "title"
        elif tag == "img" and "poly-component__picture" in classes:
            src = attrs.get("data-src") or attrs.get("src") or ""
            image = urlsplit(src)
            if image.scheme == "https" and image.netloc.lower().endswith(".mlstatic.com"):
                card.image = src
        elif tag in {"s", "del"} or any(
            "installment" in cls or "discount" in cls or "previous" in cls for cls in classes
        ):
            field = "ignore"
        elif "poly-price__current" in classes:
            field = "price"
        elif field != "ignore":
            label = (attrs.get("aria-label") or "").strip()
            money = _MONEY.fullmatch(label)
            if money and (field == "price" or label.lower().startswith("ahora:")):
                card.whole, card.cents = money[1], money[2] or ""
                field = "ignore"
            elif field == "price" and "andes-money-amount__fraction" in classes:
                field = "whole"
            elif field == "price" and "andes-money-amount__cents" in classes:
                field = "cents"
        if tag not in _VOID:
            self._stack.append((tag, field))

    def handle_data(self, data):
        if self._in_script:
            script = data.lstrip()
            match = _PAGE_CONTEXT.match(script)
            if match:
                self._contexts.append((script, match.end()))
        if self._card is None or not self._stack:
            return
        field = self._stack[-1][1]
        if field == "title":
            self._card.title += data
        elif field == "whole":
            self._card.whole = data.strip()
        elif field == "cents":
            self._card.cents = data.strip()

    def handle_endtag(self, tag):
        if tag == "script":
            self._in_script = False
        if self._pagination and self._pagination[-1][0] == tag:
            self._pagination.pop()
        if not self._stack or self._stack[-1][0] != tag:
            return
        self._stack.pop()
        if not self._stack and self._card is not None:
            self.cards.append(self._card)
            self._card = None

    def confirms_empty_list(self, list_id: str) -> bool:
        # A loading shell can contain the expected route and an unrelated zero cart total.
        if len(self._contexts) != 1:
            return False

        def unique_fields(pairs):
            fields = dict(pairs)
            if len(fields) != len(pairs):
                raise ValueError("Ambiguous list metadata")
            return fields

        payload, start = self._contexts[0]
        try:
            context, end = json.JSONDecoder(object_pairs_hook=unique_fields).raw_decode(payload, start)
            props = context["appProps"]["pageProps"]
        except (ValueError, KeyError, TypeError, RecursionError):
            return False
        return (
            isinstance(props, dict) and props.get("listId") == list_id
            and type(props.get("totalItems")) is int and props["totalItems"] == 0
            and props.get("polycards") == []
            and not _PAGE_CONTEXT.search(payload, end)
        )


class ListLoadError(RuntimeError):
    """The list as a whole could not be loaded, independently of individual cards."""


class ListRequestError(ListLoadError):
    def __init__(self, status_code: int, retry_after_seconds: float | None):
        super().__init__(f"Mercado Libre list request failed (HTTP {status_code})")
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


@dataclass
class _ListSnapshot:
    path: str
    records: dict[str, DiscoveryItemCandidateRecord]
    seller_ids: set[str]
    complete: bool


def _confirms_absence(existing: DiscoveryItemCandidateRecord, snapshots: dict[str, _ListSnapshot]) -> bool:
    # Removing a configured list is not evidence that all its offers disappeared.
    return (
        _SELLER_ID.fullmatch(existing.store_sku or "") is not None
        and all(s.complete and existing.store_sku not in s.seller_ids for s in snapshots.values())
        and any(_list_path(existing.source_listing_url) == s.path
                or _request_identity(existing.source_listing_url) == _request_identity(url)
                for url, s in snapshots.items())
    )


@dataclass
class _SnapshotCache:
    urls: tuple[str, ...]
    entries: dict[str, tuple[float, _ListSnapshot]] = field(default_factory=dict)
    scanned_together: bool = False


@dataclass
class AffiliateInventory:
    records: dict[str, DiscoveryItemCandidateRecord]
    lists: dict[str, _ListSnapshot]

    def refresh(self, existing: DiscoveryItemCandidateRecord) -> DiscoveryItemCandidateRecord | None:
        """Apply only commercial fields, leaving titles, classification and matches intact."""
        card = self.records.get(existing.store_sku)
        if card is not None:
            return replace(
                existing, source_url=card.source_url, source_listing_url=card.source_listing_url,
                price=card.price, raw_price=card.raw_price, price_source=card.price_source, currency=card.currency,
                availability=card.availability, availability_source=card.availability_source,
            )
        if _confirms_absence(existing, self.lists):
            return replace(existing, availability="unavailable", availability_source=PLATFORM)
        return None


def load_inventory(
    store_url: str, store_id: int | None, *, trace_logger: TraceLogger | None = None,
    before_request: Callable[[str], None] | None = None,
    cancellation_token: CancellationToken | None = None,
) -> AffiliateInventory:
    raise_if_cancelled(cancellation_token)
    snapshots = _load_lists(list_urls(store_url), store_id, trace_logger=trace_logger,
                            before_request=before_request, cancellation_token=cancellation_token)
    records = {}
    for snapshot in snapshots.values():
        for sku, card in snapshot.records.items():
            records.setdefault(sku, card)
    return AffiliateInventory(records, snapshots)


def load_list(
    store_url: str, store_id: int | None, *, trace_logger: TraceLogger | None = None,
    before_request: Callable[[str], None] | None = None,
    cancellation_token: CancellationToken | None = None,
) -> dict[str, DiscoveryItemCandidateRecord]:
    inventory = load_inventory(store_url, store_id, trace_logger=trace_logger,
                               before_request=before_request, cancellation_token=cancellation_token)
    if not inventory.records:
        raise ListLoadError("Mercado Libre list contained no readable priced product cards")
    return inventory.records


def _load_lists(
    urls: tuple[str, ...], store_id: int | None, *, trace_logger: TraceLogger | None,
    before_request: Callable[[str], None] | None, cancellation_token: CancellationToken | None,
    cache: _SnapshotCache | None = None, ttl_seconds: float | None = None, through_sku: str | None = None,
) -> dict[str, _ListSnapshot]:
    from ludora.browser_fetch import create_discovery_browser_fetcher

    trace = trace_logger or NullTraceLogger()
    snapshots = {}
    scanned = set()
    browser = None

    def read(url: str) -> _ListSnapshot:
        nonlocal browser
        raise_if_cancelled(cancellation_token)
        if browser is None:
            browser = stack.enter_context(create_discovery_browser_fetcher(
                trace_logger=trace, cancellation_token=cancellation_token, affiliate_list_only=True,
            ))
        snapshot = _load_pages(url, store_id, browser, trace, before_request, cancellation_token,
                               list_index=urls.index(url) + 1, list_count=len(urls))
        if not snapshot.records and not snapshot.complete:
            raise ListLoadError("Mercado Libre list contained no readable priced product cards")
        if cache is not None:
            scanned.add(url)
            cache.entries[url] = monotonic(), snapshot
            cache.scanned_together = len(scanned) == len(urls)
        return snapshot

    try:
        with ExitStack() as stack:
            for url in urls:
                raise_if_cancelled(cancellation_token)
                cached = cache.entries.get(url) if cache is not None else None
                if cached and (ttl_seconds is None or monotonic() - cached[0] < ttl_seconds):
                    snapshot = cached[1]
                else:
                    snapshot = read(url)
                snapshots[url] = snapshot
                # A continuous claim can stop at its first priced match. A miss
                # must visit every list, including those without priced cards.
                if through_sku and through_sku in snapshot.records:
                    break
            # A listing might have moved into a previously cached list since
            # that list was scanned. Only infer absence from one complete scan.
            if (cache is not None and through_sku and not cache.scanned_together
                    and all(s.complete and through_sku not in s.seller_ids for s in snapshots.values())):
                for url in urls:
                    if url not in scanned:
                        snapshots[url] = read(url)
                        if through_sku in snapshots[url].records:
                            break
            return snapshots
    except OperationCancelled:
        raise
    except (ValueError, RuntimeError, OSError) as exc:
        trace.log("ml_affiliate.list.failed", store_id=store_id, fetch_method="browser",
                  error=str(exc), error_type=type(exc).__name__, status_code=getattr(exc, "status_code", None))
        if isinstance(exc, ListLoadError):
            raise
        raise ListLoadError(str(exc)) from exc


def _load_pages(
    store_url: str, store_id: int | None, browser, trace: TraceLogger,
    before_request: Callable[[str], None] | None, cancellation_token: CancellationToken | None,
    *, list_index: int, list_count: int,
) -> _ListSnapshot:
    url = store_url
    path = _list_path(url)
    visited: set[tuple[str, str, str, str]] = set()
    pages = 0
    records: dict[str, DiscoveryItemCandidateRecord] = {}
    seller_ids: set[str] = set()
    complete = True
    total = None
    while url:
        raise_if_cancelled(cancellation_token)
        requested = _request_identity(url)
        if requested in visited or pages >= 100:
            raise RuntimeError("Mercado Libre list pagination did not terminate")
        response = browser.fetch(url, before_navigation=before_request, cancellation_token=cancellation_token)
        raise_if_cancelled(cancellation_token)
        if response is None:
            failure = browser.last_failure or {}
            raise ListLoadError(f"Mercado Libre list browser failed: {failure.get('error', 'no response')}")
        if response.status_code != 200:
            raise ListRequestError(response.status_code, response.retry_after_seconds)
        path = path or _list_path(response.url)
        if not path or _list_path(response.url) != path:
            raise RuntimeError("Mercado Libre did not return the requested affiliate list")
        resolved = _request_identity(response.url)
        if resolved in visited:
            raise RuntimeError("Mercado Libre list pagination did not terminate")
        visited.update((requested, resolved))
        pages += 1
        parser = _ListParser()
        parser.feed(response.text)
        parser.close()
        page_total = _total_items(response.text)
        if pages == 1:
            total = page_total
        if page_total is None or page_total != total or parser.card_count != len(parser.cards):
            complete = False
        if not parser.cards and (total != 0 or pages != 1 or parser.next_url
                                 or not parser.confirms_empty_list(path.rsplit("/", 1)[-1])):
            complete = False
        for card in parser.cards:
            sku = _listing_id(card.href)
            if not sku:
                complete = False
                continue
            # An unpriced card proves presence but cannot supply a fresh price or availability.
            seller_ids.add(sku)
            record = card.candidate(sku, store_id, store_url)
            if record:
                records.setdefault(record.store_sku, record)
        url = urljoin(response.url, parser.next_url) if parser.next_url else ""
        if url and _list_path(url) != path:
            raise RuntimeError("Mercado Libre pagination left the requested list")
    complete = complete and total == len(seller_ids)
    trace.log("ml_affiliate.list.loaded", store_id=store_id, fetch_method="browser",
              list_index=list_index, list_count=list_count, pages=pages, products=len(records),
              expected_products=total, partial=not complete or total != len(records), complete_listing_ids=complete)
    return _ListSnapshot(path, records, seller_ids, complete)


class MissingListCard(RuntimeError):
    """An incomplete list or an unpriced card is not evidence that an item sold out."""


class AffiliateListRefresher:
    """One snapshot per store per manual job, bounded freshness for long-lived workers."""
    def __init__(self, ttl_seconds: float | None = None):
        self._ttl_seconds = ttl_seconds
        self._snapshots: dict[int | None, _SnapshotCache] = {}
        self._failures: dict[int | None, tuple[str, float, str]] = {}

    def refresh(
        self, existing: DiscoveryItemCandidateRecord, store_url: str, *,
        trace_logger: TraceLogger | None = None, before_request: Callable[[str], None] | None = None,
        cancellation_token: CancellationToken | None = None,
    ) -> DiscoveryItemCandidateRecord:
        raise_if_cancelled(cancellation_token)
        failure = self._failures.get(existing.store_id)
        if failure and failure[0] == store_url and monotonic() < failure[1]:
            raise ListLoadError(failure[2])
        try:
            urls = list_urls(store_url)
            cache = self._snapshots.get(existing.store_id)
            if cache is None or cache.urls != urls:
                cache = self._snapshots[existing.store_id] = _SnapshotCache(urls)
            snapshots = _load_lists(
                urls, existing.store_id, before_request=before_request,
                trace_logger=trace_logger, cancellation_token=cancellation_token, cache=cache,
                ttl_seconds=self._ttl_seconds, through_sku=existing.store_sku if self._ttl_seconds is not None else None,
            )
        except OperationCancelled:
            raise
        except (ValueError, RuntimeError) as exc:
            if self._ttl_seconds is None:
                # A retry of a manual job must read the entire store again.
                self._snapshots.pop(existing.store_id, None)
            cooldown = max(60.0, getattr(exc, "retry_after_seconds", None) or 0.0)
            self._failures[existing.store_id] = (store_url, monotonic() + cooldown, str(exc))
            if isinstance(exc, ListLoadError):
                raise
            raise ListLoadError(str(exc)) from exc
        self._failures.pop(existing.store_id, None)
        card = next((s.records[existing.store_sku] for s in snapshots.values()
                     if existing.store_sku in s.records), None)
        if card is None:
            if cache.scanned_together and _confirms_absence(existing, snapshots):
                return replace(existing, availability="unavailable", availability_source=PLATFORM)
            raise MissingListCard(f"No priced affiliate list card for {existing.store_sku}")
        return replace(
            existing, source_url=card.source_url, source_listing_url=card.source_listing_url,
            title=existing.title if existing.original_title == card.original_title else card.title,
            original_title=card.original_title, image_url=card.image_url or existing.image_url,
            price=card.price, raw_price=card.raw_price, price_source=PLATFORM, currency=card.currency,
            availability=card.availability, availability_source=card.availability_source,
        )
