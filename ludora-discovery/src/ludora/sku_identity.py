"""Decide URL membership from a verified complete store response."""
from __future__ import annotations

from dataclasses import dataclass, replace

from ludora.models import DiscoveryItemCandidateRecord as Item


class VariantReconciliationDeferred(RuntimeError):
    """No safe write for this URL. Retry with the next complete response."""


class MissingSnapshotOffer(RuntimeError):
    """The claimed offer was absent from a response with unverified membership."""


@dataclass
class Snapshot:
    pending: list[Item]
    refreshes: list[tuple[Item, Item]]


def _barcode(sku: str) -> str | None:
    """Only allow missing leading zeros when the longer code has a valid GTIN checksum."""
    if not sku.isascii() or not sku.isdecimal() or len(sku) not in (8, 12, 13, 14):
        return None
    if sum(int(digit) * (1 if i % 2 == 0 else 3) for i, digit in enumerate(reversed(sku))) % 10:
        return None
    return sku.lstrip("0") or None


def resolve_legacy_key(raw: str, keys: set[str]) -> str | None:
    raw = raw.strip()
    if raw in keys:
        return raw
    if raw.isascii() and raw.isdecimal():
        matches = [key for key in keys if key.isdecimal()
                   and key.lstrip("0") == raw.lstrip("0") and _barcode(max((key, raw), key=len))]
        if len(matches) == 1:
            return matches[0]
    return None


def reconcile_snapshot(variants: list[Item], rows: list[Item], *, complete_snapshot: bool = True) -> Snapshot:
    """Scope to one final URL. Only complete snapshots can change omitted offers."""
    if not variants:
        raise VariantReconciliationDeferred("Missing SKU data")
    first = variants[0]
    offers = {v.store_sku: v for v in variants}
    if len(offers) != len(variants) or any(
        (v.store_id, v.source_url, v.source_url_origin) != (first.store_id, first.source_url, first.source_url_origin)
        or not v.store_sku.strip() or v.store_sku != v.store_sku.strip()
        or v.identity_sku not in (None, v.store_sku) for v in variants
    ):
        raise VariantReconciliationDeferred("Inconsistent or duplicate SKU data")

    keys = set(offers)
    # A verified replacement at the same URL has two historical products. Keep
    # their identities separate, even when the merchant now sells just one.
    keyed = len(keys) > 1 or any(v.identity_sku for v in variants) or any(
        r.identity_sku or (r.store_active and r.store_sku.strip() and not resolve_legacy_key(r.store_sku, keys))
        for r in rows
    )
    for key, v in offers.items():
        v.identity_sku = key if keyed else None
    pending = dict(offers)
    refreshes = []
    seen = set()
    for old in rows:
        key = old.identity_sku or resolve_legacy_key(old.store_sku, keys)
        if key is None and not keyed and complete_snapshot:
            key = first.store_sku
        if not complete_snapshot and key not in offers:
            continue
        identity = (key or old.store_sku.strip() or None) if keyed else None
        pair = (old.source_url_origin, identity)
        if pair in seen:
            raise VariantReconciliationDeferred("Conflicting historical SKU rows")
        seen.add(pair)
        same_pair = old.source_url_origin == first.source_url_origin
        confirmed = (old.store_active and old.listing_status == "LISTED" and old.item_id is not None
                     and old.is_boardgame and old.is_boardgame_confirmed)
        retry = not confirmed and old.listing_status != "REJECTED" and (old.processing_error or not old.processed_at)
        if retry and key in offers and (same_pair or first.source_url_origin is None):
            # Retry an unfinished redirect using its original pair, unless another
            # completed row already represents the same SKU at this target.
            if key in pending:
                pending[key] = replace(offers[key], source_url_origin=old.source_url_origin)
            if old.identity_sku != identity:
                refreshes.append((old, replace(old, identity_sku=identity, store_sku=key)))
            continue
        if same_pair or (old.store_active and first.source_url_origin is None):
            pending.pop(key, None)
        if not old.store_active or old.listing_status == "REJECTED":
            if old.identity_sku != identity or (keyed and not identity and old.store_active):
                # Preserve manual decisions without re-entering the pipeline.
                refreshes.append((old, replace(old, identity_sku=identity, store_sku=identity or old.store_sku,
                                               store_active=old.store_active and identity is not None)))
            continue

        offer = offers.get(key)
        if offer is None:
            new = replace(old, availability="unavailable", availability_source="variant_missing",
                          identity_sku=identity, store_sku=identity or old.store_sku,
                          store_active=identity is not None)
        else:
            new = replace(old, identity_sku=identity, store_sku=offer.store_sku,
                          title=offer.title if old.original_title != offer.original_title else old.title,
                          original_title=offer.original_title, image_url=offer.image_url or old.image_url,
                          language=offer.language, language_source=offer.language_source,
                          language_evidence=offer.language_evidence, raw_payload=offer.raw_payload,
                          price=offer.price, price_source=offer.price_source, raw_price=offer.raw_price,
                          currency=offer.currency, availability=offer.availability,
                          availability_source=offer.availability_source)
        refreshes.append((old, new))
    return Snapshot(list(pending.values()), refreshes)
