from __future__ import annotations

import os
import inspect
import threading
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from ludora import ml_affiliate
from ludora.admin_matching import AdminItemMatcher
from ludora.admin_title_extraction import AdminAmazonTitleExtractor
from ludora.admin_web_bot_auth import AdminWebBotAuthHeadersProvider
from ludora.ai_item_classification import CodexApiItemClassifier
from ludora.discovery_browser_lifecycle import discovery_browser_scope
from ludora.cancellation import CancellationToken, OperationCancelled, raise_if_cancelled
from ludora.collector import collect_stores
from ludora.config import (
    resolve_ai_classifier_enabled,
    resolve_admin_api_url,
    resolve_brave_api_key,
    resolve_browser_fetch_enabled,
    resolve_classifier_model,
    resolve_codex_api_base_url,
    resolve_database_url,
    resolve_embedding_model,
    resolve_internal_api_token,
    resolve_openai_api_key,
    resolve_web_bot_auth_enabled,
)
from ludora.database import DiscoveryRepository, connect_database
from ludora.embeddings import OpenAIEmbeddingClient, build_item_embedding_text, source_text_hash
from ludora.inventory import collect_store_inventory, update_confirmed_store_items
from ludora.item_classification import apply_item_classification
from ludora.models import DiscoveryItemCandidateRecord
from ludora.moonlight_discovery import is_moonlight_store_url, resolve_moonlight_user_agent
from ludora.product_discovery_throttle import ProductDiscoveryRequestThrottle
from ludora.trace import create_item_discovery_trace_logger, create_item_update_trace_logger
from ludora.update_sitemap import UpdateSitemapChecker


RunStatus = Literal["running", "cancelling", "cancelled", "completed", "failed"]
EmbeddingRefreshMode = Literal["missing", "full"]
ItemClassifierCallable = Callable[[DiscoveryItemCandidateRecord], DiscoveryItemCandidateRecord]
ITEM_DISCOVERY_STORE_ERROR_MAX_LENGTH = 500
ITEM_DISCOVERY_BATCH_ERROR_MAX_LENGTH = 4000
ITEM_DISCOVERY_RUN_ERROR_MAX_LENGTH = 2_000


class OperationAlreadyRunning(RuntimeError):
    pass


class OperationNotRunning(RuntimeError):
    pass


@dataclass(frozen=True)
class ItemDiscoveryStoreFailure:
    store_id: int
    store_name: str
    error: str


class ItemDiscoveryBatchError(RuntimeError):
    def __init__(self, failures: list[ItemDiscoveryStoreFailure]) -> None:
        self.failures = tuple(failures)
        summary = "; ".join(
            f"{failure.store_id} ({failure.store_name}): {failure.error}"
            for failure in self.failures
        )
        message = f"Item discovery batch failed for {len(self.failures)} store(s): {summary}"
        if len(message) > ITEM_DISCOVERY_BATCH_ERROR_MAX_LENGTH:
            message = f"{message[:ITEM_DISCOVERY_BATCH_ERROR_MAX_LENGTH - 3]}..."
        super().__init__(message)


@dataclass(frozen=True)
class StoreDiscoveryRunResult:
    searched_queries: int
    candidate_domains: int
    accepted_stores: int

    def to_dict(self) -> dict[str, int]:
        return {
            "searched_queries": self.searched_queries,
            "candidate_domains": self.candidate_domains,
            "accepted_stores": self.accepted_stores,
        }


@dataclass(frozen=True)
class ItemDiscoveryRunResult:
    store_id: int | None
    website_url: str
    item_candidates: int
    new_items: int = 0
    items_discovered: int = 0
    confirmed_boardgames: int = 0
    confirmed_non_boardgames: int = 0
    unconfirmed_boardgames: int = 0
    unconfirmed_non_boardgames: int = 0
    stores_scanned: int = 1

    def to_dict(self) -> dict[str, object]:
        return {
            "store_id": self.store_id,
            "website_url": self.website_url,
            "item_candidates": self.item_candidates,
            "new_items": self.new_items,
            "items_discovered": self.items_discovered,
            "confirmed_boardgames": self.confirmed_boardgames,
            "confirmed_non_boardgames": self.confirmed_non_boardgames,
            "unconfirmed_boardgames": self.unconfirmed_boardgames,
            "unconfirmed_non_boardgames": self.unconfirmed_non_boardgames,
            "stores_scanned": self.stores_scanned,
        }


@dataclass(frozen=True)
class ItemUpdateRunResult:
    updated_items: int

    def to_dict(self) -> dict[str, int]:
        return {
            "updated_items": self.updated_items,
        }


@dataclass(frozen=True)
class ItemEmbeddingRunResult:
    refresh_mode: str
    selected_items: int
    embedded_items: int
    model: str

    def to_dict(self) -> dict[str, object]:
        return {
            "refresh_mode": self.refresh_mode,
            "selected_items": self.selected_items,
            "embedded_items": self.embedded_items,
            "model": self.model,
        }


@dataclass
class StoreDiscoveryRun:
    id: str
    status: RunStatus
    started_at: datetime
    run_type: str = "store_discovery"
    completed_at: datetime | None = None
    result: StoreDiscoveryRunResult | ItemDiscoveryRunResult | ItemUpdateRunResult | ItemEmbeddingRunResult | None = None
    error: str | None = None
    cancellation_token: CancellationToken | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "type": self.run_type,
            "status": self.status,
            "started_at": _format_datetime(self.started_at),
            "completed_at": _format_datetime(self.completed_at) if self.completed_at else None,
            "result": self.result.to_dict() if self.result else None,
            "error": self.error,
        }


def run_store_discovery(
    *,
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
) -> StoreDiscoveryRunResult:
    current_env = env if env is not None else os.environ
    api_key = resolve_brave_api_key(None, env=current_env, dotenv_path=env_file)
    if not api_key:
        raise RuntimeError("Missing Brave API key")

    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")

    connection = connect_database(database_url)
    try:
        repository = DiscoveryRepository(connection)
        collect_kwargs = {}
        if cancellation_token is not None:
            collect_kwargs["cancellation_token"] = cancellation_token
        summary = collect_stores(
            api_key=api_key,
            query_scope="expanded",
            max_queries=None,
            count=20,
            pages=1,
            request_delay=1.1,
            website_delay=0.3,
            max_enrichment_pages=3,
            include_low_confidence=False,
            verbose=False,
            discovery_repository=repository,
            export_files=False,
            **collect_kwargs,
        )
        return StoreDiscoveryRunResult(
            searched_queries=summary.searched_queries,
            candidate_domains=summary.candidate_domains,
            accepted_stores=len(summary.records),
        )
    finally:
        connection.close()


