from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal, InvalidOperation
from enum import Enum, auto
from typing import Any, Sequence
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from ludora.models import DiscoveryItemCandidateRecord, StoreRecord
from ludora.discovery_pairs import DiscoveryPairState, discovery_url_pair, reconcile_discovery_pairs
from ludora.update_sitemap import SITEMAP_MISSING


def connect_database(database_url: str, *, statement_timeout_ms: int = 30_000):
    import psycopg
    from psycopg.conninfo import conninfo_to_dict

    normalized_url = _normalize_url_sslmode(database_url)
    configured = conninfo_to_dict(normalized_url)
    options = configured.get("options", os.environ.get("PGOPTIONS", ""))
    connect_kwargs = {}
    if "sslmode" not in configured and os.environ.get("PGSSLMODE", "").strip().casefold() == "no-verify":
        connect_kwargs["sslmode"] = "require"
    return psycopg.connect(
        normalized_url,
        connect_timeout=2,
        options=f"{options} -c statement_timeout={statement_timeout_ms}".lstrip(),
        **connect_kwargs,
    )


def _normalize_url_sslmode(database_url: str) -> str:
    parsed = urlparse(database_url)
    query_pairs = parse_qsl(parsed.query, keep_blank_values=True)
    if not query_pairs:
        return database_url

    changed = False
    normalized_pairs: list[tuple[str, str]] = []
    for key, value in query_pairs:
        if key.casefold() == "sslmode" and value.strip().casefold() == "no-verify":
            normalized_pairs.append((key, "require"))
            changed = True
        else:
            normalized_pairs.append((key, value))
    if not changed:
        return database_url
    return urlunparse(parsed._replace(query=urlencode(normalized_pairs)))


@dataclass(frozen=True)
class ItemCandidateUpsertResult:
    candidate_id: int
    listing_status: str
    item_id: int | None
    should_process: bool
    created: bool = False
    changed: bool = False
    activate_if_ready: bool = False


class _ProcessedAtGuard(Enum):
    UNGUARDED = auto()


@dataclass(frozen=True)
class ItemSearchEmbeddingSource:
    item_id: int
    canonical_name: str
    canonical_name_es: str
    description: str
    description_es: str
    min_players: int | None = None
    max_players: int | None = None
    min_minutes: int | None = None
    max_minutes: int | None = None
    complexity: float | None = None
    min_age: int | None = None
    categories: list[str] = field(default_factory=list)
    categories_es: list[str] = field(default_factory=list)
    mechanics: list[str] = field(default_factory=list)
    mechanics_es: list[str] = field(default_factory=list)
    families: list[str] = field(default_factory=list)
    families_es: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class TutorialLinkUpsertResult:
    tutorial_link_id: int
    action: str


@dataclass(frozen=True)
class StoreItemDiscoverySource:
    store_id: int
    store_name: str
    website_url: str
    platform: str


@dataclass(frozen=True)
class ClaimedStoreItemUpdate:
    attempt_id: int
    consecutive_failures: int
    lease_token: str
    platform: str
    record: DiscoveryItemCandidateRecord
    store_consecutive_429s: int
    store_name: str
    canonical_domain: str = ""


STORE_ITEM_PRICE_AVAILABILITY_REFRESH_FIELDS = (
    "original_title",
    "title",
    "image_url",
    "raw_price",
    "price",
    "price_source",
    "currency",
    "availability",
    "availability_source",
)
STORE_ITEM_UPDATE_RATE_LIMITED_PLATFORMS = {"shopify", "woocommerce"}
STORE_ITEM_UPDATE_COORDINATOR_KEY = "ludora:store-item-update-coordinator"
PER_STORE_CURSOR_ADVANCE_LIMIT = 8


