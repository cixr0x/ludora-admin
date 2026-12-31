from __future__ import annotations

import json
import os
import re
import time
import unicodedata
from collections.abc import Callable
from contextlib import ExitStack
from html import unescape
from pathlib import Path
from urllib.parse import urlparse

from ludora.affiliate_display import affiliate_display
from ludora.cancellation import CancellationToken, OperationCancelled, raise_if_cancelled
from ludora.discovery_browser_lifecycle import browser_watchdog_scope
from ludora.product_discovery_throttle import wait_for_discovery_delay
from ludora.trace import TraceLogger
from ludora.webfetch import FetchResult


class BrowserFetchUnavailable(RuntimeError):
    pass


class AmazonStoreSearchIncomplete(RuntimeError):
    pass


AMAZON_STORE_SCROLL_WAIT_MS = 750
AMAZON_STORE_STABLE_SCROLL_ROUNDS = 3
AMAZON_STORE_LOAD_MORE_TIMEOUT_MS = 15_000
AMAZON_STORE_MAX_STALLED_LOAD_MORE_CLICKS = 4
AMAZON_STORE_BATCH_COOLDOWN_MS = 5_000
AMAZON_STORE_STALLED_LOAD_MORE_BACKOFF_MS = 10_000
AMAZON_DETAIL_READY_TIMEOUT_MS = 8_000
AMAZON_BLOCKED_RESOURCE_TYPES = frozenset({"font", "image", "media"})
AMAZON_TRACKING_HOSTS = (
    "amazon-adsystem.com",
    "doubleclick.net",
    "google-analytics.com",
    "googletagmanager.com",
    "scorecardresearch.com",
)


def fetch_sitemap_text_with_browser(url: str, timeout_ms: int = 30_000) -> FetchResult | None:
    return fetch_text_with_browser(url, timeout_ms=timeout_ms)


