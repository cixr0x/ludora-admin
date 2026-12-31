from __future__ import annotations

import argparse
import json
import os
import random
import signal
import threading
import time
import uuid
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from queue import Queue
from typing import Callable, Mapping

from psycopg.errors import QueryCanceled

from ludora.admin_title_extraction import AdminAmazonTitleExtractor
from ludora.admin_web_bot_auth import AdminWebBotAuthHeadersProvider
from ludora.api_error_logging import api_error_job_context
from ludora.browser_fetch import BrowserTextFetcher
from ludora.config import (
    resolve_admin_api_url,
    resolve_browser_fetch_enabled,
    resolve_database_url,
    resolve_internal_api_token,
    resolve_web_bot_auth_enabled,
)
from ludora.database import ClaimedStoreItemUpdate, DiscoveryRepository, connect_database
from ludora import mesa_errante, ml_affiliate
from ludora.product_crawler import (
    PreparedItemUpdateRedirect,
    ProductPageRemovedError,
    ProductDetailRedirect,
    SkuPage,
    finalize_item_update_redirect,
    TransientProductFetchError,
    refresh_confirmed_store_item_candidate,
)
from ludora.sku_identity import VariantReconciliationDeferred
from ludora.trace import TraceLogger, create_item_update_trace_logger
from ludora.update_sitemap import LOAD_BUDGET_SECONDS, SITEMAP_MISSING, UpdateSitemapChecker
from ludora.webfetch import FetchResult, PerHostRequestThrottle
from ludora.woocommerce_batch_refresh import ChocitaBatchRefresher


WORKER_NAME = "continuous"
MAX_CONCURRENCY = 3
STATEMENT_TIMEOUT_MS = 10_000
BROWSER_RECYCLE_MAX_FETCHES = 250
BROWSER_RECYCLE_MAX_AGE_SECONDS = 6 * 60 * 60
ITEM_FAILURE_BACKOFF_MINUTES = (15, 60, 360, 1_440)
STORE_429_BACKOFF_MINUTES = (15, 60, 360, 1_440)
RATE_LIMITED_PLATFORMS = {"shopify", "woocommerce", ml_affiliate.PLATFORM}
_LOG_LOCK = threading.Lock()
_SlotInbox = Queue[tuple[ClaimedStoreItemUpdate, Future[None]] | None]


class _ContextTraceLogger:
    def __init__(self, delegate: TraceLogger, **context: object) -> None:
        self.delegate = delegate
        self.context = context

    def log(self, event: str, **fields: object) -> None:
        self.delegate.log(event, **{**self.context, **fields})

    @property
    def run_id(self) -> str:
        return getattr(self.delegate, "run_id", "")


def _create_continuous_browser_session(trace_logger: TraceLogger) -> BrowserTextFetcher:
    return BrowserTextFetcher(
        trace_logger=trace_logger,
        max_fetches=BROWSER_RECYCLE_MAX_FETCHES,
        max_age_seconds=BROWSER_RECYCLE_MAX_AGE_SECONDS,
        start_on_fetch=True,
    )


def run_continuous_update_worker(
    *,
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    poll_seconds: float = 1.0,
    lease_seconds: int = 300,
    concurrency: int = MAX_CONCURRENCY,
    per_store_schedule: bool = False,
    stop_event: threading.Event | None = None,
) -> None:
    current_env = env if env is not None else os.environ
    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")
    if poll_seconds <= 0:
        raise ValueError("poll_seconds must be positive")
    if lease_seconds <= 0:
        raise ValueError("lease_seconds must be positive")
    if type(concurrency) is not int or not 1 <= concurrency <= MAX_CONCURRENCY:
        raise ValueError(f"concurrency must be an integer from 1 to {MAX_CONCURRENCY}")

    resolved_stop_event = stop_event or threading.Event()
    retry_seconds = 5.0
    while not resolved_stop_event.is_set():
        try:
            _run_worker_session(
                database_url=database_url,
                current_env=current_env,
                env_file=env_file,
                lease_seconds=lease_seconds,
                poll_seconds=poll_seconds,
                concurrency=concurrency,
                per_store_schedule=per_store_schedule,
                stop_event=resolved_stop_event,
            )
            return
        except Exception as exc:
            _log("worker.session.failed", error=str(exc), retry_seconds=retry_seconds)
            if resolved_stop_event.wait(retry_seconds):
                return
            retry_seconds = min(60.0, retry_seconds * 2)


