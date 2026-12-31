"""Read La Mesa Errante's public catalog and resolve its storefront hash routes."""
from __future__ import annotations

import json
import re
import time
from collections.abc import Callable
from dataclasses import replace
from threading import Lock
from urllib.parse import quote, unquote, urlsplit

from ludora.cancellation import CancellationToken, raise_if_cancelled
from ludora.models import DiscoveryItemCandidateRecord
from ludora.sku_identity import MissingSnapshotOffer
from ludora.trace import NullTraceLogger, TraceLogger
from ludora.webfetch import fetch_json


STOREFRONT = "https://mesaerrante.com/"
STOREFRONT_HOSTS = {"mesaerrante.com", "www.mesaerrante.com"}
CATALOG_URL = "https://lamesaerrante.onrender.com/api/products"
CATALOG_TTL_SECONDS = 300
CATALOG_FAILURE_TTL_SECONDS = 30
CATALOG_SOURCE = "mesa_errante_catalog"
MAX_PRICE_CENTS = 999_999_999_999  # store_items.price is numeric(12, 2).
PLAYER_RANGE = re.compile(r"^(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?(?!\d)")
GENERIC_EDITION_TITLES = {
    "edición disponible", "edición en español", "edición en inglés", "edición estándar", "estándar", "expansión",
}