def run_item_discovery(
    *,
    store_id: int,
    website_url: str,
    platform: str = "",
    store_name: str = "",
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
    run_id: str | None = None,
    started_at: datetime | None = None,
    product_request_throttle: ProductDiscoveryRequestThrottle | None = None,
    on_accepted: Callable[[], None] | None = None,
) -> ItemDiscoveryRunResult:
    current_env = env if env is not None else os.environ
    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")

    coordinator_connection = connect_database(database_url)
    try:
        coordinator_connection.autocommit = True
        coordinator_repository = DiscoveryRepository(coordinator_connection)
        if not coordinator_repository.try_acquire_item_discovery_coordinator_lock():
            raise OperationAlreadyRunning("Item discovery is already running")
        if on_accepted is not None:
            on_accepted()
        return _run_item_discovery_for_store(
            database_url=database_url,
            current_env=current_env,
            store_id=store_id,
            website_url=website_url,
            platform=platform,
            store_name=store_name,
            env_file=env_file,
            cancellation_token=cancellation_token,
            run_id=run_id,
            started_at=started_at,
            product_request_throttle=product_request_throttle,
        )
    finally:
        coordinator_connection.close()


def _run_item_discovery_for_store(
    *,
    database_url: str,
    current_env: Mapping[str, str],
    store_id: int,
    website_url: str,
    platform: str = "",
    store_name: str = "",
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
    run_id: str | None = None,
    started_at: datetime | None = None,
    product_request_throttle: ProductDiscoveryRequestThrottle | None = None,
    on_discovery_url_checked: Callable[[], None] | None = None,
) -> ItemDiscoveryRunResult:
    connection = connect_database(database_url)
    resolved_run_id = run_id or str(uuid.uuid4())
    resolved_started_at = started_at or _utc_now()
    trace_logger = create_item_discovery_trace_logger(connection, resolved_run_id)
    resolved_product_request_throttle = (
        product_request_throttle
        if product_request_throttle is not None
        else ProductDiscoveryRequestThrottle()
    )

    def before_product_request(source_url: str) -> None:
        resolved_product_request_throttle.wait_before_request(
            cancellation_token,
            on_wait=lambda wait: trace_logger.log(
                "item_discovery.product_fetch.throttle_wait",
                delay_seconds=wait.delay_seconds,
                platform=platform.strip().casefold(),
                source_url=source_url,
                store_id=store_id,
                store_name=store_name,
            ),
        )

    trace_logger.log(
        "item_discovery.run.start",
        platform=platform,
        store_id=store_id,
        store_name=store_name,
        website_url=website_url,
    )
    tracking_repository: _StoreItemDiscoveryTrackingRepository | None = None
    try:
        repository = DiscoveryRepository(connection)
        repository.start_store_item_discovery_log(
            run_id=resolved_run_id,
            store_id=store_id,
            website_url=website_url,
            started_at=resolved_started_at,
        )
        try:
            browser_sitemap_fetch_enabled = resolve_browser_fetch_enabled(env=current_env, dotenv_path=env_file)
            admin_api_url = resolve_admin_api_url(env=current_env, dotenv_path=env_file)
            internal_api_token = resolve_internal_api_token(env=current_env, dotenv_path=env_file)
            web_bot_auth_enabled = resolve_web_bot_auth_enabled(env=current_env, dotenv_path=env_file)
            web_bot_auth_headers_provider = (
                AdminWebBotAuthHeadersProvider(
                    admin_api_url,
                    internal_api_token=internal_api_token,
                ).headers_for
                if web_bot_auth_enabled
                else None
            )
            item_classifier = _resolve_item_classifier(current_env, env_file, cancellation_token=cancellation_token)
            trace_logger.log(
                "item_discovery.config.resolved",
                admin_api_url=admin_api_url,
                browser_sitemap_fetch_enabled=browser_sitemap_fetch_enabled,
                has_internal_api_token=bool(internal_api_token),
                item_classifier=getattr(item_classifier, "__qualname__", type(item_classifier).__name__),
                platform=platform,
                store_id=store_id,
                web_bot_auth_enabled=web_bot_auth_enabled,
            )
            tracking_repository = _StoreItemDiscoveryTrackingRepository(
                repository, resolved_run_id, on_discovery_url_checked=on_discovery_url_checked,
            )
            admin_item_matcher = AdminItemMatcher(
                admin_api_url,
                repository,
                internal_api_token=internal_api_token,
                trace_logger=trace_logger,
                retry_transient_failures=True,
                cancellation_token=cancellation_token,
            )
            item_processor = _StoreItemDiscoveryTrackingProcessor(admin_item_matcher, tracking_repository)
            normalized_platform = platform.strip().casefold()
            item_title_extractor = (
                AdminAmazonTitleExtractor(
                    admin_api_url,
                    internal_api_token=internal_api_token,
                    retry_timeouts=True,
                    cancellation_token=cancellation_token,
                ).extract_title
                if normalized_platform in {"amazon", "amazon_brand"}
                else None
            )
            collect_kwargs = {}
            if cancellation_token is not None:
                collect_kwargs["cancellation_token"] = cancellation_token
            if normalized_platform == "amazon":
                collect_kwargs["item_discovery_url"] = repository.get_store_item_discovery_url(store_id)
            if normalized_platform not in {"shopify", ml_affiliate.PLATFORM} and is_moonlight_store_url(website_url):
                collect_kwargs["moonlight_user_agent"] = resolve_moonlight_user_agent(
                    env=current_env, dotenv_path=env_file,
                )
            raise_if_cancelled(cancellation_token)
            # Startup and cleanup watchdogs need a single URL. Per-page events use
            # the actual navigation URL and the crawler still receives every list.
            scope_url = (ml_affiliate.list_urls(website_url)[0]
                         if normalized_platform == ml_affiliate.PLATFORM else website_url)
            with discovery_browser_scope(resolved_run_id, store_id, scope_url):
                records = collect_store_inventory(
                    website_url,
                    store_id,
                    tracking_repository,
                    platform=platform,
                    store_name=store_name,
                    browser_sitemap_fetch_enabled=browser_sitemap_fetch_enabled,
                    item_classifier=item_classifier,
                    item_processor=item_processor,
                    item_title_extractor=item_title_extractor,
                    request_headers_provider=web_bot_auth_headers_provider,
                    trace_logger=trace_logger,
                    before_product_request=before_product_request,
                    **collect_kwargs,
                )
            raise_if_cancelled(cancellation_token)
        except OperationCancelled as exc:
            statistics = _item_discovery_statistics(tracking_repository)
            trace_logger.log(
                "item_discovery.run.cancelled",
                error=str(exc),
                store_id=store_id,
                **statistics,
            )
            repository.complete_store_item_discovery_log(
                run_id=resolved_run_id,
                status="cancelled",
                completed_at=_utc_now(),
                error=str(exc),
                **statistics,
            )
            raise
        except Exception as exc:
            statistics = _item_discovery_statistics(tracking_repository)
            bounded_error = _bounded_item_discovery_run_error(exc)
            trace_logger.log(
                "item_discovery.run.failed",
                error=bounded_error,
                error_type=type(exc).__name__,
                store_id=store_id,
                **statistics,
            )
            repository.complete_store_item_discovery_log(
                run_id=resolved_run_id,
                status="failed",
                completed_at=_utc_now(),
                error=bounded_error,
                **statistics,
            )
            raise

        statistics = _item_discovery_statistics(tracking_repository)
        trace_logger.log(
            "item_discovery.run.completed",
            item_candidates=len(records),
            store_id=store_id,
            **statistics,
        )
        repository.complete_store_item_discovery_log(
            run_id=resolved_run_id,
            status="completed",
            completed_at=_utc_now(),
            error="",
            **statistics,
        )
        return ItemDiscoveryRunResult(
            store_id=store_id,
            website_url=website_url,
            item_candidates=len(records),
            **statistics,
        )
    finally:
        connection.close()