def _log_claim_started(claim: ClaimedStoreItemUpdate) -> None:
    extra = {}
    if claim.platform == ml_affiliate.PLATFORM and "," in claim.website_url:
        try:
            count = len(ml_affiliate.list_urls(claim.website_url))
        except ValueError:
            # The regular claim handler records an invalid configuration as a failed attempt.
            pass
        else:
            if count > 1:
                extra["affiliate_list_count"] = count
    _log(
        "worker.item.started", attempt_id=claim.attempt_id, platform=claim.platform,
        store_item_id=claim.record.store_item_id, store_name=claim.store_name, **extra,
    )


def _run_worker_session(
    *,
    database_url: str,
    current_env: Mapping[str, str],
    env_file: str,
    lease_seconds: int,
    poll_seconds: float,
    concurrency: int,
    stop_event: threading.Event,
    per_store_schedule: bool = False,
) -> None:
    worker_id = str(uuid.uuid4())
    run_id = f"continuous:{worker_id}"
    browser_fetch_enabled = resolve_browser_fetch_enabled(env=current_env, dotenv_path=env_file)
    admin_api_url = resolve_admin_api_url(env=current_env, dotenv_path=env_file)
    internal_api_token = resolve_internal_api_token(env=current_env, dotenv_path=env_file)
    web_bot_auth_enabled = resolve_web_bot_auth_enabled(env=current_env, dotenv_path=env_file)
    request_headers_provider = (
        AdminWebBotAuthHeadersProvider(admin_api_url, internal_api_token=internal_api_token).headers_for
        if web_bot_auth_enabled
        else None
    )
    item_title_extractor = AdminAmazonTitleExtractor(
        admin_api_url,
        internal_api_token=internal_api_token,
    ).extract_title
    throttle = PerHostRequestThrottle(
        minimum_interval_seconds=2.0,
        jitter_seconds=1.0,
        fallback_cooldown_seconds=30.0,
    )
    sitemap_checker = UpdateSitemapChecker.from_environment(
        current_env, env_file, load_budget_seconds=min(LOAD_BUDGET_SECONDS, lease_seconds / 4),
    )

    connection = connect_database(database_url, statement_timeout_ms=STATEMENT_TIMEOUT_MS)
    repository = DiscoveryRepository(connection)
    batch_refresher = ChocitaBatchRefresher()
    affiliate_lists = ml_affiliate.AffiliateListRefresher(ttl_seconds=300)
    mesa_catalog = mesa_errante.CatalogRefresher()
    from ludora.operations import create_item_update_redirect_handler

    job_id: int | None = None
    try:
        if not repository.try_acquire_store_item_update_coordinator_lock():
            raise RuntimeError("Another store item update process owns the coordinator lock")
        repository.recover_interrupted_continuous_updates()
        repository.mark_continuous_update_worker_started(
            worker_name=WORKER_NAME,
            worker_id=worker_id,
            poll_seconds=poll_seconds,
        )
        job_id = repository.start_store_item_update_log(run_id=run_id)
        trace_started_at = time.monotonic()
        repository.downgrade_store_item_update_coordinator_lock()

        def process_slot(inbox: _SlotInbox) -> None:
            # Open, reuse and close the slot's connection and Playwright objects on this thread.
            with ExitStack() as resources:
                slot_repository = None
                browser_session = None
                while (work := inbox.get()) is not None:
                    claim, finished = work
                    try:
                        _log_claim_started(claim)
                        if slot_repository is None:
                            slot_connection = connect_database(database_url, statement_timeout_ms=STATEMENT_TIMEOUT_MS)
                            resources.callback(slot_connection.close)
                            slot_repository = DiscoveryRepository(slot_connection)
                            if not slot_repository.try_acquire_store_item_update_shared_lock():
                                raise RuntimeError("Another store item update process owns the exclusive coordinator lock")
                            trace_logger = create_item_update_trace_logger(
                                slot_connection, run_id=run_id, job_id=job_id, started_at=trace_started_at,
                            )
                            redirect_handler = create_item_update_redirect_handler(
                                slot_repository, current_env=current_env, env_file=env_file,
                            )
                        # A replacement may have recovered this claim before a new slot got its lock.
                        if not slot_repository.continuous_update_claim_is_owned(claim=claim, worker_id=worker_id):
                            raise RuntimeError("Store item update claim expired or was recovered before processing")
                        attempt_trace_logger = _ContextTraceLogger(
                            trace_logger,
                            platform=claim.platform,
                            store_id=claim.record.store_id,
                            store_item_id=claim.record.store_item_id,
                            identity_sku=claim.record.identity_sku,
                            update_attempt_id=claim.attempt_id,
                        )
                        if (browser_fetch_enabled and claim.platform != ml_affiliate.PLATFORM
                                and not mesa_errante.is_store_url(claim.record.source_url)):
                            if browser_session is None:
                                browser_session = resources.enter_context(_create_continuous_browser_session(attempt_trace_logger))
                            else:
                                browser_session.trace_logger = attempt_trace_logger
                        _process_claim(
                            browser_fetcher=browser_session.fetch if browser_session is not None else None,
                            claim=claim,
                            item_title_extractor=item_title_extractor,
                            job_id=job_id,
                            repository=slot_repository,
                            request_headers_provider=request_headers_provider,
                            run_id=run_id,
                            throttle=throttle,
                            trace_logger=attempt_trace_logger,
                            worker_id=worker_id,
                            redirect_handler=redirect_handler,
                            batch_refresher=batch_refresher,
                            affiliate_lists=affiliate_lists,
                            mesa_catalog=mesa_catalog,
                            sitemap_checker=sitemap_checker,
                        )
                        if browser_session is not None:
                            browser_session.trace_logger = trace_logger
                    except Exception as exc:
                        finished.set_exception(exc)
                        # Keep the attempt's deadline armed through potentially blocking cleanup.
                        try:
                            resources.close()
                        finally:
                            _log(
                                "worker.item.failed", attempt_id=claim.attempt_id,
                                store_item_id=claim.record.store_item_id,
                                reason="worker_session_error", error=str(exc),
                            )
                        return
                    else:
                        finished.set_result(None)

        _log(
            "worker.session.started",
            browser_fetch_enabled=browser_fetch_enabled,
            concurrency=concurrency,
            job_id=job_id,
            poll_seconds=poll_seconds,
            web_bot_auth_enabled=web_bot_auth_enabled,
            worker_id=worker_id,
        )

        with ThreadPoolExecutor(max_workers=concurrency, thread_name_prefix="item-update") as executor:
            _dispatch_claims(
                executor=executor,
                process_slot=process_slot,
                repository=repository,
                worker_id=worker_id,
                lease_seconds=lease_seconds,
                poll_seconds=poll_seconds,
                concurrency=concurrency,
                stop_event=stop_event,
                verified_sitemap_store_ids=sitemap_checker.verified_store_ids,
                per_store_schedule=per_store_schedule,
            )

        repository.mark_continuous_update_worker_stopped(worker_name=WORKER_NAME, worker_id=worker_id)
        repository.complete_store_item_update_log(
            job_id=job_id,
            status="completed",
            completed_at=_utc_now(),
        )
    except Exception as exc:
        if job_id is not None:
            try:
                repository.complete_store_item_update_log(
                    job_id=job_id,
                    status="failed",
                    completed_at=_utc_now(),
                    error=str(exc),
                )
            except Exception:
                pass
        raise
    finally:
        connection.close()