class BrowserTextFetcher:
    def __init__(
        self,
        timeout_ms: int = 30_000,
        trace_logger: TraceLogger | None = None,
        *,
        max_fetches: int | None = None,
        max_age_seconds: float | None = None,
        start_on_fetch: bool = False,
        affiliate_list_only: bool = False,
    ) -> None:
        self.timeout_ms = timeout_ms
        self.trace_logger = trace_logger
        self.max_fetches = max_fetches
        self.max_age_seconds = max_age_seconds
        self.start_on_fetch = start_on_fetch
        self.affiliate_list_only = affiliate_list_only
        self._display = ExitStack()
        self._completed_fetches = 0
        self._driver_started_at: float | None = None
        self._playwright = None
        self._browser = None
        self._context = None
        self._page = None
        self._chrome_path = None
        self._browser_version = None
        self._playwright_error = Exception
        self._playwright_timeout_error = Exception
        self.last_failure: dict[str, object] | None = None

    def __enter__(self) -> BrowserTextFetcher:
        if not self.start_on_fetch:
            with browser_watchdog_scope(phase="startup"):
                self._start_browser()
        return self

    def _start_browser(self) -> None:
        try:
            from playwright.sync_api import Error as PlaywrightError
            from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
            from playwright.sync_api import sync_playwright
        except ImportError as exc:  # pragma: no cover - depends on local environment.
            raise BrowserFetchUnavailable("Playwright is not installed. Install discovery dependencies first.") from exc

        self._playwright_error = PlaywrightError
        self._playwright_timeout_error = PlaywrightTimeoutError
        self._playwright = sync_playwright().start()
        try:
            chrome_path = _chrome_executable_path()
            launch_options = {}
            if self.affiliate_list_only:
                env = self._display.enter_context(affiliate_display())
                if env is not None:
                    launch_options["env"] = env
                launch_options["timeout"] = self.timeout_ms
            self._browser = self._playwright.chromium.launch(
                executable_path=chrome_path,
                headless=not self.affiliate_list_only,
                args=[] if self.affiliate_list_only else [
                    "--disable-blink-features=AutomationControlled",
                    "--disable-dev-shm-usage",
                    "--no-first-run",
                    "--no-default-browser-check",
                ],
                **launch_options,
            )
            self._chrome_path = chrome_path
            self._browser_version = str(getattr(self._browser, "version", "") or "")
            self._context = self._create_context()
            self._page = self._context.new_page()
        except BaseException:
            self._stop_browser()
            raise
        self._completed_fetches = 0
        self._driver_started_at = time.monotonic()

    def _create_context(self):
        if self._browser is None:
            raise BrowserFetchUnavailable("Browser fetcher has not been started.")
        if self.affiliate_list_only:
            return self._browser.new_context(locale="es-MX", service_workers="block")
        context = self._browser.new_context(
            locale="es-MX",
            user_agent=_browser_user_agent(self._chrome_path, browser_version=self._browser_version),
            viewport={"width": 1365, "height": 900},
            extra_http_headers={"Accept-Language": "es-MX,es;q=0.9,en;q=0.8"},
        )
        context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined});")
        return context

    def reset_context(self) -> None:
        """Start a clean browser session while keeping the Chromium process alive."""
        with browser_watchdog_scope(phase="startup"):
            self._reset_context()

    def _reset_context(self) -> None:
        if self._browser is None:
            raise BrowserFetchUnavailable("Browser fetcher has not been started.")

        previous_context = self._context
        self._context = None
        self._page = None
        if previous_context is not None:
            try:
                previous_context.close()
            except self._playwright_error:
                pass

        self._context = self._create_context()
        self._page = self._context.new_page()

    def _stop_browser(self) -> None:
        browser = self._browser
        playwright = self._playwright
        self._browser = None
        self._playwright = None
        self._context = None
        self._page = None
        self._chrome_path = None
        self._browser_version = None
        # The display must outlive Chrome, including failed startup and recycling.
        with self._display:
            if browser is not None:
                try:
                    browser.close()
                except self._playwright_error:
                    pass
            if playwright is not None:
                try:
                    playwright.stop()
                except self._playwright_error:
                    pass

    def __exit__(self, exc_type, exc, traceback) -> None:
        with browser_watchdog_scope(phase="cleanup"):
            self._stop_browser()

    def _recycle_details(self) -> tuple[str, float] | None:
        if self._driver_started_at is None:
            return None
        age_seconds = max(0.0, time.monotonic() - self._driver_started_at)
        if self.max_fetches is not None and self._completed_fetches >= self.max_fetches:
            return "max_fetches", age_seconds
        if self.max_age_seconds is not None and age_seconds >= self.max_age_seconds:
            return "max_age", age_seconds
        return None

    def _recycle_if_due(self) -> None:
        details = self._recycle_details()
        if details is None:
            return
        reason, age_seconds = details
        fields = {
            "reason": reason,
            "completed_fetches": self._completed_fetches,
            "age_seconds": age_seconds,
        }
        if self.trace_logger is not None:
            self.trace_logger.log("browser_fetch.recycle.started", **fields)
        self._stop_browser()
        try:
            self._start_browser()
        except Exception as exc:
            if self.trace_logger is not None:
                self.trace_logger.log(
                    "browser_fetch.recycle.failed",
                    **fields,
                    error=str(exc),
                    error_type=type(exc).__name__,
                )
            raise BrowserFetchUnavailable(f"Failed to recycle Playwright browser: {exc}") from exc
        if self.trace_logger is not None:
            self.trace_logger.log("browser_fetch.recycle.completed", **fields)

    def fetch(
        self,
        url: str,
        *,
        before_navigation: Callable[[str], None] | None = None,
        cancellation_token: CancellationToken | None = None,
    ) -> FetchResult | None:
        # Keep the external deadline armed across new_page, recycling, content and page.close.
        with browser_watchdog_scope(url):
            return self._fetch(url, before_navigation=before_navigation, cancellation_token=cancellation_token)

    def _fetch(
        self,
        url: str,
        *,
        before_navigation: Callable[[str], None] | None = None,
        cancellation_token: CancellationToken | None = None,
    ) -> FetchResult | None:
        self.last_failure = None
        page = None
        close_page_after_fetch = False
        amazon_resource_counts = None
        count_fetch = False
        try:
            if self.start_on_fetch and self._driver_started_at is None:
                self._start_browser()
            else:
                self._recycle_if_due()
            if self._context is None and self._page is None:
                raise BrowserFetchUnavailable("Browser fetcher has not been started.")
            count_fetch = True
            close_page_after_fetch = self._context is not None
            page = self._context.new_page() if self._context is not None else self._page
            if page is None:
                raise BrowserFetchUnavailable("Browser fetcher has not been started.")
            if self.affiliate_list_only:
                from ludora.ml_affiliate import fetch_list_page

                return fetch_list_page(
                    page, url, timeout_ms=self.timeout_ms, before_navigation=before_navigation,
                    cancellation_token=cancellation_token, trace_logger=self.trace_logger,
                )
            amazon_resource_counts = _configure_lightweight_amazon_page(page, url)
            amazon_detail_request = _is_amazon_product_detail_url(url)
            response = _navigate_past_reload_challenge(
                page,
                url,
                timeout_ms=self.timeout_ms,
                before_navigation=before_navigation,
                cancellation_token=cancellation_token,
            )
            if response is None:
                return FetchResult(url=page.url, text=page.content())
            if _is_xml_response(response):
                return FetchResult(
                    url=response.url,
                    text=response.text(),
                    status_code=int(getattr(response, "status", 200)),
                )
            status_code = int(getattr(response, "status", 200))
            if amazon_detail_request:
                if 200 <= status_code < 400:
                    _wait_for_amazon_detail_html(
                        page,
                        timeout_ms=self.timeout_ms,
                        timeout_error=self._playwright_timeout_error,
                    )
            else:
                _wait_for_rendered_html(
                    page,
                    url,
                    timeout_ms=self.timeout_ms,
                    timeout_error=self._playwright_timeout_error,
                )
            rendered_html = page.content()
            if _is_amazon_store_search_url(page.url or url):
                rendered_html, embedded_asin_count = _append_embedded_amazon_store_asin_links(rendered_html)
                if embedded_asin_count == 0:
                    _load_all_amazon_store_search_results(
                        page,
                        timeout_ms=self.timeout_ms,
                        timeout_error=self._playwright_timeout_error,
                    )
                    rendered_html = page.content()
            return FetchResult(
                url=page.url,
                text=rendered_html,
                status_code=status_code,
            )
        except OperationCancelled:
            raise
        except (
            AmazonStoreSearchIncomplete,
            BrowserFetchUnavailable,
            self._playwright_error,
            self._playwright_timeout_error,
            OSError,
            ValueError,
        ) as exc:
            failure = {
                "error": str(exc),
                "error_type": type(exc).__name__,
                "final_url": getattr(page, "url", ""),
                "timeout_ms": self.timeout_ms,
                "url": url,
            }
            self.last_failure = failure
            if self.trace_logger is not None:
                self.trace_logger.log("browser_fetch.failed", **failure)
            return None
        finally:
            if count_fetch:
                self._completed_fetches += 1
            if close_page_after_fetch and page is not None:
                try:
                    page.close()
                except self._playwright_error as exc:
                    if self.trace_logger is not None:
                        self.trace_logger.log(
                            "browser_fetch.page_close.failed",
                            error=str(exc),
                            error_type=type(exc).__name__,
                            final_url=getattr(page, "url", ""),
                            url=url,
                        )
            if amazon_resource_counts and self.trace_logger is not None:
                self.trace_logger.log(
                    "browser_fetch.amazon_resources.blocked",
                    blocked_by_type=dict(sorted(amazon_resource_counts.items())),
                    blocked_requests=sum(amazon_resource_counts.values()),
                    url=url,
                )