class _StoreItemDiscoveryTrackingRepository:
    _CLASSIFICATION_FIELDS = (
        "confirmed_boardgames",
        "confirmed_non_boardgames",
        "unconfirmed_boardgames",
        "unconfirmed_non_boardgames",
    )

    def __init__(
        self,
        repository: DiscoveryRepository,
        run_id: str,
        *,
        on_discovery_url_checked: Callable[[], None] | None = None,
    ) -> None:
        self.repository = repository
        self.run_id = run_id
        self.on_discovery_url_checked = on_discovery_url_checked
        self.new_items = 0
        self.items_discovered = 0
        self.confirmed_boardgames = 0
        self.confirmed_non_boardgames = 0
        self.unconfirmed_boardgames = 0
        self.unconfirmed_non_boardgames = 0

    def discovery_url_exists(self, store_id: int | None, source_url: str, *, completed_only: bool = False) -> bool:
        options = {"completed_only": True} if completed_only else {}
        exists = self.repository.discovery_url_exists(store_id, source_url, **options)
        if self.on_discovery_url_checked is not None:
            self.on_discovery_url_checked()
        return exists

    def reconcile_url_skus(
        self, variants: list[DiscoveryItemCandidateRecord], **kwargs,
    ) -> tuple[list[DiscoveryItemCandidateRecord], DiscoveryItemCandidateRecord | None]:
        try:
            return self.repository.reconcile_url_skus(variants, **kwargs)
        finally:
            if self.on_discovery_url_checked is not None:
                self.on_discovery_url_checked()

    def upsert_item_candidate(self, record: DiscoveryItemCandidateRecord) -> object | None:
        result = self.repository.upsert_item_candidate(record)
        return self._track_upsert(record, result)

    def prepare_discovery_pair(self, record: DiscoveryItemCandidateRecord) -> object | None:
        result = self.repository.prepare_discovery_pair(record)
        return self._track_upsert(record, result)

    def _track_upsert(self, record: DiscoveryItemCandidateRecord, result: object | None) -> object | None:
        if getattr(result, "created", False):
            self.new_items += 1
        self.items_discovered += 1
        self._change_classification_count(_classification_counter_name(record), 1)
        self._persist()
        return result

    def update_classification(
        self,
        previous_classification: tuple[bool, bool],
        record: DiscoveryItemCandidateRecord,
    ) -> None:
        current_classification = (record.is_boardgame, record.is_boardgame_confirmed)
        if previous_classification == current_classification:
            return
        self._change_classification_count(_classification_counter_name(previous_classification), -1)
        self._change_classification_count(_classification_counter_name(current_classification), 1)
        self._persist()

    def statistics(self) -> dict[str, int]:
        return {
            "new_items": self.new_items,
            "items_discovered": self.items_discovered,
            "confirmed_boardgames": self.confirmed_boardgames,
            "confirmed_non_boardgames": self.confirmed_non_boardgames,
            "unconfirmed_boardgames": self.unconfirmed_boardgames,
            "unconfirmed_non_boardgames": self.unconfirmed_non_boardgames,
        }

    def _change_classification_count(self, field_name: str, change: int) -> None:
        if field_name not in self._CLASSIFICATION_FIELDS:
            raise ValueError(f"Unknown discovery classification counter: {field_name}")
        setattr(self, field_name, getattr(self, field_name) + change)

    def _persist(self) -> None:
        self.repository.update_store_item_discovery_progress(run_id=self.run_id, **self.statistics())

    def __getattr__(self, name: str) -> object:
        return getattr(self.repository, name)


class _StoreItemDiscoveryTrackingProcessor:
    def __init__(
        self,
        processor: AdminItemMatcher,
        tracking_repository: _StoreItemDiscoveryTrackingRepository,
    ) -> None:
        self.processor = processor
        self.tracking_repository = tracking_repository

    def process_candidate(self, candidate_id: int, record: DiscoveryItemCandidateRecord) -> None:
        previous_classification = (record.is_boardgame, record.is_boardgame_confirmed)
        try:
            self.processor.process_candidate(candidate_id, record)
        finally:
            self.tracking_repository.update_classification(previous_classification, record)


def _classification_counter_name(record: DiscoveryItemCandidateRecord | tuple[bool, bool]) -> str:
    if isinstance(record, tuple):
        is_boardgame, is_confirmed = record
    else:
        is_boardgame = record.is_boardgame
        is_confirmed = record.is_boardgame_confirmed
    if is_boardgame:
        return "confirmed_boardgames" if is_confirmed else "unconfirmed_boardgames"
    return "confirmed_non_boardgames" if is_confirmed else "unconfirmed_non_boardgames"


def _item_discovery_statistics(repository: _StoreItemDiscoveryTrackingRepository | None) -> dict[str, int]:
    if repository is not None:
        return repository.statistics()
    return {
        "new_items": 0,
        "items_discovered": 0,
        "confirmed_boardgames": 0,
        "confirmed_non_boardgames": 0,
        "unconfirmed_boardgames": 0,
        "unconfirmed_non_boardgames": 0,
    }


