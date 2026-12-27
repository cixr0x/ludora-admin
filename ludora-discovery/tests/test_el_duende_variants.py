import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.el_duende_variants import InvalidVariantData, extract_el_duende_variants
from ludora.product_detail_extraction import extract_product_detail_candidate


URL = "https://www.elduende.com.mx/product/lying-pirates-the-race-for-the-pirate-throne"
RETAIL = dict(id="144148", sku="7350148610382", editionNote=None, variantType=None,
              stock=5, inStock=True, language="es", price=dict(amount="990.00", currency="MXN"),
              image="/retail.png", isDefault=False)
BIG_BOX = dict(id="144163", sku="7350148610214", editionNote="Big Box - Kickstarter",
               stock=0, inStock=False, language="es", price=dict(amount="2180.00", currency="MXN"),
               image="/kickstarter.png", isDefault=True)


def page(*variants, slug=URL.split("/")[-1], count=None, nuxt=True, broken_ref=False):
    """Equivalent reduced Nuxt table with an unrelated product and a misleading aggregate."""
    table = []

    def encode(value):
        if isinstance(value, dict):
            value = {name: encode(field) for name, field in value.items()}
        elif isinstance(value, list):
            value = [encode(field) for field in value]
        table.append(value)
        return len(table) - 1

    encode(dict(slug="related", variants=[BIG_BOX]))
    product = table[encode(dict(slug=slug, name="Lying Pirates", variants=list(variants),
                                descriptionHtml="<p>Juego de dados</p>"))]
    if broken_ref:
        table[product["variants"]][-1] = -1
    payload = dict(name="Lying Pirates", sku=BIG_BOX["sku"], description="Desde $990 en existencia",
                   offers={"@type": "AggregateOffer", "lowPrice": 990, "highPrice": 2180 if len(variants) > 1 else 990,
                           "offerCount": count if count is not None else len(variants),
                           "availability": "https://schema.org/InStock"})
    payload["@type"] = "Product"
    html = f'<script type="application/ld+json">{json.dumps(payload)}</script>'
    if nuxt:
        html += f'<script type="application/json" id="__NUXT_DATA__">{json.dumps(table)}</script>'
    return html


def extract(html, url=URL):
    base = extract_product_detail_candidate(html, url, 24, "sitemap")
    base.item_id = 800
    base.listing_status = "LISTED"
    base.is_boardgame_confirmed = True
    return extract_el_duende_variants(html, base)


class ElDuendeVariantTests(unittest.TestCase):
    def test_isolates_editions_regardless_of_order_or_default(self):
        for items in ((BIG_BOX, RETAIL), (RETAIL, BIG_BOX)):
            rows = extract(page(*items))
            self.assertEqual({
                (r.identity_sku, r.price, r.availability, r.title, r.image_url) for r in rows
            }, {
                (BIG_BOX["sku"], "2180.00", "out_of_stock", "Lying Pirates — Big Box - Kickstarter (ES)",
                 "https://www.elduende.com.mx/kickstarter.png"),
                (RETAIL["sku"], "990.00", "available", "Lying Pirates — Retail (ES)",
                 "https://www.elduende.com.mx/retail.png"),
            })
            for row in rows:
                self.assertEqual(row.identity_sku, row.store_sku)
                self.assertEqual((row.language, row.currency), ("es", "MXN"))
                self.assertEqual(row.description, "Juego de dados")
                self.assertNotIn(next(r.store_sku for r in rows if r != row), json.dumps(row.raw_payload))
                self.assertEqual((row.item_id, row.listing_status, row.is_boardgame_confirmed), (None, "PENDING", False))

    def test_single_valid_entry_retains_opaque_sku(self):
        row, = extract(page(dict(RETAIL, sku=" 001-a.B ")))
        self.assertEqual(row.identity_sku, "001-a.B")

    def test_case_sensitive_skus_and_independent_images_pricing_and_languages(self):
        a, b = extract(page(dict(RETAIL, sku="AbC", image=None, campaignPrice=dict(amount="450", currency="MXN")),
                            dict(BIG_BOX, sku="abc", language="en")))
        self.assertEqual((a.identity_sku, a.price, a.image_url), ("AbC", "450", ""))
        self.assertEqual((b.identity_sku, b.price, b.language), ("abc", "2180.00", "en"))

    def test_range_without_variant_table_is_not_an_offer(self):
        with self.assertRaises(InvalidVariantData):
            extract(page(BIG_BOX, RETAIL, nuxt=False).replace('"offerCount": 2, ', ''))

    def test_other_stores_and_ordinary_pages_do_not_split(self):
        self.assertEqual(extract(page(RETAIL, BIG_BOX), URL.replace("www.elduende.com.mx", "example.test")), [])
        self.assertEqual(extract('<h1>Ordinary item</h1>'), [])

    def test_invalid_or_incomplete_evidence_never_yields_a_partial_list(self):
        for html in (page(RETAIL, RETAIL), page(RETAIL, dict(BIG_BOX, sku=" ")),
                     page(RETAIL, BIG_BOX, broken_ref=True), page(RETAIL, count=2),
                     page(RETAIL, BIG_BOX, nuxt=False), page(RETAIL, BIG_BOX, slug="sibling"),
                     page(RETAIL, dict(BIG_BOX, stock=None)), page(RETAIL, dict(BIG_BOX, inStock=True)),
                     page(RETAIL, dict(BIG_BOX, price={"amount": "NaN", "currency": "MXN"})),
                     page(RETAIL, dict(BIG_BOX, price={"amount": "100"}))):
            with self.subTest(html=html), self.assertRaises(InvalidVariantData):
                extract(html)


if __name__ == "__main__":
    unittest.main()