def _dispatch_claims(
    *,
    executor: ThreadPoolExecutor,
    process_slot: Callable[[_SlotInbox], None],
    repository: DiscoveryRepository,
    worker_id: str,
    lease_seconds: int,
    poll_seconds: float,
    concurrency: int,
    stop_event: threading.Event,
    verified_sitemap_store_ids: tuple[int, ...] = (),
    per_store_schedule: bool = False,
) -> None:
    inboxes: list[_SlotInbox] = [Queue() for _ in range(concurrency)]
    slots = []
    # Insertion order lets the existing single-item monitor show the oldest active attempt.
    active: dict[int, tuple[ClaimedStoreItemUpdate, Future[None]]] = {}
    claim_due_item = (
        repository.claim_due_per_store_item_update if per_store_schedule
        else repository.claim_due_store_item_update
    )

    def publish_heartbeat() -> None:
        oldest = next(iter(active.values()), None)
        repository.heartbeat_continuous_update_worker(
            worker_name=WORKER_NAME,
            worker_id=worker_id,
            current_store_item_id=oldest[0].record.store_item_id if oldest else None,
        )

    def reap_finished() -> None:
        for slot, (_claim, finished) in list(active.items()):
            if finished.done():
                finished.result()
                del active[slot]

    try:
        for inbox in inboxes:
            slots.append(executor.submit(process_slot, inbox))
        next_slot = time.monotonic()
        while not stop_event.wait(max(0.0, next_slot - time.monotonic())):
            next_slot = time.monotonic() + poll_seconds
            reap_finished()
            free_slot = next((slot for slot in range(concurrency) if slot not in active), None)
            if free_slot is not None and not stop_event.is_set():
                claim = claim_due_item(
                    worker_name=WORKER_NAME,
                    worker_id=worker_id,
                    lease_token=str(uuid.uuid4()),
                    lease_seconds=lease_seconds,
                    excluded_store_ids=tuple(claim.record.store_id for claim, _finished in active.values()),
                    verified_sitemap_store_ids=verified_sitemap_store_ids,
                )
                if claim is not None:
                    finished = Future()
                    active[free_slot] = (claim, finished)
                    inboxes[free_slot].put((claim, finished))
            publish_heartbeat()

        while active:
            wait([finished for _claim, finished in active.values()], timeout=poll_seconds, return_when=FIRST_COMPLETED)
            reap_finished()
            publish_heartbeat()
    except Exception:
        _log("worker.session.draining")
        # Release locks from an interrupted coordinator statement before draining slots.
        try:
            repository.connection.rollback()
        except Exception:
            pass
        raise
    else:
        _log("worker.session.draining")
    finally:
        for inbox in inboxes:
            inbox.put(None)
        for slot in slots:
            slot.result()


