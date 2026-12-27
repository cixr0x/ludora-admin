"""Mercado Libre México affiliate lists. Only list pages are ever requested."""
from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, replace
from html.parser import HTMLParser
from time import monotonic
from urllib.parse import parse_qs, urljoin, urlsplit

from ludora.cancellation import CancellationToken, OperationCancelled, raise_if_cancelled
from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_detail_extraction import _detect_item_language_detail
from ludora.trace import NullTraceLogger, TraceLogger
from ludora.webfetch import fetch_html

PLATFORM = "ml_affiliate"
_LIST_HOSTS = {"www.mercadolibre.com.mx", "mercadolibre.com.mx"}
_PRODUCT_HOSTS = _LIST_HOSTS | {"articulo.mercadolibre.com.mx"}
_LIST_PATH = re.compile(r"/social/[\w.-]+/lists/[\w-]+/?")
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
    parsed = urlsplit(url)
    return bool(_list_path(url) or (
        parsed.scheme == "https" and parsed.netloc.lower() == "meli.la"
        and re.fullmatch(r"/[A-Za-z0-9_-]+/?", parsed.path)
    ))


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
    return sku if re.fullmatch(r"MLM[0-9]+", sku) else ""


@dataclass
class _Card:
    href: str = ""
    title: str = ""
    image: str = ""
    whole: str = ""
    cents: str = ""
    sold_out: bool = False

    def candidate(self, store_id: int | None, store_url: str) -> DiscoveryItemCandidateRecord | None:
        sku = _listing_id(self.href)
        title = " ".join(self.title.split())
        if not sku or not title or not re.fullmatch(r"[0-9]{0,2}", self.cents):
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
            availability="out_of_stock" if self.sold_out else "unknown",
            availability_source=PLATFORM if self.sold_out else "none",
            raw_payload={"platform": PLATFORM, "listing_id": sku},
        )


class _ListParser(HTMLParser):
    """Read rendered anchors rather than metadata URL templates with tracking placeholders."""
    def __init__(self):
        super().__init__()
        self.cards: list[_Card] = []
        self.next_url = ""
        self._card: _Card | None = None
        self._stack: list[tuple[str, str]] = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = (attrs.get("class") or "").split()
        if tag in {"a", "link"} and ("next" in (attrs.get("rel") or "").split()
                                      or "andes-pagination__link--next" in classes):
            self.next_url = attrs.get("href") or ""
        if "poly-card" in classes:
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
        if self._card is None or not self._stack:
            return
        field = self._stack[-1][1]
        if field == "title":
            self._card.title += data
        elif field == "whole":
            self._card.whole = data.strip()
        elif field == "cents":
            self._card.cents = data.strip()
        elif data.strip().casefold() in {"agotado", "sin stock", "publicación pausada"}:
            self._card.sold_out = True

    def handle_endtag(self, tag):
        if not self._stack or self._stack[-1][0] != tag:
            return
        self._stack.pop()
        if not self._stack and self._card is not None:
            self.cards.append(self._card)
            self._card = None


class ListLoadError(RuntimeError):
    """The list as a whole could not be loaded, independently of individual cards."""


class ListRequestError(ListLoadError):
    def __init__(self, status_code: int, retry_after_seconds: float | None):
        super().__init__(f"Mercado Libre list request failed (HTTP {status_code})")
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


def load_list(
    store_url: str, store_id: int | None, *, trace_logger: TraceLogger | None = None,
    before_request: Callable[[str], None] | None = None,
    cancellation_token: CancellationToken | None = None,
) -> dict[str, DiscoveryItemCandidateRecord]:
    trace = trace_logger or NullTraceLogger()
    if not _is_list_url(store_url):
        raise ValueError("ml_affiliate requires a Mercado Libre México list URL or meli.la share link")
    url = store_url
    path = _list_path(url)
    visited: set[str] = set()
    records: dict[str, DiscoveryItemCandidateRecord] = {}
    total = None
    while url:
        raise_if_cancelled(cancellation_token)
        if url in visited or len(visited) >= 100:
            raise RuntimeError("Mercado Libre list pagination did not terminate")
        visited.add(url)
        if before_request:
            before_request(url)
        response = fetch_html(url, include_http_error_status=True, allow_redirect=_is_list_url)
        raise_if_cancelled(cancellation_token)
        if not response or response.status_code != 200:
            raise ListRequestError(response.status_code if response else 0, response.retry_after_seconds if response else None)
        path = path or _list_path(response.url)
        if not path or _list_path(response.url) != path:
            raise RuntimeError("Mercado Libre did not return the requested affiliate list")
        parser = _ListParser()
        parser.feed(response.text)
        parser.close()
        if total is None:
            match = re.search(r'"totalItems"\s*:\s*(\d+)', response.text)
            total = int(match[1]) if match else None
        for card in parser.cards:
            record = card.candidate(store_id, store_url)
            if record:
                records.setdefault(record.store_sku, record)
        url = urljoin(response.url, parser.next_url) if parser.next_url else ""
        if url and _list_path(url) != path:
            raise RuntimeError("Mercado Libre pagination left the requested list")
    if not records:
        raise RuntimeError("Mercado Libre list contained no readable priced product cards")
    trace.log("ml_affiliate.list.loaded", store_id=store_id, pages=len(visited), products=len(records),
              expected_products=total, partial=total is not None and total > len(records))
    return records


class MissingListCard(RuntimeError):
    """An incomplete list or an unpriced card is not evidence that an item sold out."""


class AffiliateListRefresher:
    """One snapshot per store per manual job, bounded freshness for long-lived workers."""
    def __init__(self, ttl_seconds: float | None = None):
        self._ttl_seconds = ttl_seconds
        self._snapshots: dict[int | None, tuple[str, float, dict[str, DiscoveryItemCandidateRecord]]] = {}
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
        snapshot = self._snapshots.get(existing.store_id)
        if (snapshot is None or snapshot[0] != store_url
                or (self._ttl_seconds is not None and monotonic() - snapshot[1] >= self._ttl_seconds)):
            try:
                cards = load_list(store_url, existing.store_id, before_request=before_request,
                                  trace_logger=trace_logger, cancellation_token=cancellation_token)
            except OperationCancelled:
                raise
            except (ValueError, RuntimeError) as exc:
                cooldown = max(60.0, getattr(exc, "retry_after_seconds", None) or 0.0)
                self._failures[existing.store_id] = (store_url, monotonic() + cooldown, str(exc))
                if isinstance(exc, ListLoadError):
                    raise
                raise ListLoadError(str(exc)) from exc
            self._failures.pop(existing.store_id, None)
            snapshot = (store_url, monotonic(), cards)
            self._snapshots[existing.store_id] = snapshot
        card = snapshot[2].get(existing.store_sku)
        if card is None:
            raise MissingListCard(f"No priced affiliate list card for {existing.store_sku}")
        update_stock = card.availability != "unknown" or existing.availability_source == PLATFORM
        return replace(
            existing, source_url=card.source_url, source_listing_url=store_url,
            title=existing.title if existing.original_title == card.original_title else card.title,
            original_title=card.original_title, image_url=card.image_url or existing.image_url,
            price=card.price, raw_price=card.raw_price, price_source=PLATFORM, currency=card.currency,
            availability=card.availability if update_stock else existing.availability,
            availability_source=card.availability_source if update_stock else existing.availability_source,
        )