class DiscoveryRepository:
    def __init__(self, connection: Any):
        self.connection = connection

    def upsert_store_candidate(self, record: StoreRecord) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into discovery_store_candidates (
                    store_name,
                    canonical_domain,
                    website_url,
                    instagram_url,
                    facebook_url,
                    city,
                    state,
                    country,
                    store_logo,
                    status,
                    confidence,
                    source_queries,
                    evidence,
                    last_seen_at
                )
                values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, now())
                on conflict (canonical_domain) do update set
                    store_name = excluded.store_name,
                    website_url = excluded.website_url,
                    instagram_url = excluded.instagram_url,
                    facebook_url = excluded.facebook_url,
                    city = excluded.city,
                    state = excluded.state,
                    country = excluded.country,
                    store_logo = excluded.store_logo,
                    status = excluded.status,
                    confidence = excluded.confidence,
                    source_queries = excluded.source_queries,
                    evidence = excluded.evidence,
                    last_seen_at = now()
                """,
                (
                    record.store_name,
                    record.canonical_domain,
                    record.website_url,
                    record.instagram_url,
                    record.facebook_url,
                    record.city,
                    record.state,
                    record.country,
                    record.store_logo,
                    record.status,
                    record.confidence,
                    _jsonb_dumps(record.source_queries),
                    _jsonb_dumps(record.evidence),
                ),
            )
        self.connection.commit()

    def start_store_item_discovery_log(
        self,
        *,
        run_id: str,
        store_id: int,
        website_url: str,
        started_at: datetime,
    ) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into job_store_item_discovery_log (
                    run_id,
                    store_id,
                    website_url,
                    status,
                    error,
                    started_at,
                    completed_at,
                    new_items,
                    items_discovered,
                    confirmed_boardgames,
                    confirmed_non_boardgames,
                    unconfirmed_boardgames,
                    unconfirmed_non_boardgames
                )
                values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (run_id, store_id, website_url, "running", "", started_at, None, 0, 0, 0, 0, 0, 0),
            )
        self.connection.commit()

    def update_store_item_discovery_progress(
        self,
        *,
        run_id: str,
        new_items: int,
        items_discovered: int,
        confirmed_boardgames: int,
        confirmed_non_boardgames: int,
        unconfirmed_boardgames: int,
        unconfirmed_non_boardgames: int,
    ) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update job_store_item_discovery_log
                set new_items = %s,
                    items_discovered = %s,
                    confirmed_boardgames = %s,
                    confirmed_non_boardgames = %s,
                    unconfirmed_boardgames = %s,
                    unconfirmed_non_boardgames = %s,
                    updated_at = now()
                where run_id = %s
                """,
                (
                    new_items,
                    items_discovered,
                    confirmed_boardgames,
                    confirmed_non_boardgames,
                    unconfirmed_boardgames,
                    unconfirmed_non_boardgames,
                    run_id,
                ),
            )
        self.connection.commit()

    def complete_store_item_discovery_log(
        self,
        *,
        run_id: str,
        status: str,
        completed_at: datetime,
        new_items: int,
        items_discovered: int,
        confirmed_boardgames: int,
        confirmed_non_boardgames: int,
        unconfirmed_boardgames: int,
        unconfirmed_non_boardgames: int,
        error: str = "",
    ) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update job_store_item_discovery_log
                set status = %s,
                    error = %s,
                    completed_at = %s,
                    new_items = %s,
                    items_discovered = %s,
                    confirmed_boardgames = %s,
                    confirmed_non_boardgames = %s,
                    unconfirmed_boardgames = %s,
                    unconfirmed_non_boardgames = %s,
                    updated_at = now()
                where run_id = %s
                """,
                (
                    status,
                    error,
                    completed_at,
                    new_items,
                    items_discovered,
                    confirmed_boardgames,
                    confirmed_non_boardgames,
                    unconfirmed_boardgames,
                    unconfirmed_non_boardgames,
                    run_id,
                ),
            )
        self.connection.commit()

    def finalize_store_item_discovery_after_child_exit(
        self, *, run_id: str, store_id: int, website_url: str,
        completed_at: datetime, status: str, error: str,
    ) -> bool:
        """Record a reaped child failure without overwriting persisted counters."""
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into job_store_item_discovery_log
                    (run_id, store_id, website_url, status, error, started_at, completed_at)
                values (%s, %s, %s, %s, %s, %s, %s)
                on conflict (run_id) do update
                set status = excluded.status,
                    error = excluded.error,
                    completed_at = excluded.completed_at,
                    updated_at = now()
                where job_store_item_discovery_log.store_id = excluded.store_id
                    and job_store_item_discovery_log.status = 'running'
                returning id
                """,
                (run_id, store_id, website_url, status, error, completed_at, completed_at),
            )
            updated = cursor.fetchone() is not None
        self.connection.commit()
        return updated

    def list_store_item_discovery_sources(self, *, store_ids: list[int] | None = None) -> list[StoreItemDiscoverySource]:
        sql = """
            select
                stores.id,
                stores.name,
                stores.website_url,
                case
                  when trim(coalesce(stores.platform, '')) = ''
                    and exists (
                      select 1
                      from store_items
                      where store_items.store_id = stores.id
                        and store_items.raw_payload::text ilike '%%shopify%%'
                    )
                  then 'shopify'
                  else lower(trim(coalesce(stores.platform, '')))
                end as platform
            from stores
        """
        params: list[int] = []
        if store_ids:
            placeholders = ", ".join(["%s"] * len(store_ids))
            sql += f"\n            where stores.id in ({placeholders})"
            params.extend(store_ids)
        else:
            sql += "\n            where stores.discovery_active = true"
        sql += "\n            order by stores.canonical_domain asc"

        with self.connection.cursor() as cursor:
            cursor.execute(sql, params)
            rows = cursor.fetchall()

        return [
            StoreItemDiscoverySource(
                store_id=int(row[0]),
                store_name=_text(row[1]),
                website_url=_text(row[2]),
                platform=_text(row[3]),
            )
            for row in rows
        ]

    def start_store_item_update_log(self, *, run_id: str, store_id: int | None = None) -> int:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into job_store_item_update_log (
                    run_id,
                    store_id,
                    status,
                    error,
                    completed_at,
                    scanned_items,
                    updated_items
                )
                values (%s, %s, %s, %s, %s, %s, %s)
                returning id
                """,
                (run_id, store_id, "running", "", None, 0, 0),
            )
            row = cursor.fetchone()
        self.connection.commit()
        return int(row[0]) if row else 0

    def complete_store_item_update_log(
        self,
        *,
        job_id: int,
        status: str,
        completed_at: datetime,
        scanned_items: int | None = None,
        updated_items: int | None = None,
        error: str = "",
    ) -> None:
        if (scanned_items is None) != (updated_items is None):
            raise ValueError("scanned_items and updated_items must both be provided or omitted")
        with self.connection.cursor() as cursor:
            if scanned_items is None:
                cursor.execute(
                    """
                    update job_store_item_update_log
                    set status = %s,
                        error = %s,
                        completed_at = %s,
                        updated_at = now()
                    where id = %s
                    """,
                    (status, error, completed_at, job_id),
                )
            else:
                cursor.execute(
                    """
                    update job_store_item_update_log
                    set status = %s,
                        error = %s,
                        completed_at = %s,
                        scanned_items = %s,
                        updated_items = %s,
                        updated_at = now()
                    where id = %s
                    """,
                    (status, error, completed_at, scanned_items, updated_items, job_id),
                )
        self.connection.commit()

    def update_store_item_update_progress(
        self,
        *,
        job_id: int,
        scanned_items: int,
        updated_items: int,
    ) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update job_store_item_update_log
                set scanned_items = %s,
                    updated_items = %s,
                    updated_at = now()
                where id = %s
                """,
                (scanned_items, updated_items, job_id),
            )
        self.connection.commit()

    def try_acquire_store_item_update_coordinator_lock(self) -> bool:
        with self.connection.cursor() as cursor:
            cursor.execute(
                "select pg_try_advisory_lock(hashtext(%s))",
                (STORE_ITEM_UPDATE_COORDINATOR_KEY,),
            )
            row = cursor.fetchone()
        return bool(row and row[0])

    def try_acquire_store_item_update_shared_lock(self) -> bool:
        with self.connection.cursor() as cursor:
            cursor.execute(
                "select pg_try_advisory_lock_shared(hashtext(%s))",
                (STORE_ITEM_UPDATE_COORDINATOR_KEY,),
            )
            row = cursor.fetchone()
        return bool(row and row[0])

    def downgrade_store_item_update_coordinator_lock(self) -> None:
        # Take the shared session lock before releasing the exclusive startup lock.
        if not self.try_acquire_store_item_update_shared_lock():
            raise RuntimeError("Could not acquire the shared store item update coordinator lock")
        with self.connection.cursor() as cursor:
            cursor.execute(
                "select pg_advisory_unlock(hashtext(%s))",
                (STORE_ITEM_UPDATE_COORDINATOR_KEY,),
            )
            row = cursor.fetchone()
        self.connection.commit()
        if not row or not row[0]:
            raise RuntimeError("The store item update coordinator no longer owns its exclusive startup lock")

    def continuous_update_claim_is_owned(self, *, claim: ClaimedStoreItemUpdate, worker_id: str) -> bool:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                select exists (
                    select 1
                    from store_item_update_attempt_log attempt
                    join store_items on store_items.id = attempt.store_item_id
                    where attempt.id = %s
                      and attempt.worker_id = %s
                      and attempt.lease_token = %s::uuid
                      and attempt.status = 'running'
                      and store_items.id = %s
                      and store_items.update_lease_token = attempt.lease_token
                      and store_items.update_lease_expires_at > now()
                )
                """,
                (claim.attempt_id, worker_id, claim.lease_token, claim.record.store_item_id),
            )
            row = cursor.fetchone()
        self.connection.commit()
        return bool(row and row[0])

    def try_acquire_item_discovery_coordinator_lock(self) -> bool:
        with self.connection.cursor() as cursor:
            cursor.execute(
                "select pg_try_advisory_lock(hashtext(%s))",
                ("ludora:item-discovery-coordinator",),
            )
            row = cursor.fetchone()
        return bool(row and row[0])

    def mark_continuous_update_worker_started(
        self,
        *,
        worker_name: str,
        worker_id: str,
        poll_seconds: float,
    ) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into store_item_update_worker_state (
                    worker_name,
                    worker_id,
                    status,
                    poll_seconds,
                    heartbeat_at,
                    started_at,
                    current_store_item_id,
                    last_error,
                    updated_at
                )
                values (%s, %s, 'starting', %s, now(), now(), null, '', now())
                on conflict (worker_name) do update set
                    worker_id = excluded.worker_id,
                    status = excluded.status,
                    poll_seconds = excluded.poll_seconds,
                    heartbeat_at = excluded.heartbeat_at,
                    started_at = excluded.started_at,
                    current_store_item_id = null,
                    last_error = '',
                    updated_at = excluded.updated_at
                """,
                (worker_name, worker_id, poll_seconds),
            )
        self.connection.commit()

    def recover_interrupted_continuous_updates(self) -> None:
        recovery_error = "Continuous update worker restarted before the attempt completed"
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                with interrupted as (
                    update store_item_update_attempt_log
                    set status = 'lease_lost',
                        changed = false,
                        error = %s,
                        completed_at = now(),
                        duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                    where status = 'running'
                    returning store_item_id, lease_token
                )
                update store_items
                set next_update_at = greatest(coalesce(next_update_at, now()), now() + interval '15 minutes'),
                    last_update_attempt_at = clock_timestamp(),
                    update_lease_token = null,
                    update_lease_expires_at = null,
                    consecutive_update_failures = consecutive_update_failures + 1,
                    last_update_error = %s
                from interrupted
                where store_items.id = interrupted.store_item_id
                  and store_items.update_lease_token = interrupted.lease_token
                """,
                (recovery_error, recovery_error),
            )
            cursor.execute(
                """
                update job_store_item_update_log
                set status = 'failed',
                    error = %s,
                    completed_at = now(),
                    updated_at = now()
                where status = 'running'
                  and run_id like 'continuous:%%'
                """,
                (recovery_error,),
            )
        self.connection.commit()

    def heartbeat_continuous_update_worker(
        self,
        *,
        worker_name: str,
        worker_id: str,
        current_store_item_id: int | None,
    ) -> None:
        with self.connection.cursor() as cursor:
            # Slot persistence can hold an item row lock while updating worker history.
            # Skip a locked representative so its FK check cannot block the heartbeat.
            cursor.execute(
                """
                with representative as materialized (
                    select id from store_items where id = %s for key share skip locked
                )
                update store_item_update_worker_state
                set status = %s,
                    heartbeat_at = now(),
                    current_store_item_id = (select id from representative),
                    updated_at = now()
                where worker_name = %s
                  and worker_id = %s
                """,
                (current_store_item_id, "idle" if current_store_item_id is None else "running", worker_name, worker_id),
            )
        self.connection.commit()

    def mark_continuous_update_worker_stopped(self, *, worker_name: str, worker_id: str) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update store_item_update_worker_state
                set status = 'stopped',
                    heartbeat_at = now(),
                    current_store_item_id = null,
                    updated_at = now()
                where worker_name = %s
                  and worker_id = %s
                """,
                (worker_name, worker_id),
            )
        self.connection.commit()

    def claim_due_store_item_update(
        self,
        *,
        worker_name: str,
        worker_id: str,
        lease_token: str,
        lease_seconds: int,
        excluded_store_ids: Sequence[int] = (),
        verified_sitemap_store_ids: Sequence[int] = (),
    ) -> ClaimedStoreItemUpdate | None:
        due_items = """
            select store_items.id, store_items.next_update_at
            from store_items
            join stores on stores.id = store_items.store_id
            where stores.update_active = true
              and store_items.is_boardgame = true
              and store_items.is_boardgame_confirmed = true
              and store_items.item_id is not null
              and store_items.source_url <> ''
              and store_items.listing_status = 'LISTED'
              and store_items.store_active = true
              and {availability}
              and store_items.store_id <> all(%s::bigint[])
              and store_items.next_update_at <= now()
              and (
                store_items.update_lease_token is null
                or store_items.update_lease_expires_at <= now()
              )
              and not exists (
                select 1
                from store_item_update_store_cooldown cooldown
                where cooldown.worker_name = %s
                  and cooldown.store_id = store_items.store_id
                  and cooldown.blocked_until > now()
              )
            order by store_items.next_update_at, store_items.id
            limit 256
        """
        due_window = due_items.format(availability="store_items.availability <> 'unavailable'")
        window_params = (list(excluded_store_ids), worker_name)
        due_params: tuple[object, ...] = window_params
        scheduled_columns = ""
        verified_target = ""
        available_target_filter = ""
        target_params: tuple[object, ...] = ()
        if verified_sitemap_store_ids:
            recovery_window = due_items.format(
                availability="store_items.availability = 'unavailable' and store_items.store_id = any(%s::bigint[])",
            )
            due_window = f"""
                select id from (({due_window}) union all ({recovery_window})) due
                order by next_update_at, id limit 256
            """
            enrolled_store_ids = list(verified_sitemap_store_ids)
            due_params = (*window_params, enrolled_store_ids, *window_params)
            scheduled_columns = """,
                        store_items.availability,
                        store_items.is_boardgame,
                        store_items.is_boardgame_confirmed,
                        store_items.item_id,
                        store_items.source_url,
                        store_items.listing_status,
                        store_items.store_active,
                        store_items.update_lease_token,
                        store_items.update_lease_expires_at
            """
            # An unavailable listing needs its own due slot so it cannot consume
            # another item's slot early or lose its slot to a stale available item.
            verified_target = """
                    select scheduled.id, scheduled.next_update_at
                    from scheduled
                    where scheduled.availability = 'unavailable'
                      and scheduled.is_boardgame = true
                      and scheduled.is_boardgame_confirmed = true
                      and scheduled.item_id is not null
                      and scheduled.source_url <> ''
                      and scheduled.listing_status = 'LISTED'
                      and scheduled.store_active = true
                      and scheduled.store_id = any(%s::bigint[])
                      and scheduled.next_update_at <= now()
                      and (
                        scheduled.update_lease_token is null
                        or scheduled.update_lease_expires_at <= now()
                      )
                    union all
            """
            available_target_filter = "and scheduled.availability <> 'unavailable'"
            target_params = (enrolled_store_ids,)

        with self.connection.cursor() as cursor:
            cursor.execute(
                f"""
                with due_window as materialized (
                    {due_window}
                ), scheduled as (
                    select
                        store_items.id,
                        store_items.store_id,
                        store_items.next_update_at{scheduled_columns}
                    from store_items
                    join due_window on due_window.id = store_items.id
                    order by random()
                    for update of store_items skip locked
                    limit 1
                ), target as (
                    {verified_target}
                    select
                        candidate.id,
                        candidate.next_update_at
                    from scheduled
                    cross join lateral (
                        select
                            store_items.id,
                            store_items.next_update_at
                        from store_items
                        join stores on stores.id = store_items.store_id
                        where store_items.store_id = scheduled.store_id
                          {available_target_filter}
                          and stores.update_active = true
                          and store_items.is_boardgame = true
                          and store_items.is_boardgame_confirmed = true
                          and store_items.item_id is not null
                          and store_items.source_url <> ''
                          and store_items.listing_status = 'LISTED'
                          and store_items.store_active = true
                          and store_items.availability <> 'unavailable'
                          and (
                            store_items.consecutive_update_failures = 0
                            or store_items.next_update_at is null
                            or store_items.next_update_at <= now()
                          )
                          and (
                            store_items.update_lease_token is null
                            or store_items.update_lease_expires_at <= now()
                          )
                        order by store_items.refreshed_date asc, store_items.id asc
                        for update of store_items skip locked
                        limit 1
                    ) candidate
                ), updated as (
                    update store_items
                    set next_update_at = case
                          when scheduled.id = target.id then store_items.next_update_at
                          when store_items.id = target.id then scheduled.next_update_at
                          else target.next_update_at
                        end,
                        update_lease_token = case
                          when store_items.id = target.id then %s::uuid
                          else store_items.update_lease_token
                        end,
                        update_lease_expires_at = case
                          when store_items.id = target.id then now() + make_interval(secs => %s)
                          else store_items.update_lease_expires_at
                        end,
                        last_update_attempt_at = case
                          when store_items.id = target.id then now()
                          else store_items.last_update_attempt_at
                        end
                    from scheduled, target
                    where store_items.id in (scheduled.id, target.id)
                    returning store_items.id, target.id as target_id
                )
                select id
                from updated
                where id = target_id
                """,
                (*due_params, *target_params, lease_token, lease_seconds),
            )
            claimed_row = cursor.fetchone()
            if not claimed_row:
                self.connection.commit()
                return None

            claim = self._record_store_item_update_claim(
                cursor, int(claimed_row[0]), worker_name, worker_id, lease_token,
            )
        if not claim:
            self.connection.rollback()
            return None
        self.connection.commit()
        return claim

    def claim_due_per_store_item_update(
        self,
        *,
        worker_name: str,
        worker_id: str,
        lease_token: str,
        lease_seconds: int,
        excluded_store_ids: Sequence[int] = (),
        verified_sitemap_store_ids: Sequence[int] = (),
    ) -> ClaimedStoreItemUpdate | None:
        claim = None
        try:
            for _ in range(PER_STORE_CURSOR_ADVANCE_LIMIT):
                with self.connection.cursor() as cursor:
                    cursor.execute(
                        """
                        select schedule.store_id, schedule.window_start,
                               now() >= schedule.next_due_at
                                 + (schedule.window_end - schedule.window_start)
                                   / schedule.eligible_item_count::double precision as missed
                        from store_item_update_store_schedules schedule
                        join stores on stores.id = schedule.store_id
                        where stores.update_active = true
                          and schedule.window_start <= now()
                          and schedule.window_end > now()
                          and schedule.next_due_at <= now()
                          and schedule.store_id <> all(%s::bigint[])
                          and not exists (
                            select 1
                            from store_item_update_store_cooldown cooldown
                            where cooldown.worker_name = %s
                              and cooldown.store_id = schedule.store_id
                              and cooldown.blocked_until > now()
                          )
                        order by schedule.next_due_at, schedule.store_id
                        for update of schedule skip locked
                        limit 1
                        """,
                        (list(excluded_store_ids), worker_name),
                    )
                    schedule = cursor.fetchone()
                    if not schedule:
                        self.connection.commit()
                        return None
                    store_id, window_start, missed = schedule
                    candidate = None
                    if not missed:
                        claim_args = (cursor, store_id, window_start, lease_token, lease_seconds)
                        include_recovery = store_id in verified_sitemap_store_ids
                        candidate = self._lease_per_store_update_item(*claim_args, include_recovery=include_recovery)
                        if candidate is None:
                            candidate = self._lease_per_store_update_item(
                                *claim_args, include_recovery=include_recovery, retry=True,
                            )

                    # Even a missed or empty slot advances, so it cannot block the earliest-due store.
                    cursor.execute(
                        """
                        with advanced as (
                            select least(eligible_item_count, greatest(next_slot_index + 1,
                                floor(extract(epoch from (now() - window_start)) * eligible_item_count
                                    / extract(epoch from (window_end - window_start)) - phase)::int + 1
                            )) as slot_index
                            from store_item_update_store_schedules
                            where store_id = %s
                        )
                        update store_item_update_store_schedules schedule
                        set next_slot_index = advanced.slot_index,
                            next_due_at = case
                                when advanced.slot_index < schedule.eligible_item_count
                                then schedule.window_start + (schedule.window_end - schedule.window_start)
                                    * ((advanced.slot_index + schedule.phase) / schedule.eligible_item_count)
                            end
                        from advanced
                        where schedule.store_id = %s
                        """,
                        (store_id, store_id),
                    )
                    if candidate:
                        claim = self._record_store_item_update_claim(
                            cursor, int(candidate[0]), worker_name, worker_id, lease_token,
                        )
                        if not claim:
                            self.connection.rollback()
                            return None
                # Release this store's locks before looking for the next overdue cursor.
                self.connection.commit()
                if claim:
                    return claim
        except Exception:
            self.connection.rollback()
            raise
        return None

    def _lease_per_store_update_item(
        self,
        cursor: Any,
        store_id: int,
        window_start: datetime,
        lease_token: str,
        lease_seconds: int,
        *,
        include_recovery: bool,
        retry: bool = False,
    ) -> tuple[int] | None:
        available = "store_items.availability <> 'unavailable'"
        unavailable = "store_items.availability = 'unavailable'"
        eligible = """
            store_items.store_id = %s
            and store_items.is_boardgame = true
            and store_items.is_boardgame_confirmed = true
            and store_items.item_id is not null
            and store_items.source_url <> ''
            and store_items.listing_status = 'LISTED'
            and store_items.store_active = true
            and (store_items.update_lease_token is null or store_items.update_lease_expires_at <= now())
        """
        first_attempt = """
            (store_items.last_update_attempt_at is null or store_items.last_update_attempt_at < %s)
            and (store_items.consecutive_update_failures = 0
              or store_items.next_update_at is null
              or store_items.next_update_at <= now())
        """
        attempt = """
            store_items.last_update_attempt_at >= %s
            and store_items.consecutive_update_failures > 0
            and store_items.next_update_at <= now()
            and not exists (select 1 from first_attempt_waiting)
        """ if retry else first_attempt

        def oldest_candidate(availability: str) -> str:
            return f"""
                select store_items.id, store_items.refreshed_date
                from store_items
                where {eligible} and {availability} and ({attempt})
                order by store_items.refreshed_date, store_items.id
                for update of store_items skip locked
                limit 1
            """

        params = (store_id, window_start)
        if include_recovery:
            # Separate ordered seeks can each use a partial index. Both locks apply only to this store.
            candidates = f"""
                available as ({oldest_candidate(available)}),
                recovery as ({oldest_candidate(unavailable)}),
                candidate as (
                    select id from (
                        select id, refreshed_date from available
                        union all
                        select id, refreshed_date from recovery
                    ) lockable
                    order by refreshed_date, id
                    limit 1
                )
            """
            params = (*params, store_id, window_start)
        else:
            candidates = f"candidate as ({oldest_candidate(available)})"

        first_waiting = ""
        if retry:
            # A first attempt blocked by a row lock still gets priority over retries.
            scope = "" if include_recovery else f"and {available}"
            first_waiting = f"""
                first_attempt_waiting as (
                    select 1 from store_items
                    where {eligible} and {first_attempt} {scope}
                    limit 1
                ),
            """
            params = (store_id, window_start, *params)

        cursor.execute(
            f"""
            with {first_waiting} {candidates}
            update store_items
            set update_lease_token = %s::uuid,
                update_lease_expires_at = now() + make_interval(secs => %s),
                last_update_attempt_at = now()
            from candidate
            where store_items.id = candidate.id
            returning store_items.id
            """,
            (*params, lease_token, lease_seconds),
        )
        return cursor.fetchone()

    def _record_store_item_update_claim(
        self, cursor: Any, store_item_id: int, worker_name: str, worker_id: str, lease_token: str,
    ) -> ClaimedStoreItemUpdate | None:
        cursor.execute(
            f"""
            select {_item_candidate_select_columns()}
            from store_items
            where id = %s
            """,
            (store_item_id,),
        )
        record_row = cursor.fetchone()
        if not record_row:
            return None
        record = _item_candidate_from_row(record_row)
        cursor.execute(
            """
            select
                coalesce(stores.name, ''),
                coalesce(nullif(lower(trim(stores.platform)), ''), 'unknown'),
                store_items.consecutive_update_failures,
                coalesce(cooldown.consecutive_429s, 0),
                coalesce(stores.canonical_domain, '')
            from store_items
            join stores on stores.id = store_items.store_id
            left join store_item_update_store_cooldown cooldown
              on cooldown.worker_name = %s
             and cooldown.store_id = store_items.store_id
            where store_items.id = %s
            """,
            (worker_name, store_item_id),
        )
        store_row = cursor.fetchone()
        store_name = _text(store_row[0]) if store_row else ""
        platform = _text(store_row[1]).casefold() if store_row else ""
        cursor.execute(
            """
            insert into store_item_update_attempt_log (
                store_item_id,
                store_id,
                worker_id,
                lease_token,
                platform,
                status
            )
            values (%s, %s, %s, %s::uuid, %s, 'running')
            returning id
            """,
            (store_item_id, record.store_id, worker_id, lease_token, platform),
        )
        attempt_row = cursor.fetchone()
        cursor.execute(
            """
            update store_item_update_worker_state
            set last_attempt_at = now(),
                last_error = '',
                updated_at = now()
            where worker_name = %s
              and worker_id = %s
            """,
            (worker_name, worker_id),
        )
        return ClaimedStoreItemUpdate(
            attempt_id=int(attempt_row[0]) if attempt_row else 0,
            consecutive_failures=int(store_row[2]) if store_row else 0,
            lease_token=lease_token,
            platform=platform,
            record=record,
            store_consecutive_429s=int(store_row[3]) if store_row else 0,
            store_name=store_name or f"Store {record.store_id}",
            canonical_domain=_text(store_row[4]) if store_row else "",
        )

    def list_store_item_update_batch_targets(
        self,
        *,
        store_id: int,
        claimed_store_item_id: int,
        limit: int = 100,
        include_unavailable_claim: bool = False,
    ) -> list[tuple[int, str]]:
        """Read uniquely identified eligible targets without leasing or refreshing them.

        Match the continuous worker's oldest-item selection, including its failed
        item backoff. Each target still needs its own normal claim and completion.
        """
        availability = "store_items.availability <> 'unavailable'"
        params = (store_id,)
        if include_unavailable_claim:
            availability = f"({availability} or store_items.id = %s)"
            params += (claimed_store_item_id,)
        with self.connection.cursor() as cursor:
            cursor.execute(
                f"""
                select store_items.id, store_items.source_url
                from store_items
                join stores on stores.id = store_items.store_id
                where store_items.store_id = %s
                  and stores.update_active = true
                  and store_items.is_boardgame = true
                  and store_items.is_boardgame_confirmed = true
                  and store_items.item_id is not null
                  and store_items.source_url <> ''
                  and store_items.listing_status = 'LISTED'
                  and store_items.store_active = true
                  and {availability}
                  and (
                    store_items.consecutive_update_failures = 0
                    or store_items.next_update_at is null
                    or store_items.next_update_at <= now()
                  )
                  and (
                    store_items.id = %s
                    or store_items.update_lease_token is null
                    or store_items.update_lease_expires_at <= now()
                  )
                  and not exists (
                    select 1 from store_items duplicate
                    where duplicate.store_id = store_items.store_id
                      and duplicate.source_url = store_items.source_url
                      and duplicate.id <> store_items.id
                      and duplicate.store_active = true
                      and duplicate.listing_status <> 'REJECTED'
                  )
                order by case when store_items.id = %s then 0 else 1 end,
                         store_items.refreshed_date asc, store_items.id asc
                limit %s
                """,
                (*params, claimed_store_item_id, claimed_store_item_id, min(100, max(1, limit))),
            )
            rows = cursor.fetchall()
        self.connection.commit()
        return [(int(row[0]), _text(row[1])) for row in rows]

    def complete_claimed_store_item_update(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        refreshed_record: DiscoveryItemCandidateRecord,
        *,
        attempt_id: int,
        job_id: int,
        lease_token: str,
        run_id: str,
        worker_id: str,
        worker_name: str,
    ) -> ItemCandidateUpsertResult:
        store_item_id = existing_record.store_item_id or refreshed_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to complete a claimed update")
        refreshed_record.store_item_id = store_item_id
        data = refreshed_record.to_db_dict()
        changes = _item_update_changes(existing_record, refreshed_record)

        with self.connection.cursor() as cursor:
            if lease_token is None or not self._persist_store_item_refresh(
                cursor, data, store_item_id=store_item_id, lease_token=lease_token,
            ):
                self._mark_attempt_lease_lost(cursor, attempt_id, worker_name, worker_id)
                self.connection.commit()
                raise RuntimeError(f"Store item {store_item_id} update lease was lost")
            for field_name, old_value, new_value in changes:
                cursor.execute(
                    """
                    insert into store_item_update_change_log (
                        job_id, run_id, store_item_id, field_name, old_value, new_value
                    )
                    values (%s, %s, %s, %s, %s::jsonb, %s::jsonb)
                    """,
                    (
                        job_id,
                        run_id,
                        store_item_id,
                        field_name,
                        _jsonb_log_value(old_value),
                        _jsonb_log_value(new_value),
                    ),
                )
            cursor.execute(
                """
                update store_item_update_attempt_log
                set status = 'succeeded',
                    changed = %s,
                    completed_at = now(),
                    duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                where id = %s
                """,
                (bool(changes), attempt_id),
            )
            cursor.execute(
                """
                update store_item_update_worker_state
                set last_success_at = now(),
                    last_error = '',
                    updated_at = now()
                where worker_name = %s
                  and worker_id = %s
                """,
                (worker_name, worker_id),
            )
            cursor.execute(
                """
                update store_item_update_store_cooldown
                set blocked_until = null,
                    consecutive_429s = 0,
                    updated_at = now()
                where worker_name = %s
                  and store_id = %s
                """,
                (worker_name, existing_record.store_id),
            )
            cursor.execute(
                """
                update job_store_item_update_log
                set scanned_items = scanned_items + 1,
                    updated_items = updated_items + %s,
                    updated_at = now()
                where id = %s
                """,
                (1 if changes else 0, job_id),
            )
        self.connection.commit()
        return ItemCandidateUpsertResult(
            candidate_id=store_item_id,
            listing_status=refreshed_record.listing_status,
            item_id=refreshed_record.item_id,
            should_process=False,
            changed=bool(changes),
        )

    def deactivate_claimed_store_item_update(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        attempt_id: int,
        job_id: int,
        lease_token: str,
        run_id: str,
        worker_id: str,
        worker_name: str,
        clear_schedule: bool = False,
    ) -> None:
        store_item_id = existing_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to deactivate a claimed update")
        schedule_update = "next_update_at = null," if clear_schedule else ""
        with self.connection.cursor() as cursor:
            cursor.execute(
                f"""
                with previous as (
                    select id, availability from store_items
                    where id = %s and update_lease_token = %s::uuid
                    for update
                )
                update store_items si
                set availability = 'unavailable',
                    availability_source = 'product_page_unavailable',
                    refreshed_date = now(),
                    {schedule_update}
                    update_lease_token = null,
                    update_lease_expires_at = null,
                    consecutive_update_failures = 0,
                    last_update_error = ''
                from previous
                where si.id = previous.id
                returning previous.availability
                """,
                (store_item_id, lease_token),
            )
            previous = cursor.fetchone()
            if previous is None:
                self._mark_attempt_lease_lost(cursor, attempt_id, worker_name, worker_id)
                self.connection.commit()
                raise RuntimeError(f"Store item {store_item_id} update lease was lost")
            changed = previous[0] != "unavailable"
            if changed:
                cursor.execute(
                    """
                    insert into store_item_update_change_log (
                        job_id, run_id, store_item_id, field_name, old_value, new_value
                    )
                    values (%s, %s, %s, 'availability', %s::jsonb, %s::jsonb)
                    """,
                    (job_id, run_id, store_item_id, _jsonb_log_value(previous[0]), _jsonb_log_value("unavailable")),
                )
            cursor.execute(
                """
                update store_item_update_attempt_log
                set status = 'deactivated',
                    changed = %s,
                    completed_at = now(),
                    duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                where id = %s
                """,
                (changed, attempt_id),
            )
            cursor.execute(
                """
                update store_item_update_worker_state
                set last_success_at = now(),
                    last_error = '',
                    updated_at = now()
                where worker_name = %s
                  and worker_id = %s
                """,
                (worker_name, worker_id),
            )
            cursor.execute(
                """
                update job_store_item_update_log
                set scanned_items = scanned_items + 1,
                    updated_items = updated_items + %s,
                    updated_at = now()
                where id = %s
                """,
                (1 if changed else 0, job_id),
            )
        self.connection.commit()
        existing_record.availability = "unavailable"
        existing_record.availability_source = "product_page_unavailable"

    def fail_claimed_store_item_update(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        attempt_id: int,
        error: str,
        http_status: int | None,
        lease_token: str,
        next_update_at: datetime,
        store_blocked_until: datetime | None,
        worker_id: str,
        worker_name: str,
        job_id: int,
        platform: str,
    ) -> None:
        store_item_id = existing_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to fail a claimed update")
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update store_items
                set next_update_at = %s,
                    last_update_attempt_at = clock_timestamp(),
                    update_lease_token = null,
                    update_lease_expires_at = null,
                    consecutive_update_failures = consecutive_update_failures + 1,
                    last_update_error = %s
                where id = %s
                  and update_lease_token = %s::uuid
                returning id
                """,
                (next_update_at, error, store_item_id, lease_token),
            )
            if not cursor.fetchone():
                self._mark_attempt_lease_lost(cursor, attempt_id, worker_name, worker_id)
                self.connection.commit()
                return
            cursor.execute(
                """
                update store_item_update_attempt_log
                set status = 'failed',
                    changed = false,
                    http_status = %s,
                    error = %s,
                    completed_at = now(),
                    duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                where id = %s
                """,
                (http_status, error, attempt_id),
            )
            if (
                platform in STORE_ITEM_UPDATE_RATE_LIMITED_PLATFORMS
                and http_status == 429
                and store_blocked_until is not None
            ):
                cursor.execute(
                    """
                    insert into store_item_update_store_cooldown (
                        worker_name,
                        store_id,
                        blocked_until,
                        consecutive_429s,
                        updated_at
                    )
                    values (%s, %s, %s, 1, now())
                    on conflict (worker_name, store_id) do update set
                        blocked_until = greatest(
                          store_item_update_store_cooldown.blocked_until,
                          excluded.blocked_until
                        ),
                        consecutive_429s = store_item_update_store_cooldown.consecutive_429s + 1,
                        updated_at = now()
                    """,
                    (worker_name, existing_record.store_id, store_blocked_until),
                )
            cursor.execute(
                """
                update store_item_update_worker_state
                set last_failure_at = now(),
                    last_error = %s,
                    updated_at = now()
                where worker_name = %s
                  and worker_id = %s
                """,
                (
                    error,
                    worker_name,
                    worker_id,
                ),
            )
            cursor.execute(
                """
                update job_store_item_update_log
                set scanned_items = scanned_items + 1,
                    updated_at = now()
                where id = %s
                """,
                (job_id,),
            )
        self.connection.commit()

    def _mark_attempt_lease_lost(
        self,
        cursor: Any,
        attempt_id: int,
        worker_name: str,
        worker_id: str,
    ) -> None:
        cursor.execute(
            """
            update store_item_update_attempt_log
            set status = 'lease_lost',
                changed = false,
                error = 'Update lease expired or was replaced before persistence',
                completed_at = now(),
                duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
            where id = %s
            """,
            (attempt_id,),
        )
        cursor.execute(
            """
            update store_item_update_worker_state
            set last_failure_at = now(),
                last_error = 'Update lease expired or was replaced before persistence',
                updated_at = now()
            where worker_name = %s
              and worker_id = %s
            """,
            (worker_name, worker_id),
        )

    def upsert_item_candidate(self, record: DiscoveryItemCandidateRecord) -> ItemCandidateUpsertResult:
        return self._upsert_item_candidate(record, pending_discovery=False)

    def prepare_discovery_pair(self, record: DiscoveryItemCandidateRecord) -> ItemCandidateUpsertResult:
        return self._upsert_item_candidate(record, pending_discovery=True)

    def _upsert_item_candidate(self, record: DiscoveryItemCandidateRecord, *, pending_discovery: bool) -> ItemCandidateUpsertResult:
        data = record.to_db_dict()
        with self.connection.cursor() as cursor:
            self._lock_discovery_pairs(cursor, record.store_id)
            existing = self._find_item_candidate(cursor, record)
            if existing:
                item_id = _optional_int(existing[2])
                data["listing_status"] = str(existing[1])
                data["item_id"] = item_id
                cursor.execute(
                    _update_item_candidate_sql(),
                    (
                        *self._item_candidate_write_params(data),
                        existing[0],
                    ),
                )
                result = ItemCandidateUpsertResult(
                    candidate_id=int(existing[0]),
                    listing_status=str(existing[1]),
                    item_id=item_id,
                    should_process=existing[4] is None or (len(existing) > 5 and bool(existing[5])),
                    created=False,
                    activate_if_ready=pending_discovery and (existing[4] is None or (len(existing) > 5 and bool(existing[5]))),
                )
            else:
                if pending_discovery:
                    data["store_active"] = False
                cursor.execute(_insert_item_candidate_sql(), (*self._item_candidate_write_params(data), data["store_active"]))
                row = cursor.fetchone()
                result = ItemCandidateUpsertResult(
                    candidate_id=int(row[0]) if row else 0,
                    listing_status=str(row[1]) if row else str(data["listing_status"]),
                    item_id=_optional_int(row[2]) if row else _optional_int(data["item_id"]),
                    should_process=True,
                    created=True,
                    activate_if_ready=pending_discovery,
                )
            record.store_item_id = result.candidate_id
            record.processed_at = str(existing[4]) if existing and existing[4] is not None else None
        self.connection.commit()
        return result

    @staticmethod
    def _lock_discovery_pairs(cursor: Any, store_id: int | None) -> None:
        cursor.execute("select pg_advisory_xact_lock(hashtext(%s))", (f"ludora:discovery-pairs:{store_id}",))

    def observe_discovery_pair(self, store_id: int | None, discovered_url: str, target_url: str) -> bool:
        origin, target = discovery_url_pair(discovered_url, target_url)
        with self.connection.cursor() as cursor:
            self._lock_discovery_pairs(cursor, store_id)
            cursor.execute("""
                select id, processed_at, processing_error
                from store_items
                where store_id is not distinct from %s
                  and source_url_origin is not distinct from %s
                  and source_url = %s
                for update
            """, (store_id, origin, target))
            row = cursor.fetchone()
            if row is None or row[1] is None or row[2]:
                self.connection.commit()
                return False
            self._reconcile_discovery_pair(cursor, store_id, origin or target, target, int(row[0]), allow_activation=False)
            cursor.execute("update store_items set last_seen_at = now() where id = %s", (row[0],))
        self.connection.commit()
        return True

    def get_completed_discovery_pair_id(self, store_id: int | None, discovered_url: str, target_url: str) -> int | None:
        """Read pair identity without reconciling visibility during a claimed fetch."""
        origin, target = discovery_url_pair(discovered_url, target_url)
        with self.connection.cursor() as cursor:
            cursor.execute("""
                select id from store_items
                where store_id is not distinct from %s
                  and source_url_origin is not distinct from %s and source_url = %s
                  and processed_at is not null and coalesce(processing_error, '') = ''
            """, (store_id, origin, target))
            row = cursor.fetchone()
        self.connection.commit()
        return int(row[0]) if row is not None else None

    def mark_item_update_redirect_retryable(self, store_id: int | None, candidate_id: int, error: str) -> None:
        """A caught finalization failure must not strand this run's hidden candidate."""
        with self.connection.cursor() as cursor:
            self._lock_discovery_pairs(cursor, store_id)
            cursor.execute("""
                update store_items set processing_error = %s, last_updated = now()
                where id = %s and store_id is not distinct from %s and store_active = false
            """, (f"Redirect finalization failed: {error}", candidate_id, store_id))
        self.connection.commit()

    def complete_item_update_redirect(
        self, existing_record: DiscoveryItemCandidateRecord, candidate_id: int, *,
        target_url: str, activate_if_ready: bool, non_boardgame_success: bool,
        job_id: int | None = None, run_id: str | None = None,
        attempt_id: int | None = None, lease_token: str | None = None,
        worker_name: str | None = None, worker_id: str | None = None,
    ) -> ItemCandidateUpsertResult:
        """Reconcile a completed target and hide history after checking claim ownership.

        Network and matching have finished before this transaction acquires the
        per-store advisory lock and then the item row locks.
        """
        original_id = existing_record.store_item_id
        if original_id is None:
            raise ValueError("store item id is required to finalize a redirect")
        if run_id and job_id is None:
            raise ValueError("job id is required to log update changes")
        claimed = lease_token is not None
        if claimed and (attempt_id is None or job_id is None or not worker_name or not worker_id):
            raise ValueError("claimed redirect requires attempt, job, and worker context")
        origin, target = discovery_url_pair(existing_record.source_url, target_url)
        if origin is None or candidate_id == original_id:
            raise ValueError("redirect requires an independent target pair")
        try:
            with self.connection.cursor() as cursor:
                self._lock_discovery_pairs(cursor, existing_record.store_id)
                cursor.execute("""
                    select store_active from store_items
                    where id = %s and store_id is not distinct from %s
                """ + ("""
                      and update_lease_token = %s::uuid
                      and update_lease_expires_at > clock_timestamp()
                """ if claimed else "") + " for update", (
                    original_id, existing_record.store_id, *((lease_token,) if claimed else ())))
                original = cursor.fetchone()
                if original is None:
                    if claimed:
                        self._mark_attempt_lease_lost(cursor, attempt_id, worker_name, worker_id)
                        self.connection.commit()
                        raise RuntimeError(f"Store item {original_id} update lease was lost")
                    raise RuntimeError(f"Store item {original_id} no longer exists")
                cursor.execute("""
                    select source_url_origin, source_url, processing_error, processed_at, is_boardgame,
                           listing_status, item_id
                    from store_items where id = %s and store_id is not distinct from %s for update
                """, (candidate_id, existing_record.store_id))
                row = cursor.fetchone()
                if row is None or (row[0], row[1]) != (origin, target):
                    raise RuntimeError("Redirect target pair changed before persistence")
                if row[2] and not (non_boardgame_success and not row[4]):
                    raise RuntimeError("Redirect target processing did not complete")
                if row[3] is None and not (non_boardgame_success and not row[4]):
                    raise RuntimeError("Redirect target processing did not complete")
                if non_boardgame_success and not row[4] and (row[2] or row[3] is None):
                    cursor.execute("update store_items set processing_error = '', processed_at = now() where id = %s", (candidate_id,))
                cursor.execute("""
                    update store_items set store_active = false, refreshed_date = now(),
                        last_update_attempt_at = clock_timestamp(), next_update_at = null,
                        update_lease_token = null, update_lease_expires_at = null,
                        consecutive_update_failures = 0, last_update_error = '', last_updated = now()
                    where id = %s
                """, (original_id,))
                visibility_changes = self._reconcile_discovery_pair(
                    cursor, existing_record.store_id, origin, target, candidate_id,
                    allow_activation=activate_if_ready)
                changed = bool(original[0]) or bool(visibility_changes)
                logged_changes = [(original_id, True, False)] if original[0] else []
                logged_changes += [(state.id, not state.store_active, state.store_active)
                                   for state in visibility_changes]
                if job_id is not None and run_id is not None:
                    for row_id, old_value, new_value in logged_changes:
                        cursor.execute("""
                            insert into store_item_update_change_log (
                                job_id, run_id, store_item_id, field_name, old_value, new_value
                            ) values (%s, %s, %s, 'store_active', %s::jsonb, %s::jsonb)
                        """, (job_id, run_id, row_id, _jsonb_log_value(old_value), _jsonb_log_value(new_value)))
                if claimed:
                    cursor.execute("""
                        update store_item_update_attempt_log set status = 'succeeded', changed = %s,
                            completed_at = now(),
                            duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                        where id = %s
                    """, (changed, attempt_id))
                    cursor.execute("""
                        update store_item_update_worker_state
                        set last_success_at = now(), last_error = '', updated_at = now()
                        where worker_name = %s and worker_id = %s
                    """, (worker_name, worker_id))
                    cursor.execute("""
                        update store_item_update_store_cooldown set blocked_until = null,
                            consecutive_429s = 0, updated_at = now()
                        where worker_name = %s and store_id = %s
                    """, (worker_name, existing_record.store_id))
                    cursor.execute("""
                        update job_store_item_update_log set scanned_items = scanned_items + 1,
                            updated_items = updated_items + %s, updated_at = now() where id = %s
                    """, (1 if changed else 0, job_id))
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise
        existing_record.store_active = False
        return ItemCandidateUpsertResult(candidate_id, str(row[5]) if len(row) > 5 else "PENDING",
                                        _optional_int(row[6]) if len(row) > 6 else None, False, changed=changed)

    def complete_discovery_pair(self, candidate_id: int, *, activate_if_ready: bool = False, non_boardgame_success: bool = False) -> bool:
        # Read scope, then acquire the advisory lock before row locks. The
        # second read catches concurrent manual edits and processing failures.
        with self.connection.cursor() as cursor:
            cursor.execute("select store_id from store_items where id = %s", (candidate_id,))
            scope = cursor.fetchone()
            if scope is None:
                self.connection.commit()
                return False
            self._lock_discovery_pairs(cursor, scope[0])
            cursor.execute("""
                select source_url_origin, source_url, processing_error, processed_at, is_boardgame
                from store_items where id = %s and store_id is not distinct from %s
                for update
            """, (candidate_id, scope[0]))
            row = cursor.fetchone()
            if row is None:
                self.connection.commit()
                return False
            if row[2]:
                if not non_boardgame_success or row[4]:
                    self.connection.commit()
                    return False
                # This run successfully classified the row as a non-boardgame.
                # The old matcher error no longer describes this candidate.
                cursor.execute("update store_items set processing_error = '', processed_at = now() where id = %s", (candidate_id,))
            # A non-boardgame candidate can complete without a matcher write.
            # Persist completion so later rediscovery cannot promote a manual hide.
            if row[3] is None and not row[2]:
                cursor.execute("update store_items set processed_at = now() where id = %s", (candidate_id,))
            if activate_if_ready:
                self._reconcile_discovery_pair(cursor, scope[0], row[0] or row[1], row[1], candidate_id, allow_activation=True)
        self.connection.commit()
        return True

    def _reconcile_discovery_pair(self, cursor: Any, store_id: int | None, discovered_url: str, target_url: str, candidate_id: int, *, allow_activation: bool) -> list[DiscoveryPairState]:
        cursor.execute("""
            select id, source_url, source_url_origin, store_active, listing_status,
                   item_id, is_boardgame_confirmed, is_boardgame, availability,
                   processed_at, processing_error
            from store_items
            where store_id is not distinct from %s
              and source_url in (
                  select source_url from store_items
                  where store_id is not distinct from %s
                    and coalesce(source_url_origin, source_url) = %s
                  union select %s
              )
            order by id for update
        """, (store_id, store_id, discovered_url, target_url))
        rows = [DiscoveryPairState(*row) for row in cursor.fetchall()]
        changes = reconcile_discovery_pairs(rows, candidate_id, allow_activation=allow_activation)
        # The partial unique active-target index also protects manual writes.
        # Release old representatives before activating their replacements.
        for row in sorted(changes, key=lambda changed: changed.store_active):
            cursor.execute("update store_items set store_active = %s, last_updated = now() where id = %s", (row.store_active, row.id))
        return changes

    def update_item_candidate_with_change_log(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        refreshed_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int,
        run_id: str,
        include_title: bool = True,
    ) -> ItemCandidateUpsertResult:
        store_item_id = existing_record.store_item_id or refreshed_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to log update changes")

        refreshed_record.store_item_id = store_item_id
        data = refreshed_record.to_db_dict()
        changes = _item_update_changes(existing_record, refreshed_record, include_title=include_title)

        with self.connection.cursor() as cursor:
            self._persist_store_item_refresh(cursor, data, store_item_id=store_item_id, include_title=include_title)
            for field_name, old_value, new_value in changes:
                cursor.execute(
                    """
                    insert into store_item_update_change_log (
                        job_id,
                        run_id,
                        store_item_id,
                        field_name,
                        old_value,
                        new_value
                    )
                    values (%s, %s, %s, %s, %s::jsonb, %s::jsonb)
                    """,
                    (
                        job_id,
                        run_id,
                        store_item_id,
                        field_name,
                        _jsonb_log_value(old_value),
                        _jsonb_log_value(new_value),
                    ),
                )
        self.connection.commit()
        return ItemCandidateUpsertResult(
            candidate_id=store_item_id,
            listing_status=refreshed_record.listing_status,
            item_id=refreshed_record.item_id,
            should_process=False,
            created=False,
            changed=bool(changes),
        )

    def update_item_candidate_price_availability(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        refreshed_record: DiscoveryItemCandidateRecord,
        *,
        include_title: bool = True,
    ) -> ItemCandidateUpsertResult:
        store_item_id = existing_record.store_item_id or refreshed_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to update price and availability")

        refreshed_record.store_item_id = store_item_id
        data = refreshed_record.to_db_dict()
        changes = _item_update_changes(existing_record, refreshed_record, include_title=include_title)

        with self.connection.cursor() as cursor:
            self._persist_store_item_refresh(cursor, data, store_item_id=store_item_id, include_title=include_title)
        self.connection.commit()
        return ItemCandidateUpsertResult(
            candidate_id=store_item_id,
            listing_status=refreshed_record.listing_status,
            item_id=refreshed_record.item_id,
            should_process=False,
            created=False,
            changed=bool(changes),
        )

    def mark_item_candidate_sitemap_missing(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int | None = None,
        run_id: str | None = None,
        claim: ClaimedStoreItemUpdate | None = None,
        worker_id: str | None = None,
        worker_name: str | None = None,
    ) -> bool | None:
        """Return whether fields changed, or None if identity or ownership changed."""
        store_item_id = existing_record.store_item_id
        if store_item_id is None or existing_record.store_id is None:
            raise ValueError("store and store item ids are required to record a sitemap miss")
        if run_id is not None and job_id is None:
            raise ValueError("job id is required to log update changes")
        if claim is not None and (
            claim.record is not existing_record or job_id is None or not run_id or not worker_id or not worker_name
        ):
            raise ValueError("claimed sitemap miss requires matching item, job, and worker context")

        params = (
            store_item_id, existing_record.store_id, existing_record.source_url, existing_record.source_url_origin,
        )
        ownership = "(si.update_lease_token is null or si.update_lease_expires_at <= clock_timestamp())"
        if claim is not None:
            ownership = """
                si.update_lease_token = %s::uuid
                and si.update_lease_expires_at > clock_timestamp()
                and exists (
                    select 1
                    from store_item_update_attempt_log
                    where id = %s
                      and store_item_id = si.id
                      and worker_id = %s
                      and lease_token = si.update_lease_token
                      and status = 'running'
                    for update
                )
            """
            params += (claim.lease_token, claim.attempt_id, worker_id)

        try:
            with self.connection.cursor() as cursor:
                cursor.execute(
                    f"""
                    with previous as materialized (
                        select id, availability, availability_source, store_active
                        from store_items
                        where id = %s
                        for update
                    )
                    update store_items si
                    set availability = 'unavailable',
                        availability_source = 'sitemap_missing',
                        store_active = false,
                        next_update_at = null,
                        last_update_attempt_at = clock_timestamp(),
                        update_lease_token = null,
                        update_lease_expires_at = null,
                        consecutive_update_failures = 0,
                        last_update_error = ''
                    from previous
                    where si.id = previous.id
                      and si.store_id = %s
                      and si.source_url = %s
                      and si.source_url_origin is not distinct from %s
                      and {ownership}
                    returning previous.availability, previous.availability_source, previous.store_active
                    """,
                    params,
                )
                previous = cursor.fetchone()
                if previous is None:
                    if claim is not None:
                        self._record_sitemap_claim_loss(cursor, claim, worker_id, worker_name)
                    self.connection.commit()
                    return None

                changes = [
                    (field_name, old_value, new_value)
                    for (field_name, new_value), old_value in zip(
                        (("availability", "unavailable"), ("availability_source", SITEMAP_MISSING),
                         ("store_active", False)),
                        previous,
                        strict=True,
                    )
                    if old_value != new_value
                ]
                if job_id is not None and run_id is not None:
                    for field_name, old_value, new_value in changes:
                        cursor.execute(
                            """
                            insert into store_item_update_change_log (
                                job_id, run_id, store_item_id, field_name, old_value, new_value
                            ) values (%s, %s, %s, %s, %s::jsonb, %s::jsonb)
                            """,
                            (job_id, run_id, store_item_id, field_name,
                             _jsonb_log_value(old_value), _jsonb_log_value(new_value)),
                        )
                if claim is not None:
                    cursor.execute(
                        """
                        update store_item_update_attempt_log
                        set status = 'deactivated', changed = %s, error = %s, completed_at = now(),
                            duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                        where id = %s and worker_id = %s and lease_token = %s::uuid and status = 'running'
                        returning id
                        """,
                        (bool(changes), SITEMAP_MISSING, claim.attempt_id, worker_id, claim.lease_token),
                    )
                    if cursor.fetchone() is None:
                        raise RuntimeError(f"Store item {store_item_id} update attempt changed before completion")
                    cursor.execute(
                        """
                        update store_item_update_worker_state
                        set last_success_at = now(), last_error = '', updated_at = now()
                        where worker_name = %s and worker_id = %s
                        """,
                        (worker_name, worker_id),
                    )
                    cursor.execute(
                        """
                        update job_store_item_update_log
                        set scanned_items = scanned_items + 1, updated_items = updated_items + %s, updated_at = now()
                        where id = %s
                        """,
                        (int(bool(changes)), job_id),
                    )
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise
        existing_record.availability = "unavailable"
        existing_record.availability_source = SITEMAP_MISSING
        existing_record.store_active = False
        return bool(changes)

    def _record_sitemap_claim_loss(
        self,
        cursor: Any,
        claim: ClaimedStoreItemUpdate,
        worker_id: str,
        worker_name: str,
    ) -> None:
        error = "Update lease or item identity changed before sitemap persistence"
        cursor.execute(
            """
            with lost_attempt as (
                update store_item_update_attempt_log
                set status = 'lease_lost', changed = false, error = %s, completed_at = now(),
                    duration_ms = greatest(0, round(extract(epoch from (now() - started_at)) * 1000)::int)
                where id = %s and worker_id = %s and lease_token = %s::uuid and status = 'running'
                returning store_item_id
            )
            update store_item_update_worker_state
            set last_failure_at = now(), last_error = %s, updated_at = now()
            from lost_attempt
            where worker_name = %s and worker_id = %s
            """,
            (error, claim.attempt_id, worker_id, claim.lease_token, error, worker_name, worker_id),
        )

    def mark_item_candidate_inactive(
        self,
        existing_record: DiscoveryItemCandidateRecord,
        *,
        job_id: int | None = None,
        run_id: str | None = None,
    ) -> ItemCandidateUpsertResult:
        store_item_id = existing_record.store_item_id
        if store_item_id is None:
            raise ValueError("store item id is required to mark it inactive")
        if run_id is not None and job_id is None:
            raise ValueError("job id is required to log update changes")

        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                with previous as (
                    select id, availability from store_items where id = %s for update
                )
                update store_items si
                set availability = 'unavailable',
                    availability_source = 'product_page_unavailable',
                    refreshed_date = now()
                from previous
                where si.id = previous.id
                returning previous.availability
                """,
                (store_item_id,),
            )
            previous = cursor.fetchone()
            changed = previous is not None and previous[0] != "unavailable"
            if changed and run_id is not None:
                cursor.execute(
                    """
                    insert into store_item_update_change_log (
                        job_id,
                        run_id,
                        store_item_id,
                        field_name,
                        old_value,
                        new_value
                    )
                    values (%s, %s, %s, %s, %s::jsonb, %s::jsonb)
                    """,
                    (
                        job_id,
                        run_id,
                        store_item_id,
                        "availability",
                        _jsonb_log_value(previous[0]),
                        _jsonb_log_value("unavailable"),
                    ),
                )
        self.connection.commit()
        existing_record.availability = "unavailable"
        existing_record.availability_source = "product_page_unavailable"
        return ItemCandidateUpsertResult(
            candidate_id=store_item_id,
            listing_status=existing_record.listing_status,
            item_id=existing_record.item_id,
            should_process=False,
            created=False,
            changed=changed,
        )

    def _find_item_candidate(self, cursor: Any, record: DiscoveryItemCandidateRecord):
        cursor.execute(
            """
            select id, listing_status, item_id, match_source, processed_at, processing_error
            from store_items
            where store_id is not distinct from %s
              and source_url = %s
              and source_url_origin is not distinct from %s
            for update
            """,
            (record.store_id, record.source_url, record.source_url_origin),
        )
        return cursor.fetchone()

    def item_candidate_exists(self, store_id: int | None, source_url: str, source_url_origin: str | None = None) -> bool:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                select 1
                from store_items
                where store_id is not distinct from %s
                  and source_url = %s
                  and source_url_origin is not distinct from %s
                limit 1
                """,
                (store_id, source_url, source_url_origin),
            )
            return cursor.fetchone() is not None

    def discovery_url_exists(self, store_id: int | None, source_url: str) -> bool:
        """Read whether this store has already recorded the discovered URL."""
        _, source_url = discovery_url_pair(source_url, source_url)
        if store_id is None:
            store_predicate = "store_id is null"
            params = (source_url, source_url)
        else:
            store_predicate = "store_id = %s"
            params = (store_id, source_url, store_id, source_url)
        with self.connection.cursor() as cursor:
            cursor.execute(
                f"""
                select exists (
                    select 1
                    from store_items
                    where {store_predicate}
                      and source_url = %s
                    union all
                    select 1
                    from store_items
                    where {store_predicate}
                      and coalesce(source_url_origin, source_url) = %s
                )
                """,
                params,
            )
            return bool(cursor.fetchone()[0])

    def upsert_tutorial_link(
        self,
        *,
        item_id: int,
        url: str,
        title: str,
        language: str = "es",
        source: str = "tiktok",
        status: str = "candidate",
    ) -> TutorialLinkUpsertResult:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                select id
                from tutorial_links
                where item_id = %s
                  and url = %s
                limit 1
                """,
                (item_id, url),
            )
            existing = cursor.fetchone()
            if existing:
                cursor.execute(
                    """
                    update tutorial_links
                    set title = %s,
                        language = %s,
                        source = %s,
                        status = %s
                    where id = %s
                    returning id
                    """,
                    (title, language, source, status, existing[0]),
                )
                row = cursor.fetchone()
                result = TutorialLinkUpsertResult(
                    tutorial_link_id=int(row[0]) if row else int(existing[0]),
                    action="updated",
                )
            else:
                cursor.execute(
                    """
                    insert into tutorial_links (
                        item_id,
                        url,
                        title,
                        language,
                        source,
                        status
                    )
                    values (%s, %s, %s, %s, %s, %s)
                    returning id
                    """,
                    (item_id, url, title, language, source, status),
                )
                row = cursor.fetchone()
                result = TutorialLinkUpsertResult(
                    tutorial_link_id=int(row[0]) if row else 0,
                    action="inserted",
                )
        self.connection.commit()
        return result

    def list_confirmed_boardgame_item_candidates(
        self,
        limit: int | None = None,
        store_ids: list[int] | None = None,
        *,
        verified_sitemap_store_ids: Sequence[int] = (),
    ) -> list[DiscoveryItemCandidateRecord]:
        availability = "store_items.availability <> 'unavailable'"
        params: list[object] = []
        if verified_sitemap_store_ids:
            availability = f"({availability} or store_items.store_id = any(%s::bigint[]))"
            params.append(list(verified_sitemap_store_ids))
        sql = f"""
            select {_qualified_item_candidate_select_columns('store_items')}
            from store_items
            join stores on stores.id = store_items.store_id
            where stores.update_active = true
              and store_items.is_boardgame = true
              and store_items.is_boardgame_confirmed = true
              and store_items.item_id is not null
              and store_items.source_url <> ''
              and store_items.listing_status = 'LISTED'
              and store_items.store_active = true
              and {availability}
              and (
                store_items.update_lease_token is null
                or store_items.update_lease_expires_at <= now()
              )
        """
        if store_ids:
            placeholders = ", ".join(["%s"] * len(store_ids))
            sql += f"\n              and store_items.store_id in ({placeholders})"
            params.extend(store_ids)
        sql += "\n            order by store_items.refreshed_date asc nulls first, store_items.id asc"
        if limit is not None:
            sql += "\nlimit %s"
            params.append(limit)

        with self.connection.cursor() as cursor:
            cursor.execute(sql, tuple(params))
            return [_item_candidate_from_row(row) for row in cursor.fetchall()]

    def list_item_search_embedding_sources(self, *, refresh_mode: str = "missing") -> list[ItemSearchEmbeddingSource]:
        where_sql = "where ise.item_id is null" if refresh_mode == "missing" else ""
        sql = f"""
            select
              i.id,
              i.canonical_name,
              i.canonical_name_es,
              i.description,
              i.description_es,
              i.min_players,
              i.max_players,
              i.min_minutes,
              i.max_minutes,
              i.complexity,
              i.min_age,
              coalesce(categories.names, '{{}}'::text[]) as categories,
              coalesce(categories.names_es, '{{}}'::text[]) as categories_es,
              coalesce(mechanics.names, '{{}}'::text[]) as mechanics,
              coalesce(mechanics.names_es, '{{}}'::text[]) as mechanics_es,
              coalesce(families.names, '{{}}'::text[]) as families,
              coalesce(families.names_es, '{{}}'::text[]) as families_es
            from active_item i
            left join item_search_embeddings ise on ise.item_id = i.id
            left join lateral (
              select
                array_agg(bc.name order by bc.name) as names,
                array_agg(bc.name_es order by bc.name) filter (where bc.name_es <> '') as names_es
              from item_categories ic
              join boardgame_categories bc on bc.id = ic.category_id
              where ic.item_id = i.id
            ) categories on true
            left join lateral (
              select
                array_agg(bm.name order by bm.name) as names,
                array_agg(bm.name_es order by bm.name) filter (where bm.name_es <> '') as names_es
              from item_mechanics im
              join boardgame_mechanics bm on bm.id = im.mechanic_id
              where im.item_id = i.id
            ) mechanics on true
            left join lateral (
              select
                array_agg(bf.name order by bf.name) as names,
                array_agg(bf.name_es order by bf.name) filter (where bf.name_es <> '') as names_es
              from item_families ifa
              join boardgame_families bf on bf.id = ifa.family_id
              where ifa.item_id = i.id
            ) families on true
            {where_sql}
            order by i.id asc
        """

        with self.connection.cursor() as cursor:
            cursor.execute(sql, ())
            return [
                ItemSearchEmbeddingSource(
                    item_id=int(row[0]),
                    canonical_name=_text(row[1]),
                    canonical_name_es=_text(row[2]),
                    description=_text(row[3]),
                    description_es=_text(row[4]),
                    min_players=_optional_int(row[5]),
                    max_players=_optional_int(row[6]),
                    min_minutes=_optional_int(row[7]),
                    max_minutes=_optional_int(row[8]),
                    complexity=_optional_float(row[9]),
                    min_age=_optional_int(row[10]),
                    categories=_string_list(row[11]),
                    categories_es=_string_list(row[12]),
                    mechanics=_string_list(row[13]),
                    mechanics_es=_string_list(row[14]),
                    families=_string_list(row[15]),
                    families_es=_string_list(row[16]),
                )
                for row in cursor.fetchall()
            ]

    def upsert_item_search_embedding(
        self,
        *,
        item_id: int,
        embedding: list[float],
        source_text: str,
        source_hash: str,
        model: str,
    ) -> None:
        embedding_dimensions = len(embedding)
        embedding_literal = _vector_literal(embedding)
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                insert into item_search_embeddings (
                    item_id,
                    embedding,
                    source_text,
                    source_hash,
                    model,
                    embedding_dimensions,
                    created_at,
                    updated_at
                )
                values (%s, %s::vector, %s, %s, %s, %s, now(), now())
                on conflict (item_id) do update set
                    embedding = excluded.embedding,
                    source_text = excluded.source_text,
                    source_hash = excluded.source_hash,
                    model = excluded.model,
                    embedding_dimensions = excluded.embedding_dimensions,
                    updated_at = now()
                """,
                (item_id, embedding_literal, source_text, source_hash, model, embedding_dimensions),
            )
        self.connection.commit()

    def _item_candidate_write_params(self, data: dict[str, object]) -> tuple[object, ...]:
        return (
            data["store_id"],
            data["source_url"],
            data["source_listing_url"],
            data["title"],
            data["original_title"],
            data["publisher"],
            data["description"],
            data["item_id"],
            data["item_type"],
            data["min_players"],
            data["max_players"],
            data["min_minutes"],
            data["max_minutes"],
            data["min_age"],
            data["language"],
            data["language_source"],
            data["language_evidence"],
            data["image_url"],
            data["listing_status"],
            data["raw_price"],
            data["price"],
            data["price_source"],
            data["currency"],
            data["availability"],
            data["availability_source"],
            data["store_sku"],
            _jsonb_dumps(data["raw_payload"]),
            data["is_boardgame"],
            data["is_boardgame_confirmed"],
            data["category_confidence"],
            _jsonb_dumps(data["classification_reasons"]),
            data["source_url_origin"],
        )

    def _persist_store_item_refresh(
        self,
        cursor: Any,
        data: dict[str, object],
        *,
        store_item_id: int,
        include_title: bool = True,
        lease_token: str | None = None,
    ) -> bool:
        claimed = lease_token is not None
        params = (store_item_id, lease_token) if claimed else (store_item_id,)
        fields = _store_item_refresh_fields(include_title=include_title)
        try:
            cursor.execute(
                _update_item_candidate_price_availability_sql(fields, claimed=claimed),
                (*params, *(data[field_name] for field_name in fields)),
            )
            return cursor.fetchone() is not None
        except Exception:
            self.connection.rollback()
            raise

    def mark_item_candidate_not_boardgame(self, candidate_id: int, reasons: list[str]) -> None:
        self._mark_item_candidate_no_match(candidate_id, reasons)

    def mark_item_candidate_match_not_found(self, candidate_id: int, reasons: list[str]) -> None:
        self._mark_item_candidate_no_match(candidate_id, reasons)

    def mark_item_candidate_processing_error(
        self,
        candidate_id: int,
        error: str,
        *,
        expected_processed_at: str | None | _ProcessedAtGuard = _ProcessedAtGuard.UNGUARDED,
    ) -> bool | None:
        """Return whether a guarded write applied. Passing None expects SQL NULL."""
        predicate = "where id = %s"
        params: tuple[str | int | None, ...] = (error, candidate_id)
        guarded = expected_processed_at is not _ProcessedAtGuard.UNGUARDED
        if guarded:
            predicate += " and processed_at is not distinct from %s::timestamptz"
            params += (expected_processed_at,)
        try:
            with self.connection.cursor() as cursor:
                cursor.execute(
                    f"""
                    update store_items
                    set processing_error = %s,
                        processed_at = now(),
                        last_updated = now()
                    {predicate}
                    """,
                    params,
                )
                updated = cursor.rowcount > 0 if guarded else None
            self.connection.commit()
        except Exception:
            if guarded:
                self.connection.rollback()
            raise
        return updated

    def get_newer_completed_item_candidate_classification(
        self, candidate_id: int, *, previous_processed_at: str | None
    ) -> tuple[bool, bool] | None:
        try:
            with self.connection.cursor() as cursor:
                cursor.execute(
                    """
                    select is_boardgame, is_boardgame_confirmed
                    from store_items
                    where id = %s
                      and processed_at is not null
                      and processed_at is distinct from %s::timestamptz
                      and coalesce(processing_error, '') = ''
                    """,
                    (candidate_id, previous_processed_at),
                )
                row = cursor.fetchone()
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise
        return (row[0], row[1]) if row is not None else None

    def _mark_item_candidate_no_match(self, candidate_id: int, reasons: list[str]) -> None:
        with self.connection.cursor() as cursor:
            cursor.execute(
                """
                update store_items
                set match_source = 'NONE',
                    match_reasons = %s::jsonb,
                    match_payload = '{}'::jsonb,
                    processed_at = now(),
                    processing_error = '',
                    last_updated = now()
                where id = %s
                """,
                (_jsonb_dumps(reasons), candidate_id),
            )
        self.connection.commit()