def _process_claim(
    *,
    browser_fetcher,
    claim: ClaimedStoreItemUpdate,
    item_title_extractor,
    job_id: int,
    repository: DiscoveryRepository,
    request_headers_provider,
    run_id: str,
    throttle: PerHostRequestThrottle,
    trace_logger: TraceLogger | None = None,
    worker_id: str,
    redirect_handler=None,
    batch_refresher: ChocitaBatchRefresher | None = None,
    affiliate_lists: ml_affiliate.AffiliateListRefresher | None = None,
    mesa_catalog: mesa_errante.CatalogRefresher | None = None,
    sitemap_checker: UpdateSitemapChecker | None = None,
) -> None:
    store_item_id = claim.record.store_item_id

    def sitemap_contains(source_url: str) -> bool | None:
        if sitemap_checker is None:
            return None
        return sitemap_checker.contains(
            claim.record.store_id, source_url, store_url=f"https://{claim.canonical_domain}",
            platform=claim.platform,
        )

    def record_failure(exc: Exception) -> None:
        if isinstance(exc, QueryCanceled):
            # PostgreSQL leaves the slot transaction aborted after a cancellation.
            repository.connection.rollback()
        fetch_error = isinstance(exc, (TransientProductFetchError, ml_affiliate.ListRequestError, mesa_errante.CatalogError))
        status_code = exc.status_code if fetch_error else None
        retry_after_seconds = exc.retry_after_seconds if fetch_error else None
        next_update_at = _item_failure_retry_at(claim.consecutive_failures + 1)
        store_blocked_until = None
        if claim.platform in RATE_LIMITED_PLATFORMS and status_code == 429:
            store_blocked_until = _store_retry_at(
                claim.store_consecutive_429s + 1,
                retry_after_seconds=retry_after_seconds,
            )
            next_update_at = max(next_update_at, store_blocked_until)
        repository.fail_claimed_store_item_update(
            claim.record,
            attempt_id=claim.attempt_id,
            error=str(exc),
            http_status=status_code,
            lease_token=claim.lease_token,
            next_update_at=next_update_at,
            store_blocked_until=store_blocked_until,
            worker_id=worker_id,
            worker_name=WORKER_NAME,
            job_id=job_id,
            platform=claim.platform,
        )
        _log(
            "worker.item.failed",
            attempt_id=claim.attempt_id,
            error=str(exc),
            http_status=status_code,
            next_update_at=next_update_at.isoformat(),
            store_blocked_until=(store_blocked_until.isoformat() if store_blocked_until else None),
            store_item_id=store_item_id,
        )

    try:
        is_affiliate_list = claim.platform == ml_affiliate.PLATFORM
        uses_mesa_catalog = mesa_errante.is_store_url(claim.record.source_url)
        uses_catalog = is_affiliate_list or uses_mesa_catalog
        sitemap_membership = None if uses_catalog else sitemap_contains(claim.record.source_url)
        if sitemap_membership is False:
            changed = repository.mark_item_candidate_sitemap_missing(
                claim.record, job_id=job_id, run_id=run_id, claim=claim,
                worker_id=worker_id, worker_name=WORKER_NAME,
            )
            if trace_logger is not None:
                trace_logger.log(
                    "item_update.item.sitemap_missing", source_url=claim.record.source_url,
                    reason=SITEMAP_MISSING, applied=changed is not None, changed=bool(changed),
                )
            _log(
                "worker.item.deactivated" if changed is not None else "worker.item.failed",
                attempt_id=claim.attempt_id,
                reason=SITEMAP_MISSING if changed is not None else "sitemap_ownership_lost",
                changed=bool(changed),
                store_item_id=store_item_id,
            )
            return
        if claim.record.availability == "unavailable" and sitemap_membership is None and not uses_catalog:
            raise RuntimeError("Verified sitemap membership unavailable; will retry the sitemap check")
        try:
            if is_affiliate_list:
                refreshed_record = (affiliate_lists or ml_affiliate.AffiliateListRefresher()).refresh(
                    claim.record, claim.website_url or claim.record.source_listing_url, trace_logger=trace_logger,
                    before_request=lambda url: throttle.wait_before_request(url),
                )
            elif batch_refresher is not None and batch_refresher.supports(claim):
                refreshed_record = batch_refresher.refresh(
                    claim, trace_logger=trace_logger,
                    is_sitemap_missing=lambda url: sitemap_contains(url) is False,
                    repository=repository,
                )
            else:
                refreshed_record = refresh_confirmed_store_item_candidate(
                    claim.record,
                    platform=claim.platform,
                    browser_fetcher=browser_fetcher,
                    item_title_extractor=item_title_extractor,
                    before_request=lambda url: throttle.wait_before_request(url),
                    request_headers_provider=request_headers_provider if claim.platform == "shopify" else None,
                    trace_logger=trace_logger,
                    **({"mesa_catalog": mesa_catalog} if uses_mesa_catalog else {}),
                )
        except ProductDetailRedirect as redirect:
            refreshed_record = redirect.fetched
        if isinstance(refreshed_record, (FetchResult, SkuPage)):
            if redirect_handler is None:
                from ludora.operations import create_item_update_redirect_handler

                redirect_handler = create_item_update_redirect_handler(repository)
            with api_error_job_context(run_id=run_id, job_id=job_id, store_item_id=store_item_id):
                refreshed_record = redirect_handler(
                    claim.record, refreshed_record, platform=claim.platform,
                    browser_fetcher=browser_fetcher, item_title_extractor=item_title_extractor,
                    before_request=lambda url: throttle.wait_before_request(url), trace_logger=trace_logger,
                    job_id=job_id, run_id=run_id, lease_token=claim.lease_token)
        if isinstance(refreshed_record, PreparedItemUpdateRedirect):
            result = finalize_item_update_redirect(
                repository, claim.record, refreshed_record, trace_logger=trace_logger,
                attempt_id=claim.attempt_id, job_id=job_id, lease_token=claim.lease_token,
                run_id=run_id, worker_id=worker_id, worker_name=WORKER_NAME)
        else:
            result = repository.complete_claimed_store_item_update(
                claim.record,
                refreshed_record,
                attempt_id=claim.attempt_id,
                job_id=job_id,
                lease_token=claim.lease_token,
                run_id=run_id,
                worker_id=worker_id,
                worker_name=WORKER_NAME,
            )
        _log(
            "worker.item.succeeded",
            attempt_id=claim.attempt_id,
            changed=result.changed,
            store_item_id=store_item_id,
        )
    except ProductPageRemovedError as exc:
        try:
            repository.deactivate_claimed_store_item_update(
                claim.record,
                attempt_id=claim.attempt_id,
                job_id=job_id,
                lease_token=claim.lease_token,
                run_id=run_id,
                worker_id=worker_id,
                worker_name=WORKER_NAME,
                clear_schedule=sitemap_checker is not None and claim.record.store_id in sitemap_checker.verified_store_ids,
            )
        except (QueryCanceled, VariantReconciliationDeferred) as cancelled:
            record_failure(cancelled)
            return
        _log(
            "worker.item.deactivated", attempt_id=claim.attempt_id,
            message="Store item marked unavailable after removed product",
            availability="unavailable", error=str(exc), store_item_id=store_item_id,
        )
    except Exception as exc:
        record_failure(exc)