def fetch_text_with_browser(url: str, timeout_ms: int = 30_000) -> FetchResult | None:
    with BrowserTextFetcher(timeout_ms=timeout_ms) as fetcher:
        return fetcher.fetch(url)


def create_discovery_browser_fetcher(*, trace_logger: TraceLogger | None = None,
                                     affiliate_list_only: bool = False,
                                     cancellation_token: CancellationToken | None = None):
    from ludora.supervised_browser import SupervisedBrowserFetcher

    configured = os.environ.get("LUDORA_DISCOVERY_INNER_BROWSER_TIMEOUT_SECONDS", "100")
    return SupervisedBrowserFetcher(timeout_seconds=float(configured), trace_logger=trace_logger,
                                    affiliate_list_only=affiliate_list_only,
                                    cancellation_token=cancellation_token)


def fetch_product_detail_with_browser(
    browser_fetcher: Callable[[str], FetchResult | None],
    url: str,
    *,
    before_navigation: Callable[[str], None] | None,
    cancellation_token: CancellationToken | None,
) -> FetchResult | None:
    fetcher_owner = getattr(browser_fetcher, "__self__", None)
    from ludora.supervised_browser import SupervisedBrowserFetcher

    if isinstance(fetcher_owner, (BrowserTextFetcher, SupervisedBrowserFetcher)):
        return fetcher_owner.fetch(
            url,
            before_navigation=before_navigation,
            cancellation_token=cancellation_token,
        )

    raise_if_cancelled(cancellation_token)
    if before_navigation is not None:
        before_navigation(url)
    raise_if_cancelled(cancellation_token)
    return browser_fetcher(url)