def run_item_discovery_batch(
    *,
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
    run_id: str | None = None,
    store_ids: list[int] | None = None,
    product_request_throttle: ProductDiscoveryRequestThrottle | None = None,
    on_accepted: Callable[[], None] | None = None,
    supervise_store_children: bool = True,
) -> ItemDiscoveryRunResult:
    current_env = env if env is not None else os.environ
    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")

    coordinator_connection = connect_database(database_url)
    try:
        coordinator_connection.autocommit = True
        coordinator_repository = DiscoveryRepository(coordinator_connection)
        if not coordinator_repository.try_acquire_item_discovery_coordinator_lock():
            raise OperationAlreadyRunning("Item discovery is already running")
        if on_accepted is not None:
            on_accepted()

        listing_connection = connect_database(database_url)
        try:
            listing_repository = DiscoveryRepository(listing_connection)
            stores = listing_repository.list_store_item_discovery_sources(store_ids=store_ids)
        finally:
            listing_connection.close()

        if store_ids and len(stores) != len(set(store_ids)):
            raise RuntimeError("One or more selected stores were not found")

        resolved_run_id = run_id or str(uuid.uuid4())
        resolved_product_request_throttle = (
            product_request_throttle
            if product_request_throttle is not None
            else ProductDiscoveryRequestThrottle()
        )
        item_candidates = 0
        new_items = 0
        items_discovered = 0
        confirmed_boardgames = 0
        confirmed_non_boardgames = 0
        unconfirmed_boardgames = 0
        unconfirmed_non_boardgames = 0
        stores_scanned = 0
        failures: list[ItemDiscoveryStoreFailure] = []
        supervised_batch = supervise_store_children
        if supervised_batch:
            from ludora.store_discovery_supervisor import (
                StoreChildCleanupFailed,
                StoreChildFailed,
                run_store_in_child,
            )
        for store in stores:
            raise_if_cancelled(cancellation_token)
            try:
                runner = run_store_in_child if supervised_batch else _run_item_discovery_for_store
                runner_kwargs = dict(
                    database_url=database_url,
                    current_env=current_env,
                    store_id=store.store_id,
                    website_url=store.website_url,
                    platform=store.platform,
                    store_name=store.store_name,
                    env_file=env_file,
                    cancellation_token=cancellation_token,
                    run_id=f"{resolved_run_id}:{store.store_id}",
                    product_request_throttle=resolved_product_request_throttle,
                )
                if supervised_batch:
                    runner_kwargs["store_stall_seconds"] = float(
                        current_env.get("LUDORA_DISCOVERY_STORE_STALL_SECONDS", "900")
                    )
                result = runner(**runner_kwargs)
            except OperationCancelled:
                if supervised_batch:
                    _finalize_exited_store_child(
                        database_url=database_url,
                        run_id=f"{resolved_run_id}:{store.store_id}",
                        store_id=store.store_id,
                        website_url=store.website_url,
                        status="cancelled",
                        error="Discovery operation cancelled",
                    )
                raise
            except Exception as exc:
                if supervised_batch and isinstance(exc, StoreChildCleanupFailed):
                    raise
                if supervised_batch:
                    _finalize_exited_store_child(
                        database_url=database_url,
                        run_id=f"{resolved_run_id}:{store.store_id}",
                        store_id=store.store_id,
                        website_url=store.website_url,
                        status="failed",
                        error=str(exc),
                    )
                failures.append(
                    ItemDiscoveryStoreFailure(
                        store_id=store.store_id,
                        store_name=store.store_name.strip() or f"Store {store.store_id}",
                        error=(str(exc).strip() or type(exc).__name__)[:ITEM_DISCOVERY_STORE_ERROR_MAX_LENGTH],
                    )
                )
                continue
            item_candidates += result.item_candidates
            new_items += result.new_items
            items_discovered += result.items_discovered
            confirmed_boardgames += result.confirmed_boardgames
            confirmed_non_boardgames += result.confirmed_non_boardgames
            unconfirmed_boardgames += result.unconfirmed_boardgames
            unconfirmed_non_boardgames += result.unconfirmed_non_boardgames
            stores_scanned += 1

        if failures:
            batch_error = ItemDiscoveryBatchError(failures)
            _log_item_discovery_batch_failure(
                database_url=database_url,
                run_id=resolved_run_id,
                failures=failures,
                stores_attempted=len(stores),
            )
            raise batch_error

        return ItemDiscoveryRunResult(
            store_id=None,
            website_url="",
            item_candidates=item_candidates,
            new_items=new_items,
            items_discovered=items_discovered,
            confirmed_boardgames=confirmed_boardgames,
            confirmed_non_boardgames=confirmed_non_boardgames,
            unconfirmed_boardgames=unconfirmed_boardgames,
            unconfirmed_non_boardgames=unconfirmed_non_boardgames,
            stores_scanned=stores_scanned,
        )
    finally:
        coordinator_connection.close()


def _finalize_exited_store_child(*, database_url: str, run_id: str, store_id: int,
                                 website_url: str, status: str, error: str) -> None:
    connection = connect_database(database_url)
    try:
        repository = DiscoveryRepository(connection)
        if repository.finalize_store_item_discovery_after_child_exit(
            run_id=run_id, store_id=store_id, website_url=website_url,
            completed_at=_utc_now(), status=status,
            error=error[:ITEM_DISCOVERY_RUN_ERROR_MAX_LENGTH],
        ):
            trace = create_item_discovery_trace_logger(connection, run_id)
            trace.log(f"item_discovery.run.{status}", error=error[:ITEM_DISCOVERY_RUN_ERROR_MAX_LENGTH],
                      error_type="StoreChildFailed" if status == "failed" else "OperationCancelled", store_id=store_id,
                      recovered_by_batch_coordinator=True)
    finally:
        connection.close()


def _log_item_discovery_batch_failure(
    *,
    database_url: str,
    run_id: str,
    failures: list[ItemDiscoveryStoreFailure],
    stores_attempted: int,
) -> None:
    connection = None
    try:
        connection = connect_database(database_url)
        batch_trace = create_item_discovery_trace_logger(connection, run_id)
        batch_trace.log(
            "item_discovery.batch.failed",
            failed_store_count=len(failures),
            failed_stores=[
                {"store_id": failure.store_id, "store_name": failure.store_name, "error": failure.error}
                for failure in failures
            ],
            stores_attempted=stores_attempted,
        )
    except Exception:
        pass
    finally:
        if connection is not None:
            try:
                connection.close()
            except Exception:
                pass


def _resolve_item_classifier(
    current_env: Mapping[str, str],
    env_file: str,
    *,
    cancellation_token: CancellationToken | None = None,
    for_update_redirect: bool = False,
) -> ItemClassifierCallable:
    if not resolve_ai_classifier_enabled(env=current_env, dotenv_path=env_file):
        return apply_item_classification

    model = resolve_classifier_model(env=current_env, dotenv_path=env_file)
    base_url = resolve_codex_api_base_url(env=current_env, dotenv_path=env_file)
    if for_update_redirect:
        return CodexApiItemClassifier(
            model=model, base_url=base_url, timeout_seconds=150, retry_timeouts=False,
        ).apply_item_classification

    return CodexApiItemClassifier(
        model=model, base_url=base_url, cancellation_token=cancellation_token,
    ).apply_item_classification