def _insert_item_candidate_sql() -> str:
    return """
    insert into store_items (
        store_id,
        source_url,
        source_listing_url,
        title,
        original_title,
        publisher,
        description,
        item_id,
        item_type,
        min_players,
        max_players,
        min_minutes,
        max_minutes,
        min_age,
        language,
        language_source,
        language_evidence,
        image_url,
        listing_status,
        raw_price,
        price,
        price_source,
        currency,
        availability,
        availability_source,
        store_sku,
        raw_payload,
        is_boardgame,
        is_boardgame_confirmed,
        category_confidence,
        classification_reasons,
        source_url_origin,
        store_active,
        last_seen_at,
        last_updated,
        refreshed_date
    )
    values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s::jsonb, %s, %s, now(), now(), now())
    returning id, listing_status, item_id
    """


def _update_item_candidate_sql(*, refresh_from_source: bool = False) -> str:
    timestamp_sql = (
        """
        last_seen_at = now(),
        refreshed_date = now()
        """
        if refresh_from_source
        else """
        last_seen_at = now(),
        last_updated = now()
        """
    )
    return f"""
    update store_items
    set store_id = %s,
        source_url = %s,
        source_listing_url = %s,
        title = %s,
        original_title = %s,
        publisher = %s,
        description = %s,
        item_id = %s,
        item_type = %s,
        min_players = %s,
        max_players = %s,
        min_minutes = %s,
        max_minutes = %s,
        min_age = %s,
        language = %s,
        language_source = %s,
        language_evidence = %s,
        image_url = %s,
        listing_status = %s,
        raw_price = %s,
        price = %s,
        price_source = %s,
        currency = %s,
        availability = %s,
        availability_source = %s,
        store_sku = %s,
        raw_payload = %s::jsonb,
        is_boardgame = %s,
        is_boardgame_confirmed = %s,
        category_confidence = %s,
        classification_reasons = %s::jsonb,
        source_url_origin = %s,
        {timestamp_sql.strip()}
    where id = %s
    """


