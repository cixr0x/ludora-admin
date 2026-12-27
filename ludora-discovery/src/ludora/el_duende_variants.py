"""Decode only the El Duende product requested, excluding related products and page-wide offers."""
from __future__ import annotations

import json
import re
from collections import Counter
from decimal import Decimal
from html import unescape
from urllib.parse import unquote, urljoin, urlparse

from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_detail_extraction import ProductDetailParser, _extract_json_ld_product


class InvalidVariantData(ValueError):
    """The response is not complete enough to determine which offers exist."""


def is_el_duende_url(url: str) -> bool:
    try:
        return urlparse(url).hostname in {"www.elduende.com.mx", "elduende.com.mx"}
    except ValueError:
        return False


_NUXT = re.compile(r"""<script\b[^>]*\bid\s*=\s*['"]__NUXT_DATA__['"][^>]*>(.*?)</script\s*>""", re.I | re.S)


def extract_el_duende_variants(
    html: str, base: DiscoveryItemCandidateRecord,
) -> list[DiscoveryItemCandidateRecord]:
    """Return verified SKU candidates, even if only one remains on a formerly shared URL."""
    if not is_el_duende_url(base.source_url):
        return []
    product = base.raw_payload.get("json_ld")
    if not product and "application/ld+json" in html:
        parser = ProductDetailParser(base.source_url)
        parser.feed(html)
        product = _extract_json_ld_product(parser.json_ld_scripts, product_url=base.source_url)
    offers = product.get("offers") if isinstance(product, dict) else None
    count = offers.get("offerCount") if isinstance(offers, dict) else None
    if isinstance(offers, list):
        count = len(offers)
    if count is not None and not re.fullmatch(r"\d{1,6}", str(count)):
        raise InvalidVariantData("Invalid advertised offer count")
    advertised = int(count) if count is not None else None
    price_range = isinstance(offers, dict) and offers.get("lowPrice") is not None and (
        offers.get("highPrice") is not None and offers["highPrice"] != offers["lowPrice"])
    expects_multiple = (advertised or 0) > 1 or price_range
    script = _NUXT.search(html)
    if script is None:
        if expects_multiple or "__NUXT_DATA__" in html:
            raise InvalidVariantData("Missing El Duende variants")
        return []
    try:
        table = json.loads(script[1])
    except (ValueError, RecursionError) as exc:
        raise InvalidVariantData("Malformed El Duende product data") from exc
    if not isinstance(table, list):
        raise InvalidVariantData("Missing Nuxt reference table")

    # Nuxt encodes objects as indices in a flat table. In particular, negative
    # sentinel values must never dereference the last product in the table.
    def resolve(ref: object) -> object:
        if type(ref) is not int or not 0 <= ref < len(table):
            raise InvalidVariantData("Unresolved Nuxt reference")
        return table[ref]

    def field(obj: dict, key: str) -> object:
        return resolve(obj[key]) if key in obj else None

    slug = unquote(urlparse(base.source_url).path.rstrip("/").rsplit("/", 1)[-1])
    products = [entry for entry in table if isinstance(entry, dict) and "variants" in entry]
    if not products and not expects_multiple:
        return []
    matches = [entry for entry in products if field(entry, "slug") == slug]
    if len(matches) != 1:
        raise InvalidVariantData("Expected exactly one product matching the fetched slug")
    current = matches[0]
    refs = field(current, "variants")
    if (not isinstance(refs, list) or not refs or (advertised is not None and advertised != len(refs))
            or (expects_multiple and len(refs) < 2)):
        raise InvalidVariantData("Incomplete El Duende variant list")
    name = _text(field(current, "name")) or base.title
    if not name:
        raise InvalidVariantData("Missing product name")
    # The JSON-LD summary often includes the cheapest price and page-wide stock.
    # Prefer the shared product description without that commercial summary.
    description = _text(field(current, "descriptionHtml"))
    description = " ".join(unescape(re.sub(r"<[^>]+>", " ", description)).split()) or base.description

    records = []
    seen: set[str] = set()
    for ref in refs:
        entry = resolve(ref)
        if not isinstance(entry, dict):
            raise InvalidVariantData("Missing variant record")
        sku = _text(field(entry, "sku"))
        if not sku and len(refs) == 1:
            return []  # Ordinary URL without SKU evidence. Keyed callers require a verified list.
        if not sku or sku in seen:
            raise InvalidVariantData("Missing or duplicate variant SKU")
        seen.add(sku)
        stock = field(entry, "stock")
        in_stock = field(entry, "inStock")
        if type(stock) is not int or stock < 0 or (in_stock is not None and in_stock is not (stock > 0)):
            raise InvalidVariantData(f"Missing or inconsistent stock for {sku}")
        price = field(entry, "campaignPrice")
        if price is None:
            price = field(entry, "price")
        if not isinstance(price, dict):
            raise InvalidVariantData(f"Missing price for {sku}")
        amount = str(field(price, "amount")).strip()
        currency = _text(field(price, "currency")).upper()
        if not re.fullmatch(r"[A-Z]{3}", currency) or not re.fullmatch(r"\d{1,10}(?:\.\d{1,2})?", amount) or Decimal(amount) <= 0:
            raise InvalidVariantData(f"Invalid price for {sku}")

        language = _text(field(entry, "language")).lower()
        edition = _text(field(entry, "editionNote")) or _text(field(entry, "variantType"))
        options = [_text(field(entry, key)) for key in ("size", "color")]
        label = " ".join(filter(None, [edition, *options])) or "Retail"
        title = f"{name} — {label}" + (f" ({language.upper()})" if language else "")
        image = _text(field(entry, "image"))
        evidence = {key: field(entry, key) for key in (
            "id", "sku", "editionNote", "variantType", "nameSuffix", "brandName", "size", "color",
            "language", "stock", "inStock", "image", "isDefault",
        )}
        evidence["price"] = {"amount": amount, "currency": currency}
        # Whitelist descriptive fields. Never clone catalog/review state, default
        # offer metadata, or page text containing prices or other editions.
        records.append(DiscoveryItemCandidateRecord(
            store_id=base.store_id, source_url=base.source_url, source_listing_url=base.source_listing_url,
            source_url_origin=base.source_url_origin, title=title, item_type=base.item_type,
            description=description, publisher=_text(evidence["brandName"]) or base.publisher,
            min_players=base.min_players, max_players=base.max_players, min_minutes=base.min_minutes,
            max_minutes=base.max_minutes, min_age=base.min_age,
            language=language, language_evidence=language, language_source="el_duende_variant" if language else "",
            image_url=urljoin(base.source_url, image) if image else "",
            raw_price=amount, price=amount, currency=currency, price_source="el_duende_variant",
            availability="available" if stock else "out_of_stock", availability_source="el_duende_variant",
            store_sku=sku, identity_sku=sku, raw_payload={"el_duende_variant": evidence},
        ))
    titles = Counter(row.title for row in records)
    for row in records:
        if titles[row.title] > 1:
            row.title = row.original_title = f"{row.title} [{row.store_sku}]"
    return records


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""