def create_item_update_redirect_handler(repository, *, current_env=None, env_file=".env"):
    """Reuse discovery for redirects and new SKUs found by either updater."""
    classifier = None
    env = current_env if current_env is not None else os.environ

    def classify(record):
        nonlocal classifier
        if classifier is None:
            classifier = _resolve_item_classifier(env, env_file, for_update_redirect=True)
        return classifier(record)

    def handle(existing_record, fetched, *, trace_logger=None, cancellation_token=None, lease_token=None,
               job_id=None, run_id="", **redirect_options):
        from ludora.product_crawler import SkuPage, prepare_item_update_redirect, prepare_sku_update

        processor = AdminItemMatcher(
            resolve_admin_api_url(env=env, dotenv_path=env_file), repository,
            internal_api_token=resolve_internal_api_token(env=env, dotenv_path=env_file),
            trace_logger=trace_logger, cancellation_token=cancellation_token)
        if isinstance(fetched, SkuPage):
            prepare = prepare_sku_update
            redirect_options = {}
        else:
            prepare = prepare_item_update_redirect
        return prepare(
            existing_record, fetched, repository, item_classifier=classify,
            item_processor=processor, trace_logger=trace_logger, cancellation_token=cancellation_token,
            lease_token=lease_token, job_id=job_id, run_id=run_id, **redirect_options)

    return handle


def run_item_update(
    *,
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
    run_id: str | None = None,
    store_ids: list[int] | None = None,
) -> ItemUpdateRunResult:
    current_env = env if env is not None else os.environ
    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")
    browser_fetch_enabled = resolve_browser_fetch_enabled(env=current_env, dotenv_path=env_file)
    admin_api_url = resolve_admin_api_url(env=current_env, dotenv_path=env_file)
    internal_api_token = resolve_internal_api_token(env=current_env, dotenv_path=env_file)
    web_bot_auth_enabled = resolve_web_bot_auth_enabled(env=current_env, dotenv_path=env_file)
    web_bot_auth_headers_provider = (
        AdminWebBotAuthHeadersProvider(
            admin_api_url,
            internal_api_token=internal_api_token,
        ).headers_for
        if web_bot_auth_enabled
        else None
    )
    item_title_extractor = AdminAmazonTitleExtractor(
        admin_api_url,
        internal_api_token=internal_api_token,
    ).extract_title

    connection = connect_database(database_url)
    trace_connection = None
    resolved_run_id = run_id or str(uuid.uuid4())
    job_store_id = store_ids[0] if store_ids is not None and len(store_ids) == 1 else None
    try:
        repository = DiscoveryRepository(connection)
        if not repository.try_acquire_store_item_update_coordinator_lock():
            raise RuntimeError("The continuous store item update worker is active")
        job_id = repository.start_store_item_update_log(run_id=resolved_run_id, store_id=job_store_id)
        try:
            trace_connection = connect_database(database_url)
        except Exception:
            # Trace writes are best-effort and can safely share the primary connection
            # when a dedicated trace connection cannot be opened.
            trace_connection = connection
        trace_logger = create_item_update_trace_logger(trace_connection, resolved_run_id, job_id)
        trace_logger.log(
            "item_update.run.started",
            browser_fetch_enabled=browser_fetch_enabled,
            job_id=job_id,
            message="Store item update started",
            selected_store_ids=store_ids or [],
            web_bot_auth_enabled=web_bot_auth_enabled,
        )
        update_kwargs = {}
        if cancellation_token is not None:
            update_kwargs["cancellation_token"] = cancellation_token
        try:
            records = update_confirmed_store_items(
                repository,
                browser_fetch_enabled=browser_fetch_enabled,
                job_id=job_id,
                run_id=resolved_run_id,
                store_ids=store_ids,
                item_title_extractor=item_title_extractor,
                request_headers_provider=web_bot_auth_headers_provider,
                trace_logger=trace_logger,
                redirect_handler=create_item_update_redirect_handler(
                    repository, current_env=current_env, env_file=env_file),
                sitemap_checker=UpdateSitemapChecker.from_environment(current_env, env_file),
                **update_kwargs,
            )
        except OperationCancelled as exc:
            trace_logger.log(
                "item_update.run.cancelled",
                error=str(exc),
                error_type=type(exc).__name__,
                job_id=job_id,
                message="Store item update was cancelled",
            )
            repository.complete_store_item_update_log(
                job_id=job_id,
                status="cancelled",
                completed_at=_utc_now(),
                error="",
            )
            raise
        except Exception as exc:
            trace_logger.log(
                "item_update.run.failed",
                error=str(exc),
                error_type=type(exc).__name__,
                job_id=job_id,
                message=f"Store item update failed: {exc}",
            )
            repository.complete_store_item_update_log(
                job_id=job_id,
                status="failed",
                completed_at=_utc_now(),
                error=str(exc),
            )
            raise
        trace_logger.log(
            "item_update.run.completed",
            job_id=job_id,
            message=(
                f"Store item update completed after scanning {len(records)} items; "
                f"{getattr(records, 'updated_items', len(records))} items changed"
            ),
            scanned_items=len(records),
            updated_items=getattr(records, "updated_items", len(records)),
        )
        repository.complete_store_item_update_log(
            job_id=job_id,
            status="completed",
            completed_at=_utc_now(),
            scanned_items=len(records),
            updated_items=getattr(records, "updated_items", len(records)),
            error="",
        )
        return ItemUpdateRunResult(updated_items=getattr(records, "updated_items", len(records)))
    finally:
        if trace_connection is not None and trace_connection is not connection:
            trace_connection.close()
        connection.close()


def run_item_embeddings(
    *,
    refresh_mode: EmbeddingRefreshMode = "missing",
    env: Mapping[str, str] | None = None,
    env_file: str = ".env",
    cancellation_token: CancellationToken | None = None,
) -> ItemEmbeddingRunResult:
    current_env = env if env is not None else os.environ
    database_url = resolve_database_url(None, env=current_env, dotenv_path=env_file)
    if not database_url:
        raise RuntimeError("Missing database URL")
    openai_api_key = resolve_openai_api_key(env=current_env, dotenv_path=env_file)
    if not openai_api_key:
        raise RuntimeError("Missing OpenAI API key")
    embedding_model = resolve_embedding_model(env=current_env, dotenv_path=env_file)

    connection = connect_database(database_url)
    try:
        repository = DiscoveryRepository(connection)
        client = OpenAIEmbeddingClient(api_key=openai_api_key, model=embedding_model)
        sources = repository.list_item_search_embedding_sources(refresh_mode=refresh_mode)
        embedded_items = 0
        for source in sources:
            raise_if_cancelled(cancellation_token)
            source_text = build_item_embedding_text(source)
            embedding = client.create_embedding(source_text)
            repository.upsert_item_search_embedding(
                item_id=source.item_id,
                embedding=embedding,
                source_text=source_text,
                source_hash=source_text_hash(source_text),
                model=embedding_model,
            )
            embedded_items += 1

        return ItemEmbeddingRunResult(
            refresh_mode=refresh_mode,
            selected_items=len(sources),
            embedded_items=embedded_items,
            model=embedding_model,
        )
    finally:
        connection.close()