class CatalogError(RuntimeError):
    def __init__(self, message: str, *, status_code: int | None = None, retry_after_seconds: float | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


def is_store_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    return parsed.scheme in {"http", "https"} and parsed.netloc.casefold() in STOREFRONT_HOSTS


def load_catalog(
    store_id: int | None,
    *,
    trace_logger: TraceLogger | None = None,
    before_request: Callable[[str], None] | None = None,
    cancellation_token: CancellationToken | None = None,
) -> dict[str, list[DiscoveryItemCandidateRecord]]:
    trace = trace_logger or NullTraceLogger()
    raise_if_cancelled(cancellation_token)
    if before_request is not None:
        before_request(CATALOG_URL)
    raise_if_cancelled(cancellation_token)
    trace.log("mesa_errante.catalog.fetch.started", store_id=store_id, source_url=CATALOG_URL)
    fetched = fetch_json(CATALOG_URL, include_http_error_status=True)
    raise_if_cancelled(cancellation_token)
    if fetched is None:
        raise CatalogError("La Mesa Errante catalog did not return JSON")
    if fetched.error or fetched.status_code != 200:
        reason = fetched.error or f"HTTP {fetched.status_code}"
        raise CatalogError(f"La Mesa Errante catalog request failed ({reason})", status_code=fetched.status_code or None,
                           retry_after_seconds=fetched.retry_after_seconds)
    try:
        products = json.loads(fetched.text)
    except ValueError as exc:
        raise CatalogError("La Mesa Errante catalog returned invalid JSON") from exc
    if not isinstance(products, list) or not products:
        raise CatalogError("La Mesa Errante catalog did not return a nonempty product array")

    catalog: dict[str, list[DiscoveryItemCandidateRecord]] = {}
    products_by_handle: dict[str, dict] = {}
    for product in products:
        raise_if_cancelled(cancellation_token)
        if not isinstance(product, dict):
            raise CatalogError("La Mesa Errante catalog returned an invalid product")
        kind = _text(product.get("catalogKind"))
        product_type = _text(product.get("productType"))
        if product_type in {"sleeves", "other"} or (product_type != "game" and kind not in {"game", "expansion"}):
            continue
        handle = _text(product.get("handle"))
        if not handle or any(char in handle for char in "/?#") or not _text(product.get("title")):
            raise CatalogError("La Mesa Errante catalog returned a game without a valid handle or title")
        if type(product.get("active")) is not bool:
            raise CatalogError(f"La Mesa Errante product {handle!r} has no valid active flag")
        previous = products_by_handle.get(handle)
        if previous is not None:
            if previous != product:
                raise CatalogError(f"La Mesa Errante catalog returned conflicting products for {handle!r}")
            continue
        products_by_handle[handle] = product
        variants = product.get("variants")
        if not isinstance(variants, list) or not variants:
            raise CatalogError(f"La Mesa Errante product {handle!r} has no variants")

        offers: dict[str, DiscoveryItemCandidateRecord] = {}
        for variant in variants:
            if not isinstance(variant, dict):
                raise CatalogError(f"La Mesa Errante product {handle!r} has an invalid variant")
            # A seller SKU can be filled in after publication. Keep the row keyed to the variant.
            sku = _identifier(variant.get("id")) or _identifier(variant.get("sku"))
            if not sku:
                raise CatalogError(f"La Mesa Errante product {handle!r} has a variant without a SKU or ID")
            offer = _candidate(product, variant, store_id, handle, sku, kind)
            if sku in offers and offers[sku] != offer:
                raise CatalogError(f"La Mesa Errante product {handle!r} has conflicting variants for {sku!r}")
            offers[sku] = offer
        catalog[handle] = list(offers.values())

    if not catalog:
        raise CatalogError("La Mesa Errante catalog contained no readable games")
    trace.log("mesa_errante.catalog.fetch.completed", store_id=store_id, source_url=CATALOG_URL,
              products=len(products), games=len(catalog))
    return catalog


class CatalogRefresher:
    """Reuse one store's parsed feed briefly within an updater job or worker session."""

    def __init__(self, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = Lock()
        self._store_id: int | None = None
        self._expires_at = 0.0
        self._catalog: dict[str, list[DiscoveryItemCandidateRecord]] = {}
        self._failure: tuple[str, int | None, float | None] | None = None

    def refresh(
        self,
        existing: DiscoveryItemCandidateRecord,
        *,
        trace_logger: TraceLogger | None = None,
        before_request: Callable[[str], None] | None = None,
        cancellation_token: CancellationToken | None = None,
    ) -> list[DiscoveryItemCandidateRecord]:
        url = urlsplit(existing.source_url)
        prefix, _, handle = url.fragment.partition("/")
        if not is_store_url(existing.source_url) or url.path not in {"", "/"} or prefix != "producto" or not handle:
            raise MissingSnapshotOffer(f"La Mesa Errante has no product handle in {existing.source_url!r}")
        with self._lock:
            raise_if_cancelled(cancellation_token)
            if self._store_id != existing.store_id or self._clock() >= self._expires_at:
                self._catalog = {}
                self._failure = None
                self._store_id = existing.store_id
                self._expires_at = 0.0
                try:
                    self._catalog = load_catalog(existing.store_id, trace_logger=trace_logger,
                                                 before_request=before_request, cancellation_token=cancellation_token)
                except CatalogError as exc:
                    self._failure = (str(exc), exc.status_code, exc.retry_after_seconds)
                    self._expires_at = self._clock() + CATALOG_FAILURE_TTL_SECONDS
                    raise
                self._expires_at = self._clock() + CATALOG_TTL_SECONDS
            if self._failure is not None:
                message, status_code, retry_after_seconds = self._failure
                raise CatalogError(message, status_code=status_code, retry_after_seconds=retry_after_seconds)
            offers = self._catalog.get(unquote(handle))
            if not offers:
                # Absence from this unpaginated feed doesn't prove the page was removed.
                raise MissingSnapshotOffer(f"La Mesa Errante catalog did not contain product {unquote(handle)!r}")
            return [replace(offer, source_url=existing.source_url, source_url_origin=existing.source_url_origin)
                    for offer in offers]


def _candidate(
    product: dict,
    variant: dict,
    store_id: int | None,
    handle: str,
    sku: str,
    kind: str,
) -> DiscoveryItemCandidateRecord:
    title = _text(product.get("title"))
    variant_title = _text(variant.get("title"))
    variant_name = variant_title.casefold()
    if variant_name and variant_name != title.casefold() and variant_name not in GENERIC_EDITION_TITLES:
        title = f"{title} - {variant_title}"

    language_evidence = _text(variant.get("language")) or _text(product.get("language"))
    language = {"español": "es", "inglés": "en", "es": "es", "en": "en"}.get(language_evidence.casefold(), "")
    cents = variant.get("price")
    if type(cents) is not int or not 0 <= cents <= MAX_PRICE_CENTS:
        raise CatalogError(f"La Mesa Errante product {handle!r} variant {sku!r} has no valid MXN price")
    price = f"{cents // 100}.{cents % 100:02d}"
    availability = _availability(product, variant)
    if availability is None:
        raise CatalogError(f"La Mesa Errante product {handle!r} variant {sku!r} has no valid availability")
    players = PLAYER_RANGE.match(_text(product.get("players")))
    minutes = _positive_int(product.get("minutes"))
    return DiscoveryItemCandidateRecord(
        store_id=store_id,
        source_url=f"{STOREFRONT}#producto/{quote(handle, safe='')}",
        source_listing_url=CATALOG_URL,
        title=title,
        description=_text(product.get("description")),
        publisher=_text(product.get("vendor")),
        item_type={"expansion": "expansion", "game": "base_game"}.get(kind, "unknown"),
        min_players=_positive_int(int(players[1])) if players else None,
        max_players=_positive_int(int(players[2] or players[1])) if players else None,
        min_minutes=minutes,
        max_minutes=_positive_int(product.get("minutesMax")) or minutes,
        min_age=_positive_int(product.get("age")),
        language=language,
        language_source=CATALOG_SOURCE if language else "",
        language_evidence=language_evidence,
        image_url=_first_image(variant.get("images")) or _first_image(product.get("images")),
        price=price,
        raw_price=str(cents),
        price_source=CATALOG_SOURCE,
        currency="MXN",
        availability=availability,
        availability_source=CATALOG_SOURCE,
        store_active=product.get("active") is True,
        store_sku=sku,
        identity_sku=sku,
        raw_payload={"mesa_errante": {
            "product": {key: product[key] for key in (
                "id", "handle", "catalogKind", "productType", "category", "title", "description", "vendor",
                "bggId", "active", "language", "minutes", "minutesMax", "players", "age",
            ) if key in product},
            "variant": {key: variant[key] for key in (
                "id", "sku", "title", "language", "price", "available", "stock", "preorderPending",
            ) if key in variant},
        }},
    )


def _availability(product: dict, variant: dict) -> str | None:
    stock = variant.get("stock")
    valid_stock = type(stock) is int and stock >= 0
    if product.get("active") is False or variant.get("available") is False or (valid_stock and stock == 0):
        return "out_of_stock"
    if variant.get("available") is True or valid_stock:
        return "available"
    return None


def _first_image(images: object) -> str:
    if not isinstance(images, list):
        return ""
    return next((url for image in images if (url := _text(image)).startswith(("https://", "http://"))), "")


def _positive_int(value: object) -> int | None:
    return value if type(value) is int and 0 < value <= 2_147_483_647 else None


def _identifier(value: object) -> str:
    return str(value) if type(value) is int and value > 0 else _text(value)


def _text(value: object) -> str:
    return value.replace("\x00", "").strip() if isinstance(value, str) else ""