def _item_failure_retry_at(consecutive_failures: int) -> datetime:
    index = min(max(consecutive_failures, 1), len(ITEM_FAILURE_BACKOFF_MINUTES)) - 1
    minutes = ITEM_FAILURE_BACKOFF_MINUTES[index] * random.uniform(0.9, 1.1)
    return _utc_now() + timedelta(minutes=minutes)


def _store_retry_at(consecutive_429s: int, *, retry_after_seconds: float | None) -> datetime:
    index = min(max(consecutive_429s, 1), len(STORE_429_BACKOFF_MINUTES)) - 1
    configured_seconds = STORE_429_BACKOFF_MINUTES[index] * 60
    requested_seconds = max(0.0, retry_after_seconds or 0.0)
    delay_seconds = min(24 * 60 * 60, max(configured_seconds, requested_seconds))
    return _utc_now() + timedelta(seconds=delay_seconds)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _log(event: str, **payload: object) -> None:
    line = json.dumps({"event": event, **payload}, ensure_ascii=False, default=str)
    with _LOG_LOCK:
        print(line, flush=True)


def _positive_float(value: str) -> float:
    parsed = float(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("must be positive")
    return parsed


def _positive_int(value: str) -> int:
    parsed = int(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("must be positive")
    return parsed


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the continuous Ludora store item update worker")
    parser.add_argument("--env-file", default=".env")
    parser.add_argument("--poll-seconds", type=_positive_float, default=1.0)
    parser.add_argument("--lease-seconds", type=_positive_int, default=300)
    parser.add_argument("--concurrency", type=int, choices=range(1, MAX_CONCURRENCY + 1), default=MAX_CONCURRENCY)
    parser.add_argument("--per-store-schedule", action="store_true")
    args = parser.parse_args()
    stop_event = threading.Event()

    def request_stop(_signum, _frame) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    run_continuous_update_worker(
        env_file=args.env_file,
        poll_seconds=args.poll_seconds,
        lease_seconds=args.lease_seconds,
        concurrency=args.concurrency,
        per_store_schedule=args.per_store_schedule,
        stop_event=stop_event,
    )


if __name__ == "__main__":
    main()