class StoreDiscoveryRunManager:
    def __init__(
        self,
        runner: Callable[[], StoreDiscoveryRunResult] | None = None,
        item_runner: Callable[..., ItemDiscoveryRunResult] | None = None,
        item_batch_runner: Callable[..., ItemDiscoveryRunResult] | None = None,
        item_update_runner: Callable[..., ItemUpdateRunResult] | None = None,
        item_embedding_runner: Callable[[EmbeddingRefreshMode], ItemEmbeddingRunResult] | None = None,
        *,
        background: bool = True,
        env_file: str = ".env",
    ) -> None:
        self.runner = (
            _store_runner_with_token(runner)
            if runner is not None
            else (lambda cancellation_token: run_store_discovery(env_file=env_file, cancellation_token=cancellation_token))
        )
        self.item_runner = (
            _item_runner_with_token(item_runner)
            if item_runner is not None
            else (
                lambda store_id, website_url, platform, store_name, cancellation_token, run_id, started_at: run_item_discovery(
                    store_id=store_id,
                    website_url=website_url,
                    platform=platform,
                    store_name=store_name,
                    env_file=env_file,
                    cancellation_token=cancellation_token,
                    run_id=run_id,
                    started_at=started_at,
                )
            )
        )
        self.item_batch_runner = (
            _item_batch_runner_with_token(item_batch_runner)
            if item_batch_runner is not None
            else (
                lambda cancellation_token, run_id, store_ids: run_item_discovery_batch(
                    env_file=env_file,
                    cancellation_token=cancellation_token,
                    run_id=run_id,
                    store_ids=store_ids,
                )
            )
        )
        self.item_update_runner = (
            _update_runner_with_token(item_update_runner)
            if item_update_runner is not None
            else (
                lambda cancellation_token, run_id, store_ids: run_item_update(
                    env_file=env_file,
                    cancellation_token=cancellation_token,
                    run_id=run_id,
                    store_ids=store_ids,
                )
            )
        )
        self.item_embedding_runner = (
            _embedding_runner_with_token(item_embedding_runner)
            if item_embedding_runner is not None
            else (
                lambda refresh_mode, cancellation_token: run_item_embeddings(
                    refresh_mode=refresh_mode,
                    env_file=env_file,
                    cancellation_token=cancellation_token,
                )
            )
        )
        self.background = background
        self.lock = threading.Lock()
        self.runs: dict[str, StoreDiscoveryRun] = {}
        self.latest_run_id: str | None = None
        self.active_run_id: str | None = None

    def start_store_discovery(self) -> StoreDiscoveryRun:
        with self.lock:
            if self.active_run_id:
                raise OperationAlreadyRunning("Store discovery is already running")

            cancellation_token = CancellationToken()
            run = StoreDiscoveryRun(
                id=str(uuid.uuid4()),
                status="running",
                started_at=_utc_now(),
                cancellation_token=cancellation_token,
            )
            self.runs[run.id] = run
            self.latest_run_id = run.id
            self.active_run_id = run.id

        if self.background:
            thread = threading.Thread(target=self._execute_run, args=(run.id,), daemon=True)
            thread.start()
        else:
            self._execute_run(run.id)

        return self.get_run(run.id) or run

    def start_item_discovery(
        self,
        store_id: int,
        website_url: str,
        platform: str = "",
        store_name: str = "",
    ) -> StoreDiscoveryRun:
        with self.lock:
            if self.active_run_id:
                raise OperationAlreadyRunning("Discovery operation is already running")

            cancellation_token = CancellationToken()
            run = StoreDiscoveryRun(
                id=str(uuid.uuid4()),
                status="running",
                started_at=_utc_now(),
                run_type="item_discovery",
                cancellation_token=cancellation_token,
            )
            self.runs[run.id] = run
            self.latest_run_id = run.id
            self.active_run_id = run.id

        if self.background:
            thread = threading.Thread(
                target=self._execute_item_run,
                args=(run.id, store_id, website_url, platform, store_name),
                daemon=True,
            )
            thread.start()
        else:
            self._execute_item_run(run.id, store_id, website_url, platform, store_name)

        return self.get_run(run.id) or run

    def start_item_discovery_batch(self, store_ids: list[int] | None = None) -> StoreDiscoveryRun:
        with self.lock:
            if self.active_run_id:
                raise OperationAlreadyRunning("Discovery operation is already running")

            cancellation_token = CancellationToken()
            run = StoreDiscoveryRun(
                id=str(uuid.uuid4()),
                status="running",
                started_at=_utc_now(),
                run_type="item_discovery",
                cancellation_token=cancellation_token,
            )
            self.runs[run.id] = run
            self.latest_run_id = run.id
            self.active_run_id = run.id

        if self.background:
            thread = threading.Thread(target=self._execute_item_batch_run, args=(run.id, store_ids), daemon=True)
            thread.start()
        else:
            self._execute_item_batch_run(run.id, store_ids)

        return self.get_run(run.id) or run

    def start_item_update(self, store_ids: list[int] | None = None) -> StoreDiscoveryRun:
        with self.lock:
            if self.active_run_id:
                raise OperationAlreadyRunning("Discovery operation is already running")

            cancellation_token = CancellationToken()
            run = StoreDiscoveryRun(
                id=str(uuid.uuid4()),
                status="running",
                started_at=_utc_now(),
                run_type="item_update",
                cancellation_token=cancellation_token,
            )
            self.runs[run.id] = run
            self.latest_run_id = run.id
            self.active_run_id = run.id

        if self.background:
            thread = threading.Thread(target=self._execute_item_update_run, args=(run.id, store_ids), daemon=True)
            thread.start()
        else:
            self._execute_item_update_run(run.id, store_ids)

        return self.get_run(run.id) or run

    def start_item_embeddings(self, refresh_mode: EmbeddingRefreshMode) -> StoreDiscoveryRun:
        with self.lock:
            if self.active_run_id:
                raise OperationAlreadyRunning("Discovery operation is already running")

            cancellation_token = CancellationToken()
            run = StoreDiscoveryRun(
                id=str(uuid.uuid4()),
                status="running",
                started_at=_utc_now(),
                run_type="item_embeddings",
                cancellation_token=cancellation_token,
            )
            self.runs[run.id] = run
            self.latest_run_id = run.id
            self.active_run_id = run.id

        if self.background:
            thread = threading.Thread(target=self._execute_item_embedding_run, args=(run.id, refresh_mode), daemon=True)
            thread.start()
        else:
            self._execute_item_embedding_run(run.id, refresh_mode)

        return self.get_run(run.id) or run

    def get_run(self, run_id: str) -> StoreDiscoveryRun | None:
        with self.lock:
            return self.runs.get(run_id)

    def get_latest_run(self) -> StoreDiscoveryRun | None:
        with self.lock:
            if not self.latest_run_id:
                return None
            return self.runs.get(self.latest_run_id)

    def cancel_run(self, run_id: str) -> StoreDiscoveryRun | None:
        with self.lock:
            run = self.runs.get(run_id)
            if run is None:
                return None
            if self.active_run_id != run_id or run.status not in {"running", "cancelling"}:
                raise OperationNotRunning("Run is not running")
            if run.cancellation_token is not None:
                run.cancellation_token.cancel()
            run.status = "cancelling"
            return run

    def _execute_run(self, run_id: str) -> None:
        try:
            result = self.runner(self._cancellation_token_for(run_id))
        except OperationCancelled:
            self._mark_run_cancelled(run_id)
            return
        except Exception as exc:  # pragma: no cover - message behavior is tested through manager.
            with self.lock:
                run = self.runs[run_id]
                run.status = "failed"
                run.error = str(exc)
                run.completed_at = _utc_now()
                self.active_run_id = None
            return

        with self.lock:
            run = self.runs[run_id]
            if run.status == "cancelling":
                run.status = "cancelled"
                run.result = None
                run.completed_at = _utc_now()
                self.active_run_id = None
                return
            run.status = "completed"
            run.result = result
            run.completed_at = _utc_now()
            self.active_run_id = None

    def _execute_item_run(self, run_id: str, store_id: int, website_url: str, platform: str, store_name: str) -> None:
        try:
            run = self.runs[run_id]
            result = self.item_runner(
                store_id,
                website_url,
                platform,
                store_name,
                self._cancellation_token_for(run_id),
                run_id,
                run.started_at,
            )
        except OperationCancelled:
            self._mark_run_cancelled(run_id)
            return
        except Exception as exc:  # pragma: no cover - message behavior is tested through manager.
            with self.lock:
                run = self.runs[run_id]
                run.status = "failed"
                run.error = str(exc)
                run.completed_at = _utc_now()
                self.active_run_id = None
            return

        with self.lock:
            run = self.runs[run_id]
            if run.status == "cancelling":
                run.status = "cancelled"
                run.result = None
                run.completed_at = _utc_now()
                self.active_run_id = None
                return
            run.status = "completed"
            run.result = result
            run.completed_at = _utc_now()
            self.active_run_id = None

    def _execute_item_batch_run(self, run_id: str, store_ids: list[int] | None) -> None:
        try:
            result = self.item_batch_runner(self._cancellation_token_for(run_id), run_id, store_ids)
        except OperationCancelled:
            self._mark_run_cancelled(run_id)
            return
        except Exception as exc:  # pragma: no cover - message behavior is tested through manager.
            with self.lock:
                run = self.runs[run_id]
                run.status = "failed"
                run.error = str(exc)
                run.completed_at = _utc_now()
                self.active_run_id = None
            return

        with self.lock:
            run = self.runs[run_id]
            if run.status == "cancelling":
                run.status = "cancelled"
                run.result = None
                run.completed_at = _utc_now()
                self.active_run_id = None
                return
            run.status = "completed"
            run.result = result
            run.completed_at = _utc_now()
            self.active_run_id = None

    def _execute_item_update_run(self, run_id: str, store_ids: list[int] | None) -> None:
        try:
            result = self.item_update_runner(self._cancellation_token_for(run_id), run_id, store_ids)
        except OperationCancelled:
            self._mark_run_cancelled(run_id)
            return
        except Exception as exc:  # pragma: no cover - message behavior is tested through manager.
            with self.lock:
                run = self.runs[run_id]
                run.status = "failed"
                run.error = str(exc)
                run.completed_at = _utc_now()
                self.active_run_id = None
            return

        with self.lock:
            run = self.runs[run_id]
            if run.status == "cancelling":
                run.status = "cancelled"
                run.result = None
                run.completed_at = _utc_now()
                self.active_run_id = None
                return
            run.status = "completed"
            run.result = result
            run.completed_at = _utc_now()
            self.active_run_id = None

    def _execute_item_embedding_run(self, run_id: str, refresh_mode: EmbeddingRefreshMode) -> None:
        try:
            result = self.item_embedding_runner(refresh_mode, self._cancellation_token_for(run_id))
        except OperationCancelled:
            self._mark_run_cancelled(run_id)
            return
        except Exception as exc:  # pragma: no cover - message behavior is tested through manager.
            with self.lock:
                run = self.runs[run_id]
                run.status = "failed"
                run.error = str(exc)
                run.completed_at = _utc_now()
                self.active_run_id = None
            return

        with self.lock:
            run = self.runs[run_id]
            if run.status == "cancelling":
                run.status = "cancelled"
                run.result = None
                run.completed_at = _utc_now()
                self.active_run_id = None
                return
            run.status = "completed"
            run.result = result
            run.completed_at = _utc_now()
            self.active_run_id = None

    def _cancellation_token_for(self, run_id: str) -> CancellationToken:
        with self.lock:
            token = self.runs[run_id].cancellation_token
        if token is None:
            raise RuntimeError("Run is missing cancellation token")
        return token

    def _mark_run_cancelled(self, run_id: str) -> None:
        with self.lock:
            run = self.runs[run_id]
            run.status = "cancelled"
            run.result = None
            run.completed_at = _utc_now()
            self.active_run_id = None