def _navigate_past_reload_challenge(
    page,
    url: str,
    *,
    timeout_ms: int,
    before_navigation: Callable[[str], None] | None = None,
    cancellation_token: CancellationToken | None = None,
):
    response = None
    for attempt in range(3):
        raise_if_cancelled(cancellation_token)
        if before_navigation is not None:
            before_navigation(url)
        raise_if_cancelled(cancellation_token)
        response = page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        text = page.content()
        if not _looks_like_reload_challenge(text):
            return response
        if attempt < 2:
            wait_for_discovery_delay(6.0, cancellation_token)
    return response


def _looks_like_reload_challenge(text: str) -> bool:
    normalized = " ".join(text.casefold().split())
    has_reload_loop = "window.location.reload" in normalized or "location.reload" in normalized
    has_challenge_title = (
        "<title>one moment" in normalized
        or "<title>un momento" in normalized
        or "<title>just a moment" in normalized
    )
    return has_reload_loop and has_challenge_title


def _is_xml_response(response) -> bool:
    content_type = str(response.headers.get("content-type", "")).casefold()
    return "xml" in content_type and "html" not in content_type


def _is_amazon_store_search_url(url: str) -> bool:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").casefold()
    path = parsed.path.rstrip("/").casefold()
    is_amazon_host = bool(re.search(r"(^|\.)amazon\.", hostname))
    return is_amazon_host and bool(re.fullmatch(r"/stores/page/[^/]+/search", path))


def _is_amazon_url(url: str) -> bool:
    hostname = (urlparse(url).hostname or "").casefold()
    return bool(re.search(r"(^|\.)amazon\.", hostname))


def _is_amazon_product_detail_url(url: str) -> bool:
    if not _is_amazon_url(url):
        return False
    return bool(re.search(r"/(?:dp|gp/product)/[a-z0-9]{10}(?:[/?#]|$)", url, re.IGNORECASE))


def _configure_lightweight_amazon_page(page, url: str) -> dict[str, int] | None:
    if not _is_amazon_url(url):
        return None

    blocked_counts: dict[str, int] = {}

    def handle_route(route) -> None:
        request = route.request
        resource_type = str(getattr(request, "resource_type", "") or "").casefold()
        request_url = str(getattr(request, "url", "") or "")
        block_reason = _amazon_request_block_reason(resource_type, request_url)
        if block_reason:
            blocked_counts[block_reason] = blocked_counts.get(block_reason, 0) + 1
            route.abort()
            return
        route.continue_()

    page.route("**/*", handle_route)
    return blocked_counts


def _amazon_request_block_reason(resource_type: str, request_url: str) -> str:
    if resource_type in AMAZON_BLOCKED_RESOURCE_TYPES:
        return resource_type

    hostname = (urlparse(request_url).hostname or "").casefold()
    if any(hostname == host or hostname.endswith(f".{host}") for host in AMAZON_TRACKING_HOSTS):
        return "tracking"
    if hostname.startswith(("aax.", "fls-na.amazon.", "unagi-na.amazon.")):
        return "tracking"
    return ""


def extract_amazon_store_asin_lists(html: str) -> list[list[str]]:
    decoded_html = unescape(html)
    asin_lists: list[list[str]] = []
    for match in re.finditer(r'"ASINList"\s*:\s*(\[[^\]]*\])', decoded_html):
        try:
            raw_asins = json.loads(match.group(1))
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(raw_asins, list):
            continue
        unique_asins: list[str] = []
        seen_asins: set[str] = set()
        for raw_asin in raw_asins:
            asin = str(raw_asin).strip().upper()
            if not re.fullmatch(r"[A-Z0-9]{10}", asin) or asin in seen_asins:
                continue
            seen_asins.add(asin)
            unique_asins.append(asin)
        if unique_asins:
            asin_lists.append(unique_asins)
    return asin_lists