def _update_item_candidate_price_availability_sql(fields: tuple[str, ...], *, claimed: bool) -> str:
    assignments = ",\n            ".join(f"{field_name} = %s" for field_name in fields)
    lease_filter = " and update_lease_token = %s::uuid" if claimed else ""
    lease_assignments = (
        """,
            last_update_attempt_at = clock_timestamp(),
            update_lease_token = null,
            update_lease_expires_at = null"""
        if claimed else ""
    )
    return f"""
    with previous as materialized (
        select id, price
        from store_items
        where id = %s{lease_filter}
        for no key update
    ), refreshed as (
        update store_items si
        set {assignments},
            last_seen_at = now(),
            refreshed_date = now(),
            next_update_at = null,
            consecutive_update_failures = 0,
            last_update_error = ''{lease_assignments}
        from previous
        where si.id = previous.id
        returning si.id, si.price, previous.price as previous_price
    ), price_history as (
        insert into store_item_price_history (store_item_id, price)
        select id, price from refreshed
        where price is not null and price is distinct from previous_price
    )
    select id from refreshed
    """


def _item_candidate_select_columns() -> str:
    return """
        store_id,
        source_url,
        source_listing_url,
        title,
        original_title,
        publisher,
        description,
        item_id,
        item_type,
        min_players,
        max_players,
        min_minutes,
        max_minutes,
        min_age,
        language,
        language_source,
        language_evidence,
        image_url,
        listing_status,
        raw_price,
        price,
        price_source,
        currency,
        availability,
        availability_source,
        store_active,
        store_sku,
        raw_payload,
        is_boardgame,
        is_boardgame_confirmed,
        category_confidence,
        classification_reasons,
        match_source,
        matched_bgg_id,
        matched_name,
        match_score,
        match_reasons,
        match_payload,
        matched_at,
        processed_at,
        processing_error,
        id,
        source_url_origin
    """