def _store_runner_with_token(runner: Callable[..., StoreDiscoveryRunResult]) -> Callable[[CancellationToken], StoreDiscoveryRunResult]:
    if _accepts_cancellation_token(runner, positional_before_token=0):
        return lambda cancellation_token: runner(cancellation_token)
    return lambda cancellation_token: runner()


def _item_runner_with_token(
    runner: Callable[..., ItemDiscoveryRunResult],
) -> Callable[[int, str, str, str, CancellationToken, str, datetime], ItemDiscoveryRunResult]:
    def run(
        store_id: int,
        website_url: str,
        platform: str,
        store_name: str,
        cancellation_token: CancellationToken,
        run_id: str,
        started_at: datetime,
    ) -> ItemDiscoveryRunResult:
        args, kwargs = _item_runner_arguments(
            runner,
            store_id,
            website_url,
            platform,
            store_name,
            cancellation_token,
            run_id,
            started_at,
        )
        return runner(*args, **kwargs)

    return run


def _item_runner_arguments(
    runner: Callable[..., object],
    store_id: int,
    website_url: str,
    platform: str,
    store_name: str,
    cancellation_token: CancellationToken,
    run_id: str,
    started_at: datetime,
) -> tuple[list[object], dict[str, object]]:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return [store_id, website_url, platform, store_name, cancellation_token, run_id, started_at], {}

    parameters = list(signature.parameters.values())
    if any(parameter.kind == inspect.Parameter.VAR_POSITIONAL for parameter in parameters):
        return [store_id, website_url, platform, store_name, cancellation_token, run_id, started_at], {}

    args: list[object] = []
    kwargs: dict[str, object] = {}
    positional_index = 0
    unknown_after_url = 0
    positional_values = [store_id, website_url]
    fallback_values = [platform, store_name, cancellation_token, run_id, started_at]

    for parameter in parameters:
        if parameter.kind in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}:
            if positional_index < len(positional_values):
                args.append(positional_values[positional_index])
                positional_index += 1
            elif parameter.name == "platform":
                args.append(platform)
            elif parameter.name == "store_name":
                args.append(store_name)
            elif parameter.name == "cancellation_token":
                args.append(cancellation_token)
            elif parameter.name == "run_id":
                args.append(run_id)
            elif parameter.name == "started_at":
                args.append(started_at)
            else:
                args.append(fallback_values[min(unknown_after_url, len(fallback_values) - 1)])
                unknown_after_url += 1
        elif parameter.kind == inspect.Parameter.KEYWORD_ONLY:
            if parameter.name == "platform":
                kwargs["platform"] = platform
            elif parameter.name == "store_name":
                kwargs["store_name"] = store_name
            elif parameter.name == "cancellation_token":
                kwargs["cancellation_token"] = cancellation_token
            elif parameter.name == "run_id":
                kwargs["run_id"] = run_id
            elif parameter.name == "started_at":
                kwargs["started_at"] = started_at
        elif parameter.kind == inspect.Parameter.VAR_KEYWORD:
            kwargs.setdefault("platform", platform)
            kwargs.setdefault("store_name", store_name)
            kwargs.setdefault("cancellation_token", cancellation_token)
            kwargs.setdefault("run_id", run_id)
            kwargs.setdefault("started_at", started_at)

    return args, kwargs