def _append_embedded_amazon_store_asin_links(html: str) -> tuple[str, int]:
    asin_lists = extract_amazon_store_asin_lists(html)
    if not asin_lists:
        return html, 0

    asins = max(asin_lists, key=len)
    links = "".join(
        f'<a data-ludora-amazon-store-asin="{asin}" href="/dp/{asin}"></a>'
        for asin in asins
    )
    container = f'<div data-ludora-amazon-store-asins="true" hidden>{links}</div>'
    body_end_index = html.casefold().rfind("</body>")
    if body_end_index < 0:
        return html + container, len(asins)
    return html[:body_end_index] + container + html[body_end_index:], len(asins)


def _load_all_amazon_store_search_results(page, *, timeout_ms: int, timeout_error) -> None:
    max_rounds = max(1, min(50, timeout_ms // AMAZON_STORE_SCROLL_WAIT_MS))
    previous_product_count = -1
    previous_scroll_height = -1
    stable_rounds = 0
    stalled_load_more_clicks = 0
    last_product_count = 0
    last_load_more_button_present = False

    for _ in range(max_rounds):
        snapshot = page.evaluate(
            r"""
            () => {
              const asinPattern = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i;
              const asins = new Set();
              for (const link of document.querySelectorAll('a[href]')) {
                const match = link.href.match(asinPattern);
                if (match) asins.add(match[1].toUpperCase());
              }

              const normalize = value => (value || '')
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .trim()
                .toLowerCase();
              const loadMoreButton = Array.from(document.querySelectorAll('button')).find(button => {
                const label = normalize(button.innerText || button.getAttribute('aria-label'));
                return label === 'mostrar mas' || label === 'show more';
              });
              const loadMoreButtonPresent = Boolean(
                loadMoreButton && loadMoreButton.getClientRects().length > 0
              );
              const loadMoreButtonEnabled = Boolean(
                loadMoreButtonPresent
                && !loadMoreButton.disabled
                && loadMoreButton.getAttribute('aria-disabled') !== 'true'
              );
              const scrollHeight = document.documentElement.scrollHeight;
              if (loadMoreButtonEnabled) {
                loadMoreButton.scrollIntoView({ block: 'center' });
                loadMoreButton.click();
              } else {
                window.scrollTo(0, scrollHeight);
              }
              return {
                loadMoreButtonClicked: loadMoreButtonEnabled,
                loadMoreButtonPresent,
                productCount: asins.size,
                scrollHeight,
              };
            }
            """
        )
        product_count = int(snapshot.get("productCount", 0))
        scroll_height = int(snapshot.get("scrollHeight", 0))
        load_more_button_clicked = bool(snapshot.get("loadMoreButtonClicked", False))
        load_more_button_present = bool(snapshot.get("loadMoreButtonPresent", False))
        last_product_count = product_count
        last_load_more_button_present = load_more_button_present

        if product_count == previous_product_count and scroll_height == previous_scroll_height:
            stable_rounds += 1
        else:
            stable_rounds = 0

        if not load_more_button_present and stable_rounds >= AMAZON_STORE_STABLE_SCROLL_ROUNDS:
            break

        previous_product_count = product_count
        previous_scroll_height = scroll_height
        if load_more_button_clicked:
            try:
                page.wait_for_function(
                    r"""
                    previousProductCount => {
                      const asinPattern = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i;
                      const asins = new Set();
                      for (const link of document.querySelectorAll('a[href]')) {
                        const match = link.href.match(asinPattern);
                        if (match) asins.add(match[1].toUpperCase());
                      }
                      return asins.size > previousProductCount;
                    }
                    """,
                    arg=product_count,
                    timeout=min(timeout_ms, AMAZON_STORE_LOAD_MORE_TIMEOUT_MS),
                )
                stalled_load_more_clicks = 0
                page.wait_for_timeout(AMAZON_STORE_BATCH_COOLDOWN_MS)
            except timeout_error:
                stalled_load_more_clicks += 1
                if stalled_load_more_clicks >= AMAZON_STORE_MAX_STALLED_LOAD_MORE_CLICKS:
                    raise AmazonStoreSearchIncomplete(
                        "Amazon storefront search stopped advancing while the load-more button remained visible "
                        f"(loaded {product_count} unique products)"
                    )
                page.wait_for_timeout(
                    AMAZON_STORE_STALLED_LOAD_MORE_BACKOFF_MS * stalled_load_more_clicks
                )
        else:
            page.wait_for_timeout(AMAZON_STORE_SCROLL_WAIT_MS)
    else:
        reason = "load-more button remained visible" if last_load_more_button_present else "results never stabilized"
        raise AmazonStoreSearchIncomplete(
            f"Amazon storefront search did not finish loading all products: {reason} "
            f"(loaded {last_product_count} unique products)"
        )


def _wait_for_amazon_detail_html(page, *, timeout_ms: int, timeout_error) -> None:
    try:
        page.wait_for_function(
            """
            () => {
              const productTitle = document.querySelector('#productTitle');
              const bylineInfo = document.querySelector('#bylineInfo');
              if (
                productTitle
                && productTitle.textContent
                && productTitle.textContent.trim()
                && bylineInfo
                && bylineInfo.textContent
                && bylineInfo.textContent.trim()
              ) {
                return true;
              }
              const rawText = `${document.title || ''}\n${document.body && document.body.innerText || ''}`;
              const normalizedText = rawText
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase();
              return /robot check|captcha|service unavailable|servicio no disponible|documento no encontrado|sorry, we just need to make sure/.test(normalizedText);
            }
            """,
            arg=None,
            timeout=min(timeout_ms, AMAZON_DETAIL_READY_TIMEOUT_MS),
        )
    except timeout_error:
        pass


def _wait_for_rendered_html(page, url: str, *, timeout_ms: int, timeout_error) -> None:
    try:
        page.wait_for_load_state("load", timeout=timeout_ms)
    except timeout_error:
        pass

    tokens = _significant_url_tokens(url)
    if not tokens:
        return

    try:
        page.wait_for_function(
            """
            tokens => {
              const rawText = document.body && document.body.innerText || '';
              const normalizedText = rawText
                .normalize('NFD')
                .replace(/[\\u0300-\\u036f]/g, '')
                .toLowerCase();
              const words = new Set((normalizedText.match(/[a-z0-9]+/g) || []));
              const hasProductMarker = /\\$\\s*[0-9]/.test(rawText)
                || words.has('cart')
                || words.has('carrito')
                || words.has('agotado')
                || (words.has('sold') && words.has('out'));
              return hasProductMarker && (tokens.length === 0 || tokens.some(token => words.has(token)));
            }
            """,
            arg=tokens,
            timeout=min(timeout_ms, 8_000),
        )
    except timeout_error:
        pass


def _significant_url_tokens(url: str) -> list[str]:
    slug = urlparse(url).path.rstrip("/").rsplit("/", 1)[-1]
    normalized = unicodedata.normalize("NFKD", slug.casefold()).encode("ascii", "ignore").decode("ascii")
    ignored = {
        "and",
        "com",
        "con",
        "de",
        "del",
        "edicion",
        "el",
        "en",
        "espanol",
        "for",
        "la",
        "las",
        "los",
        "mx",
        "ols",
        "para",
        "product",
        "products",
        "producto",
        "productos",
        "the",
        "tienda",
        "with",
        "www",
        "xn",
    }
    return [token for token in re.findall(r"[a-z0-9]+", normalized) if len(token) >= 4 and token not in ignored]


def _chrome_executable_path() -> str | None:
    configured_path = os.environ.get("LUDORA_BROWSER_EXECUTABLE_PATH", "").strip()
    if configured_path:
        return configured_path

    candidates = [
        Path(os.environ.get("PROGRAMFILES", "")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("PROGRAMFILES(X86)", "")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/Application/chrome.exe",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return None


def _browser_user_agent(chrome_path: str | None, *, browser_version: str | None = None) -> str | None:
    configured_user_agent = os.environ.get("LUDORA_BROWSER_USER_AGENT", "").strip()
    if configured_user_agent:
        return configured_user_agent

    version = (browser_version or "").strip() or _chrome_version_from_installation(chrome_path)
    if not version:
        return None
    platform_token = "Windows NT 10.0; Win64; x64" if os.name == "nt" else "X11; Linux x86_64"
    return (
        f"Mozilla/5.0 ({platform_token}) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        f"Chrome/{version} Safari/537.36"
    )


def _chrome_version_from_installation(chrome_path: str | None) -> str | None:
    if not chrome_path:
        return None

    chrome_directory = Path(chrome_path).parent
    versions: list[tuple[tuple[int, ...], str]] = []
    for child in chrome_directory.iterdir():
        if not child.is_dir() or not re.fullmatch(r"\d+(?:\.\d+){1,3}", child.name):
            continue
        versions.append((tuple(int(part) for part in child.name.split(".")), child.name))
    if not versions:
        return None
    return max(versions, key=lambda item: item[0])[1]
