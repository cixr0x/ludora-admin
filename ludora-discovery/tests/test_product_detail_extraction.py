import sys
import unittest
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.product_detail_extraction import (
    _extract_min_age,
    _extract_minutes,
    extract_product_detail_candidate,
)


class ProductDetailExtractionTests(unittest.TestCase):
    def test_godaddy_product_availability_uses_storefront_stock_controls(self):
        url = "https://avalonstore.com.mx/tienda/ols/products/flip-7-liquid-death"
        cases = (
            (
                '<p role="alertdialog" data-aid="LOW_INVENTORY_ALERT_RENDERED">Almost Gone!</p>'
                '<button data-aid="ADD_TO_CART" state="default">Add to Cart</button>',
                "available",
                "godaddy_product_stock",
            ),
            ('<button data-aid="ADD_TO_CART" state="default">Add to Cart</button>', "available", "godaddy_product_stock"),
            ('<p role="alertdialog" data-aid="LOW_INVENTORY_ALERT_RENDERED">Almost Gone!</p>', "available", "godaddy_product_stock"),
            (
                '<p role="alertdialog" data-aid="OUT_OF_STOCK">Out of Stock</p>'
                '<button disabled="" data-aid="ADD_TO_CART" state="disabled">Add to Cart</button>',
                "out_of_stock",
                "godaddy_product_stock",
            ),
            (
                '<p role="alertdialog" data-aid="OUT_OF_STOCK">Agotado</p>'
                '<button data-aid="ADD_TO_CART">Add to Cart</button>',
                "out_of_stock",
                "godaddy_product_stock",
            ),
            ('<button disabled data-aid="ADD_TO_CART">Add to Cart</button>', "unknown", "none"),
            ('<button aria-disabled="true" data-aid="ADD_TO_CART">Add to Cart</button>', "unknown", "none"),
            ('<button state="disabled" data-aid="ADD_TO_CART">Add to Cart</button>', "unknown", "none"),
            ('<button hidden data-aid="ADD_TO_CART">Add to Cart</button>', "unknown", "none"),
            (
                '<button data-aid="ADD_TO_CART">Add to Cart</button>'
                '<a href="/ols/products/related"><p data-aid="OUT_OF_STOCK">Out of Stock</p></a>',
                "available",
                "godaddy_product_stock",
            ),
            (
                '<a href="/ols/products/related"><p data-aid="LOW_INVENTORY_ALERT_RENDERED">Almost Gone!</p></a>',
                "unknown",
                "none",
            ),
            ('<p>Otros productos disponibles para comprar</p>', "unknown", "none"),
            ('<p>Almost Gone!</p><p>Add to Cart</p>', "unknown", "none"),
        )
        for controls, expected, source in cases:
            with self.subTest(controls=controls):
                record = extract_product_detail_candidate(
                    f'<h1>Flip 7 Liquid Death</h1><p>$189.00 MXN</p>{controls}', url, 5, url,
                )
                self.assertIsNotNone(record)
                self.assertEqual(record.price, "189.00")
                self.assertEqual(record.availability, expected)
                self.assertEqual(record.availability_source, source)

    def test_godaddy_controls_do_not_override_availability_on_other_platforms(self):
        url = "https://example.mx/products/flip-7"
        record = extract_product_detail_candidate(
            '<h1>Flip 7</h1><button data-aid="ADD_TO_CART">Add to Cart</button>', url, 5, url,
        )
        self.assertIsNotNone(record)
        self.assertEqual(record.availability, "unknown")
        self.assertEqual(record.availability_source, "none")

    def test_godaddy_availability_preserves_structured_offer_when_controls_are_missing(self):
        url = "https://example.mx/ols/products/flip-7"
        html = '''<script type="application/ld+json">
        {"@type":"Product","name":"Flip 7","offers":{"availability":"https://schema.org/InStock"}}
        </script>'''
        record = extract_product_detail_candidate(html, url, 5, url)
        self.assertIsNotNone(record)
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.availability_source, "json_ld_offer")

    def test_ignores_sku_before_mini_when_extracting_duration(self):
        html = """
        <html lang="es">
          <head><title>Mini Rogue en Español</title></head>
          <body>
            <h1>Mini Rogue en Español</h1>
            <p>SKU: 8425402449172 Mini Rogue</p>
            <p>Tiempo de juego: 30 minutos aprox.</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://infiniteskill.com.mx/products/mini-rogue-en-espanol",
            1,
            "https://infiniteskill.com.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.min_minutes, 30)
        self.assertEqual(record.max_minutes, 30)

    def test_extracts_only_complete_supported_duration_units_with_plausible_values(self):
        cases = (
            ("1 min", (1, 1)),
            ("30 minute", (30, 30)),
            ("30 minutes", (30, 30)),
            ("30 minuto", (30, 30)),
            ("1440 minutos", (1440, 1440)),
            ("30-45 minutes", (30, 45)),
            ("10-20 Mini Rogue", (None, None)),
            ("0 min", (None, None)),
            ("1441 min", (None, None)),
        )

        for text, expected_minutes in cases:
            with self.subTest(text=text):
                self.assertEqual(_extract_minutes(text), expected_minutes)

    def test_extracts_only_plausible_structured_duration_values(self):
        cases = (
            (
                {
                    "Tiempo min partida (min)": "1",
                    "Tiempo max partida (min)": "1440",
                },
                (1, 1440),
            ),
            (
                {
                    "Tiempo min partida (min)": "0",
                    "Tiempo max partida (min)": "1441",
                },
                (None, None),
            ),
        )

        for product_details, expected_minutes in cases:
            with self.subTest(product_details=product_details):
                self.assertEqual(_extract_minutes("", product_details), expected_minutes)

    def test_extracts_only_strict_plausible_min_age_formats(self):
        cases = {
            "Edad: 10+": 10,
            "Edad mínima recomendada: 14+": 14,
            "A partir de 8 años": 8,
            "De 10 a 14 años": 10,
            "10+ anos": 10,
            "Contáctanos 525561649658": None,
            "Edad: 525561649658": None,
            "Edad: 0+": None,
            "Edad: 100+": None,
            "Edad: 1944": None,
        }

        for text, expected_age in cases.items():
            with self.subTest(text=text):
                self.assertEqual(_extract_min_age(text), expected_age)

    def test_rejects_implausible_structured_min_age(self):
        html = """
        <html lang="es">
          <head><title>Al Chile: Expansión Roja</title></head>
          <body>
            <h1>Al Chile: Expansión Roja</h1>
            <p class="product__text inline-richtext caption-with-letter-spacing">
              Edad mínima: <strong>525561649658</strong>
            </p>
            <footer>Contacto Contáctanos 525561649658</footer>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://www.cabalagames.com/productos/al-chile-expansion-roja/",
            13,
            "https://www.cabalagames.com/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertIsNone(record.min_age)

    def test_extracts_json_ld_product_offer(self):
        html = """
        <html>
          <head>
            <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Product",
              "name": "Catan",
              "description": "Trade, build, settle.",
              "brand": {"name": "Devir"},
              "sku": "CATAN-ES",
              "image": ["https://example.mx/catan.jpg"],
              "offers": {
                "@type": "Offer",
                "price": "899.00",
                "priceCurrency": "MXN",
                "availability": "https://schema.org/InStock"
              }
            }
            </script>
          </head>
          <body>
            <p>De 3 a 4 jugadores. 60-90 min. Edad 10+</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://example.mx/products/catan",
            12,
            "https://example.mx/collections/juegos",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.store_id, 12)
        self.assertEqual(record.source_url, "https://example.mx/products/catan")
        self.assertEqual(record.source_listing_url, "https://example.mx/collections/juegos")
        self.assertEqual(record.title, "Catan")
        self.assertEqual(record.publisher, "Devir")
        self.assertEqual(record.description, "Trade, build, settle.")
        self.assertEqual(record.image_url, "https://example.mx/catan.jpg")
        self.assertEqual(record.raw_price, "899.00")
        self.assertEqual(record.price, "899.00")
        self.assertEqual(record.price_source, "json_ld_offer")
        self.assertEqual(record.currency, "MXN")
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.availability_source, "json_ld_offer")
        self.assertEqual(record.store_sku, "CATAN-ES")
        self.assertEqual(record.min_players, 3)
        self.assertEqual(record.max_players, 4)
        self.assertEqual(record.min_minutes, 60)
        self.assertEqual(record.max_minutes, 90)
        self.assertEqual(record.min_age, 10)
        self.assertEqual(record.raw_payload["json_ld"]["name"], "Catan")

    def test_prefers_json_ld_image_object_content_url_over_blurred_dom_image(self):
        html = """
        <html>
          <head>
            <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Product",
              "name": "Catan",
              "image": [{
                "@type": "ImageObject",
                "contentUrl": "https://static.wixstatic.com/media/catan.jpg/v1/fill/w_500,h_500,al_c,q_90/catan.jpg",
                "thumbnail": {
                  "@type": "ImageObject",
                  "contentUrl": "https://static.wixstatic.com/media/catan.jpg/v1/fill/w_50,h_50,al_c,q_80/catan.jpg"
                }
              }]
            }
            </script>
          </head>
          <body>
            <h1>Catan</h1>
            <img
              itemprop="image"
              alt="Catan"
              src="https://static.wixstatic.com/media/catan.jpg/v1/fill/w_50,h_50,al_c,q_5,blur_2/catan.jpg"
            >
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://geekystuff.mx/product-page/catan",
            17,
            "https://geekystuff.mx/shop",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(
            record.image_url,
            "https://static.wixstatic.com/media/catan.jpg/v1/fill/w_500,h_500,al_c,q_90/catan.jpg",
        )

    def test_extracts_html_meta_fallback_fields(self):
        html = """
        <html lang="es-MX">
          <head>
            <meta property="og:title" content="Dixit">
            <meta property="og:description" content="Juego de imaginacion.">
            <meta property="og:image" content="/images/dixit.jpg">
          </head>
          <body>
            <h1>Dixit</h1>
            <p>Editorial: Libellud</p>
            <p>Jugadores: 3-6</p>
            <p>Duracion: 30 min</p>
            <p>Edad: 8+</p>
            <p>Precio $650 MXN</p>
            <p>Disponible</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://example.mx/products/dixit",
            12,
            "https://example.mx/",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.title, "Dixit")
        self.assertEqual(record.publisher, "Libellud")
        self.assertEqual(record.description, "Juego de imaginacion.")
        self.assertEqual(record.image_url, "https://example.mx/images/dixit.jpg")
        self.assertEqual(record.language, "")
        self.assertEqual(record.min_players, 3)
        self.assertEqual(record.max_players, 6)
        self.assertEqual(record.min_minutes, 30)
        self.assertEqual(record.max_minutes, 30)
        self.assertEqual(record.min_age, 8)
        self.assertEqual(record.price, "650.00")
        self.assertEqual(record.price_source, "generic_text")
        self.assertEqual(record.currency, "MXN")
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.availability_source, "generic_text")

    def test_prefers_rendered_product_body_when_page_meta_is_stale(self):
        html = """
        <html lang="es-MX">
          <head>
            <title>7-Die Set Opaque Light Blue/white Chessex 25416</title>
            <meta property="og:title" content="7-Die Set Opaque Light Blue/white Chessex 25416">
            <meta property="og:description" content="Los dados opacos Chessex han sido el estandar durante decadas.">
            <meta property="og:image" content="/images/blue-dice.jpg">
          </head>
          <body>
            <h1>Catan</h1>
            <img alt="Catan" src="/images/catan.jpg">
            <p>$850.00 MXN</p>
            <p>Almost Gone!</p>
            <p>Quantity</p>
            <p>Add to Cart</p>
            <p>Idioma: Espa\u00f1ol</p>
            <p>Jugadores: 3-4</p>
            <p>Duraci\u00f3n: 75 minutos</p>
            <p>Edad: 10+</p>
            <p>Editorial: Devir / Kosmos</p>
            <p>Sois los primeros colonos en llegar a la isla de Cat\u00e1n.</p>
            <p>Pero enseguida el espacio en la isla empieza a escasear.</p>
            <p>Copyright \u00a9 2020 AVALON - Todos los derechos reservados.</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://avalonstore.com.mx/tienda/ols/products/catan",
            5,
            "https://avalonstore.com.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.title, "Catan")
        self.assertIn("primeros colonos", record.description)
        self.assertNotIn("dados opacos", record.description)
        self.assertEqual(record.image_url, "https://avalonstore.com.mx/images/catan.jpg")

    def test_prefers_woocommerce_product_price_over_mini_cart_total(self):
        html = """
        <html lang="es-MX">
          <head>
            <title>Exploding Kittens - Juegos de Mesa | Caravana Gamelab</title>
          </head>
          <body>
            <div class="elementor-menu-cart__toggle">
              <span class="woocommerce-Price-amount amount">
                <bdi><span class="woocommerce-Price-currencySymbol">$</span>0.00</bdi>
              </span>
            </div>
            <div class="elementor-widget elementor-widget-heading">
              <h2>Exploding Kittens</h2>
            </div>
            <div class="elementor-widget elementor-widget-woocommerce-product-price">
              <p class="price">
                <span class="woocommerce-Price-amount amount">
                  <bdi><span class="woocommerce-Price-currencySymbol">$</span>470.00</bdi>
                </span>
                <small class="woocommerce-price-suffix">IVA</small>
              </p>
            </div>
            <div class="elementor-widget elementor-widget-woocommerce-product-add-to-cart">
              <p class="stock in-stock">Solo quedan 1 disponibles</p>
              <button type="submit" class="single_add_to_cart_button button alt">Anadir al carrito</button>
            </div>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://caravanagameshop.com/producto/exploding-kittens/",
            4,
            "https://caravanagameshop.com/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.raw_price, "$470.00")
        self.assertEqual(record.price, "470.00")
        self.assertEqual(record.price_source, "woocommerce_product_price")
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.availability_source, "woocommerce_stock")

    def test_extracts_woocommerce_product_gallery_image(self):
        html = """
        <html lang="es-MX">
          <head>
            <title>Kitchen Rush - Tienda y Restaurante con Juegos de Mesa | Caravana Game Shop</title>
          </head>
          <body>
            <h1>Kitchen Rush</h1>
            <div class="woocommerce-product-gallery woocommerce-product-gallery--with-images images">
              <div class="woocommerce-product-gallery__wrapper">
                <div class="woocommerce-product-gallery__image">
                  <a href="https://caravanagameshop.com/wp-content/uploads/2024/05/kitchen_rush_1.png">
                    <img
                      width="600"
                      height="600"
                      src="https://caravanagameshop.com/wp-content/uploads/2024/05/kitchen_rush_1-600x600.png"
                      class="wp-post-image"
                      data-src="https://caravanagameshop.com/wp-content/uploads/2024/05/kitchen_rush_1-600x600.png"
                      data-large_image="https://caravanagameshop.com/wp-content/uploads/2024/05/kitchen_rush_1.png"
                    />
                  </a>
                </div>
              </div>
            </div>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://caravanagameshop.com/producto/kitchen-rush/",
            4,
            "https://caravanagameshop.com/product-sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(
            record.image_url,
            "https://caravanagameshop.com/wp-content/uploads/2024/05/kitchen_rush_1.png",
        )

    def test_devir_mx_uses_the_main_cover_and_ignores_related_thumbnails(self):
        origin = "https://devir.mx/wp-content/uploads/catan.jpg"
        full_cover = "https://i0.wp.com/devir.mx/wp-content/uploads/catan.jpg?fit=1200%2C1200&amp;ssl=1"
        preview = "/wp-content/uploads/catan-preview.jpg"
        for main_image, expected_image in (
            (f'<img class="woocommerce-main-image img-responsive" src="{preview}" href="{full_cover}">', origin),
            (f'<img class="woocommerce-main-image img-responsive" src="{preview}">', f"https://devir.mx{preview}"),
            ("", ""),
        ):
            with self.subTest(main_image=main_image):
                html = f"""
                  <h1>Catan El Juego</h1>
                  <div class="product-images images">
                    <div class="product-image-slider owl-carousel">
                      {main_image}
                      <img class="img-responsive" src="/uploads/components.jpg">
                    </div>
                  </div>
                  <section class="related products">
                    <img class="wp-post-image" src="/uploads/catan-expansion.jpg" alt="Catan El Juego">
                  </section>
                """
                record = extract_product_detail_candidate(
                    html,
                    "https://devir.mx/producto/catan-el-juego/",
                    111,
                    "https://devir.mx/sitemap.xml",
                )

                self.assertIsNotNone(record)
                assert record is not None
                self.assertEqual(record.image_url, expected_image)

    def test_prefers_visible_product_heading_over_suffixed_meta_title(self):
        html = """
        <html lang="es-MX">
          <head>
            <title>Smash Burguer - Tienda y Restaurante con Juegos de Mesa | Caravana Game Shop</title>
            <meta property="og:title" content="Smash Burguer - Tienda y Restaurante con Juegos de Mesa | Caravana Game Shop">
          </head>
          <body>
            <div class="elementor-widget elementor-widget-heading">
              <h2>Smash Burguer</h2>
            </div>
            <div class="elementor-widget elementor-widget-woocommerce-product-price">
              <p class="price">
                <span class="woocommerce-Price-amount amount">
                  <bdi><span class="woocommerce-Price-currencySymbol">$</span>390.00</bdi>
                </span>
              </p>
            </div>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://caravanagameshop.com/producto/smash-burguer/",
            4,
            "https://caravanagameshop.com/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.title, "Smash Burguer")

    def test_detects_english_edition_from_product_title(self):
        html = """
        <html lang="es-MX">
          <head>
            <meta property="og:title" content="Wingspan (Ingles)">
          </head>
          <body>
            <h1>Wingspan (Ingles)</h1>
            <p>Jugadores: 1-5</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://example.mx/products/wingspan-ingles",
            12,
            "https://example.mx/",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.language, "en")

    def test_detects_language_from_product_highlights_before_related_products(self):
        html = """
        <html lang="es-MX">
          <head>
            <title>Kitchen Rush - Tienda y Restaurante con Juegos de Mesa | Caravana Game Shop</title>
          </head>
          <body>
            <h1>Kitchen Rush</h1>
            <p>Highlights: 8+ 2-4 jugadores 20-60 min Inglés</p>
            <section>
              <h2>Productos Relacionados</h2>
              <a>Dixit Español</a>
            </section>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://caravanagameshop.com/producto/kitchen-rush/",
            4,
            "https://caravanagameshop.com/product-sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.language, "en")
        self.assertEqual(record.language_source, "product_highlights")
        self.assertEqual(record.language_evidence, "Highlights: 8+ 2-4 jugadores 20-60 min Inglés")

    def test_detects_spanish_edition_from_product_title(self):
        html = """
        <html lang="en">
          <head>
            <meta property="og:title" content="Catan Espanol">
          </head>
          <body>
            <h1>Catan Espanol</h1>
            <p>Players: 3-4</p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://example.mx/products/catan-espanol",
            12,
            "https://example.mx/",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.language, "es")

    def test_captures_product_json_ld_after_ignored_noscript_void_tags(self):
        html = """
        <html lang="es">
          <head>
            <title>Mago: El Despertar (2\u00aa Edici\u00f3n) - 2 Tomatoes Games Mexico</title>
            <meta property="og:description" content="Descripcion corta de fallback.">
          </head>
          <body>
            <noscript>
              <form>
                <input name="country_code">
                <input name="language_code">
                <svg><path></svg>
              </form>
            </noscript>
            <script type="application/ld+json">
            {
              "@context": "http://schema.org/",
              "@type": "Product",
              "name": "Mago: El Despertar (2\u00aa Edici\u00f3n)",
              "description": "Eras como ellos, pero ahora eres un Despertado. Este libro contiene: La guia completa para interpretar a un mago.",
              "brand": {"name": "The Hills Press"},
              "sku": "THPMED001",
              "offers": {"price": "1876.00", "priceCurrency": "MXN"}
            }
            </script>
            <h1>Mago: El Despertar (2\u00aa Edici\u00f3n)</h1>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://2tomatoesgames.mx/products/mago-el-despertar-2%C2%AA-edicion",
            8,
            "https://2tomatoesgames.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertIn("Este libro contiene", record.description)
        self.assertEqual(record.publisher, "The Hills Press")
        self.assertEqual(record.store_sku, "THPMED001")
        self.assertEqual(record.raw_payload["json_ld"]["name"], "Mago: El Despertar (2\u00aa Edici\u00f3n)")

    def test_repairs_unquoted_leading_zero_gtin_before_reading_shopify_availability(self):
        html = """
        <html lang="es">
          <head>
            <title>Sobre Plano - 2 Tomatoes Games Mexico</title>
            <script type="application/ld+json">
            {
              "@context": "http://schema.org/",
              "@type": "Product",
              "name": "Sobre Plano",
              "offers": [{
                "@type": "Offer",
                "gtin13": 0730170686659,
                "availability": "http://schema.org/InStock",
                "price": 655.0,
                "priceCurrency": "MXN"
              }]
            }
            </script>
          </head>
          <body>
            <h1>Sobre Plano</h1>
            <span class="badge price__badge-sold-out">Agotado</span>
            <button type="submit" name="add">Agregar al carrito</button>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://2tomatoesgames.mx/products/sobre-plano",
            6,
            "https://2tomatoesgames.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.raw_price, "655.0")
        self.assertEqual(record.price, "655.0")
        self.assertEqual(record.price_source, "json_ld_offer")
        self.assertEqual(record.availability, "available")
        self.assertEqual(record.availability_source, "json_ld_offer")
        self.assertEqual(record.raw_payload["json_ld"]["offers"][0]["gtin13"], "0730170686659")

    def test_extracts_shopify_product_detail_labels_to_raw_payload(self):
        html = """
        <html lang="es">
          <head><title>Mago: El Despertar</title></head>
          <body>
            <h1>Mago: El Despertar</h1>
            <p class="product__text inline-richtext"><strong>DETALLES DEL PRODUCTO</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Ref:<strong>233559000002983197</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Tipo de Producto: <strong>Libro</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Idiomas:<strong>Espa\u00f1ol</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">\u00bfQu\u00e9 buscas?: <strong>Rol</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Tem\u00e1tica: <strong>Sobrenatural, Fantas\u00eda y Aventuras</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Editorial : <strong>The Hills Press</strong></p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://2tomatoesgames.mx/products/mago-el-despertar",
            8,
            "https://2tomatoesgames.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(
            record.raw_payload["product_details"],
            {
                "Ref": "233559000002983197",
                "Tipo de Producto": "Libro",
                "Idiomas": "Espa\u00f1ol",
                "\u00bfQu\u00e9 buscas?": "Rol",
                "Tem\u00e1tica": "Sobrenatural, Fantas\u00eda y Aventuras",
                "Editorial": "The Hills Press",
            },
        )

    def test_extracts_separate_shopify_min_max_player_and_time_labels(self):
        html = """
        <html lang="es">
          <head><title>Mago: El Despertar</title></head>
          <body>
            <h1>Mago: El Despertar</h1>
            <p class="product__text inline-richtext caption-with-letter-spacing">N\u00ba max jugadores: <strong>5</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">N\u00ba min jugadores: <strong>2</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Tiempo max partida (min): <strong>120</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Tiempo min partida (min): <strong>60</strong></p>
            <p class="product__text inline-richtext caption-with-letter-spacing">Edad m\u00ednima: <strong>14</strong></p>
          </body>
        </html>
        """

        record = extract_product_detail_candidate(
            html,
            "https://2tomatoesgames.mx/products/mago-el-despertar",
            8,
            "https://2tomatoesgames.mx/sitemap.xml",
        )

        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record.min_players, 2)
        self.assertEqual(record.max_players, 5)
        self.assertEqual(record.min_minutes, 60)
        self.assertEqual(record.max_minutes, 120)
        self.assertEqual(record.min_age, 14)

    def test_returns_none_when_product_title_is_missing(self):
        html = "<html><body><p>Producto sin titulo claro.</p></body></html>"

        record = extract_product_detail_candidate(html, "https://example.mx/products/empty", 12, "")

        self.assertIsNone(record)


if __name__ == "__main__":
    unittest.main()