def _update_runner_with_token(runner: Callable[..., ItemUpdateRunResult]) -> Callable[[CancellationToken, str, list[int] | None], ItemUpdateRunResult]:
    def run(cancellation_token: CancellationToken, run_id: str, store_ids: list[int] | None) -> ItemUpdateRunResult:
        args, kwargs = _update_runner_arguments(runner, cancellation_token, run_id, store_ids)
        return runner(*args, **kwargs)

    return run


def _item_batch_runner_with_token(
    runner: Callable[..., ItemDiscoveryRunResult],
) -> Callable[[CancellationToken, str, list[int] | None], ItemDiscoveryRunResult]:
    def run(cancellation_token: CancellationToken, run_id: str, store_ids: list[int] | None) -> ItemDiscoveryRunResult:
        args, kwargs = _update_runner_arguments(runner, cancellation_token, run_id, store_ids)
        return runner(*args, **kwargs)

    return run


def _update_runner_arguments(
    runner: Callable[..., object],
    cancellation_token: CancellationToken,
    run_id: str,
    store_ids: list[int] | None,
) -> tuple[list[object], dict[str, object]]:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return [cancellation_token, run_id], {}

    parameters = list(signature.parameters.values())
    if any(parameter.kind == inspect.Parameter.VAR_POSITIONAL for parameter in parameters):
        return [cancellation_token, run_id, store_ids], {}

    args: list[object] = []
    kwargs: dict[str, object] = {}
    fallback_values = [cancellation_token, run_id, store_ids]
    unknown_positional = 0

    for parameter in parameters:
        if parameter.kind in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}:
            if parameter.name == "cancellation_token":
                args.append(cancellation_token)
            elif parameter.name == "run_id":
                args.append(run_id)
            elif parameter.name == "store_ids":
                args.append(store_ids)
            else:
                args.append(fallback_values[min(unknown_positional, len(fallback_values) - 1)])
                unknown_positional += 1
        elif parameter.kind == inspect.Parameter.KEYWORD_ONLY:
            if parameter.name == "cancellation_token":
                kwargs["cancellation_token"] = cancellation_token
            elif parameter.name == "run_id":
                kwargs["run_id"] = run_id
            elif parameter.name == "store_ids":
                kwargs["store_ids"] = store_ids
        elif parameter.kind == inspect.Parameter.VAR_KEYWORD:
            kwargs.setdefault("cancellation_token", cancellation_token)
            kwargs.setdefault("run_id", run_id)
            kwargs.setdefault("store_ids", store_ids)

    return args, kwargs


def _embedding_runner_with_token(
    runner: Callable[..., ItemEmbeddingRunResult],
) -> Callable[[EmbeddingRefreshMode, CancellationToken], ItemEmbeddingRunResult]:
    if _accepts_cancellation_token(runner, positional_before_token=1):
        return lambda refresh_mode, cancellation_token: runner(refresh_mode, cancellation_token)
    return lambda refresh_mode, cancellation_token: runner(refresh_mode)


def _accepts_cancellation_token(runner: Callable[..., object], positional_before_token: int) -> bool:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return False

    parameters = list(signature.parameters.values())
    if any(parameter.kind == inspect.Parameter.VAR_POSITIONAL for parameter in parameters):
        return True
    if any(parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in parameters):
        return True
    if "cancellation_token" in signature.parameters:
        return True

    positional = [
        parameter
        for parameter in parameters
        if parameter.kind in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}
    ]
    return len(positional) > positional_before_token


def _accepts_named_parameter(runner: Callable[..., object], name: str) -> bool:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return False
    return name in signature.parameters


def _accepts_var_keyword(runner: Callable[..., object]) -> bool:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return False
    return any(parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in signature.parameters.values())


def _accepts_platform_positional(runner: Callable[..., object]) -> bool:
    try:
        signature = inspect.signature(runner)
    except (TypeError, ValueError):
        return False
    parameters = list(signature.parameters.values())
    if any(parameter.kind == inspect.Parameter.VAR_POSITIONAL for parameter in parameters):
        return True
    positional = [
        parameter
        for parameter in parameters
        if parameter.kind in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}
    ]
    return len(positional) >= 3 and positional[2].name not in {"cancellation_token", "token"}


def _bounded_item_discovery_run_error(exc: Exception) -> str:
    error = str(exc).strip() or type(exc).__name__
    if len(error) <= ITEM_DISCOVERY_RUN_ERROR_MAX_LENGTH:
        return error
    return f"{error[:ITEM_DISCOVERY_RUN_ERROR_MAX_LENGTH - 3]}..."


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _format_datetime(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")