def _qualified_item_candidate_select_columns(table_name: str) -> str:
    columns = [column.strip() for column in _item_candidate_select_columns().split(",") if column.strip()]
    return ",\n        ".join(f"{table_name}.{column}" for column in columns)


def _item_candidate_from_row(row: Any) -> DiscoveryItemCandidateRecord:
    return DiscoveryItemCandidateRecord(
        store_id=_optional_int(row[0]),
        source_url=_text(row[1]),
        source_listing_url=_text(row[2]),
        title=_text(row[3]),
        original_title=_text(row[4]),
        publisher=_text(row[5]),
        description=_text(row[6]),
        item_id=_optional_int(row[7]),
        item_type=_text(row[8]) or "unknown",
        min_players=_optional_int(row[9]),
        max_players=_optional_int(row[10]),
        min_minutes=_optional_int(row[11]),
        max_minutes=_optional_int(row[12]),
        min_age=_optional_int(row[13]),
        language=_text(row[14]),
        language_source=_text(row[15]),
        language_evidence=_text(row[16]),
        image_url=_text(row[17]),
        listing_status=_text(row[18]) or "PENDING",
        raw_price=_text(row[19]),
        price=_text(row[20]),
        price_source=_text(row[21]) or "none",
        currency=_text(row[22]) or "MXN",
        availability=_text(row[23]) or "unknown",
        availability_source=_text(row[24]) or "none",
        store_active=bool(row[25]),
        store_sku=_text(row[26]),
        raw_payload=_json_object(row[27]),
        is_boardgame=bool(row[28]),
        is_boardgame_confirmed=bool(row[29]),
        category_confidence=_optional_float(row[30]),
        classification_reasons=_json_list(row[31]),
        match_source=_text(row[32]),
        matched_bgg_id=_optional_int(row[33]),
        matched_name=_text(row[34]),
        match_score=_optional_float(row[35]),
        match_reasons=_json_list(row[36]),
        match_payload=_json_object(row[37]),
        matched_at=_text(row[38]) or None,
        processed_at=_text(row[39]) or None,
        processing_error=_text(row[40]),
        store_item_id=_optional_int(row[41]),
        source_url_origin=_text(row[42]) or None,
    )


def _item_update_changes(
    existing_record: DiscoveryItemCandidateRecord,
    refreshed_record: DiscoveryItemCandidateRecord,
    *,
    include_title: bool = True,
) -> list[tuple[str, object, object]]:
    existing_data = existing_record.to_db_dict()
    refreshed_data = refreshed_record.to_db_dict()
    changes: list[tuple[str, object, object]] = []
    for field_name in _store_item_refresh_fields(include_title=include_title):
        old_value = existing_data[field_name]
        new_value = refreshed_data[field_name]
        if not _item_update_values_equal(field_name, old_value, new_value):
            changes.append((field_name, old_value, new_value))
    return changes


def _store_item_refresh_fields(*, include_title: bool) -> tuple[str, ...]:
    if include_title:
        return STORE_ITEM_PRICE_AVAILABILITY_REFRESH_FIELDS
    return tuple(
        field_name
        for field_name in STORE_ITEM_PRICE_AVAILABILITY_REFRESH_FIELDS
        if field_name not in {"original_title", "title"}
    )


def _item_update_values_equal(field_name: str, old_value: object, new_value: object) -> bool:
    if field_name == "price":
        return _price_values_equal(old_value, new_value)
    return old_value == new_value


def _price_values_equal(old_value: object, new_value: object) -> bool:
    old_price = _decimal_price(old_value)
    new_price = _decimal_price(new_value)
    if old_price is not None and new_price is not None:
        return old_price == new_price
    return old_value == new_value


def _decimal_price(value: object) -> Decimal | None:
    if value is None:
        return None
    text_value = str(value).strip()
    if not text_value:
        return None
    try:
        return Decimal(text_value)
    except (InvalidOperation, ValueError):
        return None


def _jsonb_log_value(value: object) -> str:
    return _jsonb_dumps(value, sort_keys=True)


def _jsonb_dumps(value: object, *, sort_keys: bool = False) -> str:
    return json.dumps(_sanitize_jsonb_value(value), ensure_ascii=False, sort_keys=sort_keys)


def _sanitize_jsonb_value(value: object) -> object:
    if isinstance(value, str):
        return value.replace("\x00", "")
    if isinstance(value, dict):
        return {
            _sanitize_jsonb_value(key): _sanitize_jsonb_value(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_sanitize_jsonb_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_sanitize_jsonb_value(item) for item in value)
    return value


def _optional_int(value: object) -> int | None:
    if value is None or value == "":
        return None
    return int(value)


def _optional_float(value: object) -> float | None:
    if value is None or value == "":
        return None
    return float(value)


def _text(value: object) -> str:
    if value is None:
        return ""
    return str(value)


def _string_list(value: object) -> list[str]:
    if not isinstance(value, (list, tuple)):
        return []
    return [item for item in (_text(entry).strip() for entry in value) if item]


def _vector_literal(values: list[float]) -> str:
    return "[" + ",".join(str(value) for value in values) + "]"


def _json_object(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value:
        parsed = json.loads(value)
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _json_list(value: object) -> list[str]:
    if isinstance(value, list):
        return [str(item) for item in value]
    if isinstance(value, str) and value:
        parsed = json.loads(value)
        return [str(item) for item in parsed] if isinstance(parsed, list) else []
    return []
