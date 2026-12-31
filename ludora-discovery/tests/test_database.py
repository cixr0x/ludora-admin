import io
import json
import os
import sys
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.admin_matching import AdminItemMatcher
from ludora.database import (
    ClaimedStoreItemUpdate,
    DiscoveryRepository,
    ItemSearchEmbeddingSource,
    TutorialLinkUpsertResult,
    _insert_item_candidate_sql,
    connect_database,
)
from ludora.models import DiscoveryItemCandidateRecord, StoreRecord
from ludora.product_crawler import prepare_discovery_candidate
from batch_target_query_fixture import BatchTargetSelectConnection, batch_target_row
from discovery_url_query_fixture import DiscoveryUrlSelectConnection


class FakeCursor:
    def __init__(self, fetchone_rows=None, fetchall_rows=None):
        self.executions = []
        self.fetchone_rows = list(fetchone_rows or [])
        self.fetchall_rows = list(fetchall_rows or [])

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, sql, params):
        self.executions.append((sql, params))

    def fetchone(self):
        if self.fetchone_rows:
            return self.fetchone_rows.pop(0)
        return None

    def fetchall(self):
        if self.fetchall_rows:
            return self.fetchall_rows.pop(0)
        return []


class FakeConnection:
    def __init__(self, fetchone_rows=None, fetchall_rows=None):
        self.cursor_instance = FakeCursor(fetchone_rows=fetchone_rows, fetchall_rows=fetchall_rows)
        self.commits = 0
        self.rollbacks = 0

    def cursor(self):
        return self.cursor_instance

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


def confirmed_store_item_record() -> DiscoveryItemCandidateRecord:
    return DiscoveryItemCandidateRecord(
        store_id=12,
        store_item_id=501,
        source_url="https://example.mx/products/catan",
        title="Catan",
        original_title="Catan",
        item_id=77,
        listing_status="LISTED",
        store_active=True,
        is_boardgame=True,
        is_boardgame_confirmed=True,
    )


def confirmed_store_item_row(*, store_item_id: int = 501, store_id: int = 12) -> tuple[object, ...]:
    return (
        store_id,
        "https://example.mx/products/catan",
        "",
        "Catan",
        "Catan",
        "",
        "",
        77,
        "base_game",
        None,
        None,
        None,
        None,
        None,
        "",
        "",
        "",
        "",
        "LISTED",
        "",
        None,
        "none",
        "MXN",
        "unknown",
        "none",
        True,
        "",
        {},
        True,
        True,
        None,
        [],
        "",
        None,
        "",
        None,
        [],
        {},
        None,
        None,
        "",
        store_item_id,
        None, None, None, None, None, True,
    )


class DatabaseRepositoryTests(unittest.TestCase):
    def test_affiliate_sync_uses_processed_seller_identity_even_with_continuous_updates_disabled(self):
        row = list(confirmed_store_item_row())
        row[26], row[39], row[42] = "MLM123", "then", "https://articulo.mercadolibre.com.mx/MLM-123"
        connection = FakeConnection(fetchall_rows=[[row]])
        [candidate] = DiscoveryRepository(connection).list_affiliate_sync_candidates(12)
        self.assertEqual((candidate.store_sku, candidate.store_item_id), ("MLM123", 501))
        [(sql, params)] = connection.cursor_instance.executions
        self.assertEqual(params, (12,))
        self.assertIn("store_id = %s", sql)
        self.assertIn("ml_affiliate", sql)
        self.assertIn("processed_at is not null", sql)
        self.assertIn("coalesce(store_items.processing_error, '') = ''", sql)
        self.assertNotIn("update_active", sql)
        self.assertNotIn("listing_status =", sql)
        self.assertNotIn("is_boardgame_confirmed =", sql)

    def test_affiliate_sync_batches_commercial_fields_and_records_only_locked_price_changes(self):
        connection = FakeConnection()
        cursor = connection.cursor_instance
        cursor.executemany = Mock()
        cursor.rowcount = 1
        seen = replace(confirmed_store_item_record(), price="500.00", price_source="ml_affiliate",
                       availability="available", availability_source="ml_affiliate",
                       source_listing_url="https://meli.la/list", store_sku="MLM123")
        missing = replace(seen, store_item_id=502, store_sku="MLM456", availability="unavailable")
        self.assertEqual(DiscoveryRepository(connection).refresh_affiliate_listings([seen, missing]), 2)
        self.assertEqual(connection.commits, 1)
        available_call, absent_call = cursor.executemany.call_args_list
        for query in (available_call, absent_call):
            sql, [params] = query.args
            self.assertIn("store_id = %s and store_sku = %s and store_active", sql)
            self.assertIn("(update_lease_token is null or update_lease_expires_at <= clock_timestamp())", sql)
            self.assertIn("update_lease_token = null, update_lease_expires_at = null", sql)
            self.assertIn("for no key update", sql)
            self.assertIn("insert into store_item_price_history", sql)
            self.assertIn("price is not null and price is distinct from previous_price", sql)
            self.assertIn("refreshed_date = now()", sql)
            self.assertNotIn("update_active", sql)
            for field in ("affiliate_link", "title", "image_url", "matched_bgg_id", "item_id", "is_boardgame",
                          "listing_status", "store_active", "store_sku", "language"):
                self.assertNotIn(f"{field} = %s", sql.split("update store_items si")[1])
        sql, [params] = available_call.args
        self.assertEqual(params[:3], (501, 12, "MLM123"))
        self.assertIn("last_seen_at = now()", sql)
        self.assertIn("source_listing_url = %s", sql)
        self.assertIn(seen.source_listing_url, params)
        self.assertIn(seen.source_url, params)
        self.assertIn("price = %s", sql)
        sql, [params] = absent_call.args
        self.assertEqual(params, (502, 12, "MLM456", "unavailable", "ml_affiliate"))
        self.assertNotIn("last_seen_at", sql)
        self.assertNotIn("source_url = %s", sql)
        self.assertNotIn("price = %s", sql)

    def test_affiliate_sync_rolls_back_both_groups_on_persistence_failure(self):
        connection = FakeConnection()
        connection.cursor_instance.executemany = Mock(side_effect=[None, RuntimeError("failed")])
        connection.cursor_instance.rowcount = 1
        seen = replace(confirmed_store_item_record(), availability="available")
        with self.assertRaisesRegex(RuntimeError, "failed"):
            DiscoveryRepository(connection).refresh_affiliate_listings([seen, replace(seen, availability="unavailable")])
        self.assertEqual((connection.commits, connection.rollbacks), (0, 1))

    def test_affiliate_retry_uses_locked_listing_identity_after_tracking_parameters_change(self):
        record = replace(
            confirmed_store_item_record(), source_url="https://articulo.mercadolibre.com.mx/MLM-123-test#source=lists",
            store_sku="MLM123", source_url_origin="https://articulo.mercadolibre.com.mx/MLM-123",
            price_source="ml_affiliate",
        )
        for error, expected_process in (("matcher error", True), ("", False)):
            with self.subTest(error=error):
                connection = FakeConnection(fetchone_rows=[
                    (False,), (501, "PENDING", None, "", "2026-12-26", error, None, False),
                ])
                repository = DiscoveryRepository(connection)
                self.assertFalse(repository.discovery_url_exists(12, record.source_url_origin, completed_only=True))
                result = repository.prepare_discovery_pair(record)
                sql, params = connection.cursor_instance.executions[0]
                self.assertIn("processed_at is not null", sql)
                self.assertIn("processing_error", sql)
                self.assertEqual(params, (12, record.source_url_origin))
                self.assertIn("pg_advisory_xact_lock", connection.cursor_instance.executions[1][0])
                sql, params = connection.cursor_instance.executions[2]
                self.assertIn("for update", sql)
                self.assertEqual(params, (12, record.source_url_origin, record.store_sku))
                self.assertEqual(result.candidate_id, 501)
                self.assertEqual(result.should_process, expected_process)
                self.assertEqual(len(connection.cursor_instance.executions), 4 if expected_process else 3)

    def test_tracking_only_refresh_replaces_buyer_url_without_change_log_churn(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        existing = replace(confirmed_store_item_record(), price_source="ml_affiliate",
                           source_url_origin="https://articulo.mercadolibre.com.mx/MLM-123", store_sku="MLM123")
        refreshed = replace(existing, source_listing_url="https://meli.la/test",
                            source_url="https://articulo.mercadolibre.com.mx/MLM-123-test?token=abc#source=lists")
        result = DiscoveryRepository(connection).complete_claimed_store_item_update(
            existing, refreshed, attempt_id=91, job_id=17, lease_token="lease", run_id="continuous:test",
            worker_id="worker-1", worker_name="continuous",
        )
        sql, params = connection.cursor_instance.executions[0]
        self.assertIn("source_url = %s", sql)
        self.assertIn("source_listing_url = %s", sql)
        self.assertIn("update_lease_token = %s", sql)
        self.assertIn(refreshed.source_url, params)
        self.assertIn(refreshed.source_listing_url, params)
        self.assertIn("last_seen_at = now()", sql)
        self.assertFalse(result.changed)

    def test_manual_affiliate_move_updates_provenance_even_when_price_and_buyer_link_are_unchanged(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        existing = replace(
            confirmed_store_item_record(), store_sku="MLM123", price_source="ml_affiliate",
            source_url_origin="https://articulo.mercadolibre.com.mx/MLM-123", source_listing_url="https://meli.la/a",
        )
        moved = replace(existing, source_listing_url="https://meli.la/b")
        result = DiscoveryRepository(connection).update_item_candidate_with_change_log(
            existing, moved, job_id=17, run_id="manual:test",
        )
        [(sql, params)] = connection.cursor_instance.executions
        self.assertIn("source_listing_url = %s", sql)
        self.assertIn(moved.source_listing_url, params)
        self.assertNotIn(existing.source_listing_url, params)
        self.assertFalse(result.changed)

    def test_missing_affiliate_listing_updates_only_stock_and_refresh_bookkeeping(self):
        existing = replace(
            confirmed_store_item_record(), store_sku="MLM123", price="799.00", price_source="ml_affiliate",
            source_url_origin="https://articulo.mercadolibre.com.mx/MLM-123",
            availability="available", availability_source="ml_affiliate",
        )
        absent = replace(existing, availability="unavailable")
        for method, kwargs in (
            ("update_item_candidate_price_availability", {}),
            ("update_item_candidate_with_change_log", {"job_id": 99, "run_id": "manual"}),
            ("complete_claimed_store_item_update", {
                "attempt_id": 91, "job_id": 99, "lease_token": "lease",
                "run_id": "continuous", "worker_id": "worker-1", "worker_name": "worker",
            }),
        ):
            with self.subTest(method=method):
                connection = FakeConnection(fetchone_rows=[(501,)])
                result = getattr(DiscoveryRepository(connection), method)(existing, absent, **kwargs)
                sql, params = connection.cursor_instance.executions[0]
                self.assertIn("refreshed_date = now()", sql)
                self.assertNotIn("last_seen_at", sql)
                self.assertIn("availability = %s", sql)
                self.assertIn("availability_source = %s", sql)
                self.assertNotIn("store_active =", sql)
                self.assertEqual(params, (501, *(["lease"] if "lease_token" in kwargs else []),
                                          "unavailable", "ml_affiliate"))
                self.assertTrue(result.changed)
                logs = [p for q, p in connection.cursor_instance.executions if "store_item_update_change_log" in q]
                self.assertEqual([p[3] for p in logs], ["availability"] if "run_id" in kwargs else [])

    def test_update_batch_eligibility_uses_update_switch_even_for_hidden_stores(self):
        item = replace(confirmed_store_item_record(), store_id=17)
        for visible, updates_enabled in [(False, True), (True, False)]:
            with self.subTest(visible=visible, updates_enabled=updates_enabled):
                connection = BatchTargetSelectConnection(
                    [batch_target_row(item)],
                    stores=[{"id": 17, "active": visible, "update_active": updates_enabled}],
                )
                self.addCleanup(connection.close)
                targets = DiscoveryRepository(connection).list_store_item_update_batch_targets(
                    store_id=17, claimed_store_item_id=item.store_item_id, limit=100,
                )
                self.assertEqual(targets, [(item.store_item_id, item.source_url)] if updates_enabled else [])

    def test_batch_target_uniqueness_counts_only_active_non_rejected_representatives(self):
        current = replace(confirmed_store_item_record(), store_id=17)
        cases = (
            (False, "LISTED", [(501, current.source_url)]),
            (True, "REJECTED", [(501, current.source_url)]),
            (True, "UNLISTED", []),
            (True, "LISTED", []),
        )
        for active, listing_status, expected in cases:
            with self.subTest(active=active, listing_status=listing_status):
                historical = replace(current, store_item_id=502, source_url_origin="https://example.mx/products/old-catan", store_active=active, listing_status=listing_status)
                connection = BatchTargetSelectConnection([batch_target_row(current), batch_target_row(historical)])
                self.addCleanup(connection.close)

                targets = DiscoveryRepository(connection).list_store_item_update_batch_targets(store_id=17, claimed_store_item_id=501, limit=100)

                self.assertEqual(targets, expected)

    def test_update_batch_target_read_is_bounded_eligible_and_excludes_duplicate_source_urls(self):
        connection = FakeConnection(fetchall_rows=[[(501, "https://chocitajuegos.com/juego/catan/")]])
        repository = DiscoveryRepository(connection)

        targets = repository.list_store_item_update_batch_targets(store_id=17, claimed_store_item_id=501, limit=100)

        self.assertEqual(targets, [(501, "https://chocitajuegos.com/juego/catan/")])
        sql, params = connection.cursor_instance.executions[0]
        normalized = " ".join(sql.casefold().split())
        self.assertTrue(normalized.startswith("select "))
        self.assertNotIn("update store_items", normalized)
        self.assertNotIn("for update", normalized)
        self.assertIn("store_items.store_id = %s", normalized)
        self.assertIn("stores.update_active = true", normalized)
        self.assertIn("store_items.is_boardgame_confirmed = true", normalized)
        self.assertIn("store_items.item_id is not null", normalized)
        self.assertIn("store_items.listing_status = 'listed'", normalized)
        self.assertIn("store_items.availability <> 'unavailable'", normalized)
        self.assertIn("store_items.consecutive_update_failures = 0", normalized)
        self.assertIn("store_items.next_update_at <= now()", normalized)
        self.assertIn("store_items.update_lease_expires_at <= now()", normalized)
        self.assertIn("duplicate.source_url = store_items.source_url", normalized)
        self.assertIn("duplicate.store_id = store_items.store_id", normalized)
        self.assertIn("duplicate.id <> store_items.id", normalized)
        self.assertIn("store_items.refreshed_date asc, store_items.id asc", normalized)
        self.assertEqual(params, (17, 501, 501, 100))
        self.assertEqual(connection.commits, 1)

    def test_claim_reserves_the_due_slot_for_an_unavailable_listing_at_an_enrolled_store(self):
        connection = FakeConnection(fetchone_rows=[None])
        repository = DiscoveryRepository(connection)
        repository.claim_due_store_item_update(
            worker_name="continuous", worker_id="worker-1", lease_token="token", lease_seconds=300,
            verified_sitemap_store_ids=(17,),
        )

        query, params = connection.cursor_instance.executions[0]
        due_sql, remainder = query.split("), scheduled as (", 1)
        self.assertIn("store_items.availability = 'unavailable'", due_sql)
        self.assertIn("store_items.store_id = any(%s::bigint[])", due_sql)
        self.assertIn("scheduled.availability = 'unavailable'", remainder)
        self.assertIn([17], params)

    def test_claim_rechecks_unavailable_recovery_eligibility_after_locking_the_due_row(self):
        connection = FakeConnection(fetchone_rows=[None])
        repository = DiscoveryRepository(connection)
        repository.claim_due_store_item_update(
            worker_name="continuous", worker_id="worker-1", lease_token="token", lease_seconds=300,
            verified_sitemap_store_ids=(17,),
        )

        query, _ = connection.cursor_instance.executions[0]
        target_sql = query.split("), target as (", 1)[1].split("union all", 1)[0]
        for condition in (
            "scheduled.is_boardgame = true",
            "scheduled.is_boardgame_confirmed = true",
            "scheduled.item_id is not null",
            "scheduled.source_url <> ''",
            "scheduled.listing_status = 'LISTED'",
            "scheduled.store_active = true",
            "scheduled.store_id = any(%s::bigint[])",
            "scheduled.next_update_at <= now()",
            "scheduled.update_lease_token is null",
            "scheduled.update_lease_expires_at <= now()",
        ):
            self.assertIn(condition, target_sql)

    def test_woocommerce_batch_admits_unavailable_products_only_for_the_current_verified_claim(self):
        connection = FakeConnection(fetchall_rows=[[(501, "https://example.mx/products/catan")]])
        repository = DiscoveryRepository(connection)
        result = repository.list_store_item_update_batch_targets(
            store_id=17, claimed_store_item_id=501, include_unavailable_claim=True,
        )

        query, params = connection.cursor_instance.executions[0]
        self.assertIn("or store_items.id = %s", query)
        self.assertEqual(params, (17, 501, 501, 501, 100))
        self.assertEqual(result, [(501, "https://example.mx/products/catan")])

    def test_claim_metadata_includes_current_database_canonical_domain(self):
        connection = FakeConnection(fetchone_rows=[(501,), confirmed_store_item_row(), ("Chocita", "woocommerce", 0, 2, "chocitajuegos.com"), (91,)])
        repository = DiscoveryRepository(connection)
        claim = repository.claim_due_store_item_update(worker_name="continuous", worker_id="worker-1", lease_token="token", lease_seconds=300)
        self.assertEqual(claim.canonical_domain, "chocitajuegos.com")

    def test_claim_excludes_busy_stores_inside_the_due_window(self):
        connection = FakeConnection(fetchone_rows=[None])
        repository = DiscoveryRepository(connection)

        self.assertIsNone(repository.claim_due_store_item_update(
            worker_name="continuous", worker_id="worker-1", lease_token="token", lease_seconds=300,
            excluded_store_ids=(12, 17),
        ))

        query, params = connection.cursor_instance.executions[0]
        due_window = query.split("), scheduled as (", 1)[0]
        self.assertLess(due_window.index("store_items.store_id <> all("), due_window.index("limit 256"))
        self.assertIn([12, 17], params)

    def test_worker_heartbeat_does_not_wait_for_the_representative_item_row(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)

        repository.heartbeat_continuous_update_worker(
            worker_name="continuous", worker_id="worker-1", current_store_item_id=501,
        )

        query, params = connection.cursor_instance.executions[0]
        self.assertIn("for key share skip locked", query.casefold())
        self.assertEqual(params, (501, "running", "continuous", "worker-1"))
        self.assertEqual(connection.commits, 1)

    def test_claim_due_store_item_update_skips_only_the_blocked_store_and_reads_its_count(self):
        connection = FakeConnection(
            fetchone_rows=[
                (501,),
                confirmed_store_item_row(),
                ("Example", "woocommerce", 0, 2, "example.mx"),
                (91,),
            ]
        )
        repository = DiscoveryRepository(connection)

        claim = repository.claim_due_store_item_update(
            worker_name="continuous",
            worker_id="worker-1",
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            lease_seconds=300,
        )

        emitted_sql = [
            " ".join(sql.casefold().split())
            for sql, _params in connection.cursor_instance.executions
        ]
        claim_sql = emitted_sql[0]
        store_sql = emitted_sql[2]
        combined_claim_sql = f"{claim_sql} {store_sql}"
        normalized_platform = "coalesce(nullif(lower(trim(stores.platform)), ''), 'unknown')"
        self.assertIn("store_item_update_store_cooldown", claim_sql)
        self.assertIn("blocked_until > now()", claim_sql)
        self.assertIn("cooldown.store_id = store_items.store_id", claim_sql)
        self.assertNotIn("cooldown.platform", claim_sql)
        self.assertIn("store_item_update_store_cooldown", store_sql)
        self.assertIn("consecutive_429s", store_sql)
        self.assertIn("cooldown.store_id = store_items.store_id", store_sql)
        self.assertNotIn("cooldown.platform", store_sql)
        self.assertNotIn("raw_payload", combined_claim_sql)
        self.assertNotIn("ilike", combined_claim_sql)
        self.assertIn(normalized_platform, store_sql)
        self.assertEqual(claim.platform, "woocommerce")
        self.assertEqual(claim.store_consecutive_429s, 2)

    def test_claim_due_store_item_update_uses_due_row_store_but_leases_its_stalest_item(self):
        connection = FakeConnection(
            fetchone_rows=[
                (777,),
                confirmed_store_item_row(store_item_id=777),
                ("Example", "woocommerce", 0, 2, "example.mx"),
                (91,),
            ]
        )
        repository = DiscoveryRepository(connection)

        claim = repository.claim_due_store_item_update(
            worker_name="continuous",
            worker_id="worker-1",
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            lease_seconds=300,
        )

        claim_sql, claim_params = connection.cursor_instance.executions[0]
        normalized_sql = " ".join(claim_sql.casefold().split())
        due_sql, remainder = normalized_sql.split("), scheduled as (", 1)
        scheduled_sql, remainder = remainder.split("), target as (", 1)
        target_sql, _updated_sql = remainder.split("), updated as (", 1)
        self.assertIn("with due_window as materialized", normalized_sql)
        self.assertIn("stores.update_active = true", due_sql)
        self.assertIn("store_items.is_boardgame = true", due_sql)
        self.assertIn("store_items.is_boardgame_confirmed = true", due_sql)
        self.assertIn("store_items.item_id is not null", due_sql)
        self.assertIn("store_items.source_url <> ''", due_sql)
        self.assertIn("store_items.listing_status = 'listed'", due_sql)
        self.assertIn("store_items.store_active = true", due_sql)
        self.assertIn("store_items.availability <> 'unavailable'", due_sql)
        self.assertIn("store_items.next_update_at <= now()", due_sql)
        self.assertEqual(due_sql.count("store_items.next_update_at <= now()"), 2)
        self.assertIn("store_items.availability = 'unavailable' and (lower(trim(stores.platform)) = 'ml_affiliate'", due_sql)
        self.assertIn("store_items.update_lease_expires_at <= now()", due_sql)
        self.assertIn("store_item_update_store_cooldown", due_sql)
        self.assertIn("cooldown.store_id = store_items.store_id", due_sql)
        self.assertIn("order by store_items.next_update_at, store_items.id limit 256", due_sql)
        self.assertIn("order by random() for update of store_items skip locked limit 1", scheduled_sql)
        outer_target_sql, lateral_join, candidate_sql = target_sql.partition("cross join lateral (")
        self.assertEqual(lateral_join, "cross join lateral (", "Select the oldest item inside its scheduled store")
        recovery, available = outer_target_sql.split("union all", 1)
        self.assertIn("scheduled.availability = 'unavailable'", recovery)
        self.assertIn("lower(trim(stores.platform)) = 'ml_affiliate'", recovery)
        self.assertEqual(available.strip(), "select candidate.id, candidate.next_update_at from scheduled")
        target_sql, candidate_alias, outer_remainder = candidate_sql.rpartition(") candidate")
        self.assertEqual(candidate_alias, ") candidate")
        self.assertEqual(outer_remainder.strip(), "")
        self.assertIn("select store_items.id, store_items.next_update_at from store_items", target_sql)
        self.assertIn("join stores on stores.id = store_items.store_id", target_sql)
        self.assertIn("where store_items.store_id = scheduled.store_id", target_sql)
        self.assertIn("stores.update_active = true", target_sql)
        self.assertIn("store_items.is_boardgame = true", target_sql)
        self.assertIn("store_items.is_boardgame_confirmed = true", target_sql)
        self.assertIn("store_items.item_id is not null", target_sql)
        self.assertIn("store_items.source_url <> ''", target_sql)
        self.assertIn("store_items.listing_status = 'listed'", target_sql)
        self.assertIn("store_items.store_active = true", target_sql)
        self.assertIn("store_items.availability <> 'unavailable'", target_sql)
        self.assertIn("store_items.update_lease_token is null", target_sql)
        self.assertIn("store_items.update_lease_expires_at <= now()", target_sql)
        self.assertNotIn("and store_items.next_update_at <= now()", target_sql)
        self.assertIn("order by store_items.refreshed_date asc, store_items.id asc", target_sql)
        self.assertTrue(
            target_sql.strip().endswith(
                "order by store_items.refreshed_date asc, store_items.id asc "
                "for update of store_items skip locked limit 1"
            )
        )
        self.assertIn("when store_items.id = target.id then scheduled.next_update_at", normalized_sql)
        self.assertIn("else target.next_update_at", normalized_sql)
        self.assertIn(
            "update_lease_token = case when store_items.id = target.id then %s::uuid "
            "else store_items.update_lease_token end",
            normalized_sql,
        )
        self.assertIn("select id from updated where id = target_id", normalized_sql)
        self.assertEqual(
            claim_params,
            ([], "continuous", [], [], "continuous", [], "ee2bf2df-2330-430b-8f65-ad41dad4dc62", 300),
        )
        self.assertEqual(claim.record.store_item_id, 777)

    def test_claim_due_store_item_update_target_skips_only_failed_items_still_in_backoff(self):
        connection = FakeConnection(
            fetchone_rows=[
                (777,),
                confirmed_store_item_row(store_item_id=777),
                ("Example", "woocommerce", 0, 2, "example.mx"),
                (91,),
            ]
        )
        repository = DiscoveryRepository(connection)

        repository.claim_due_store_item_update(
            worker_name="continuous",
            worker_id="worker-1",
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            lease_seconds=300,
        )

        claim_sql = " ".join(connection.cursor_instance.executions[0][0].casefold().split())
        _before_target, remainder = claim_sql.split("), target as (", 1)
        target_sql, _updated_sql = remainder.split("), updated as (", 1)
        _outer_target_sql, lateral_join, candidate_sql = target_sql.partition("cross join lateral (")
        self.assertEqual(lateral_join, "cross join lateral (")
        target_sql, candidate_alias, _outer_remainder = candidate_sql.rpartition(") candidate")
        self.assertEqual(candidate_alias, ") candidate")
        self.assertIn(
            "and ( store_items.consecutive_update_failures = 0 "
            "or store_items.next_update_at is null "
            "or store_items.next_update_at <= now() )",
            target_sql,
        )
        self.assertEqual(target_sql.count("store_items.next_update_at <= now()"), 1)

    def test_claim_due_store_item_update_preserves_due_slot_when_scheduled_row_is_stalest(self):
        connection = FakeConnection(
            fetchone_rows=[
                (501,),
                confirmed_store_item_row(),
                ("Example", "woocommerce", 0, 2, "example.mx"),
                (91,),
            ]
        )
        repository = DiscoveryRepository(connection)

        claim = repository.claim_due_store_item_update(
            worker_name="continuous",
            worker_id="worker-1",
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            lease_seconds=300,
        )

        claim_sql = " ".join(connection.cursor_instance.executions[0][0].casefold().split())
        self.assertEqual(claim_sql.count("update store_items"), 1)
        self.assertIn(
            "when scheduled.id = target.id then store_items.next_update_at",
            claim_sql,
        )
        self.assertIn("where store_items.id in (scheduled.id, target.id)", claim_sql)
        self.assertEqual(claim.record.store_item_id, 501)

    def test_successful_update_clears_only_its_store_cooldown(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        repository = DiscoveryRepository(connection)
        record = confirmed_store_item_record()

        repository.complete_claimed_store_item_update(
            record,
            replace(record),
            attempt_id=91,
            job_id=17,
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            run_id="continuous:test",
            worker_id="worker-1",
            worker_name="continuous",
        )

        completion_sql = " ".join(connection.cursor_instance.executions[0][0].casefold().split())
        self.assertIn("next_update_at = null", completion_sql)
        self.assertIn("last_update_attempt_at = clock_timestamp()", completion_sql)
        cooldown_updates = [
            (sql, params)
            for sql, params in connection.cursor_instance.executions
            if "store_item_update_store_cooldown" in sql.casefold()
        ]
        self.assertEqual(len(cooldown_updates), 1)
        sql, params = cooldown_updates[0]
        self.assertIn("blocked_until = null", " ".join(sql.casefold().split()))
        self.assertIn("consecutive_429s = 0", " ".join(sql.casefold().split()))
        self.assertIn("store_id = %s", " ".join(sql.casefold().split()))
        self.assertEqual(params, ("continuous", 12))

    def test_successful_claimed_update_persists_and_logs_changed_image(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        repository = DiscoveryRepository(connection)
        existing_record = replace(
            confirmed_store_item_record(),
            image_url="https://cdn.example.mx/catan-old.webp",
        )
        refreshed_record = replace(
            existing_record,
            image_url="https://cdn.example.mx/catan-current.webp",
        )

        result = repository.complete_claimed_store_item_update(
            existing_record,
            refreshed_record,
            attempt_id=91,
            job_id=17,
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            run_id="continuous:test",
            worker_id="worker-1",
            worker_name="continuous",
        )

        update_sql, update_params = connection.cursor_instance.executions[0]
        self.assertIn("image_url = %s", " ".join(update_sql.casefold().split()))
        self.assertIn("https://cdn.example.mx/catan-current.webp", update_params)
        change_entries = [
            (sql, params)
            for sql, params in connection.cursor_instance.executions
            if "insert into store_item_update_change_log" in sql.casefold()
        ]
        self.assertEqual(len(change_entries), 1)
        _change_sql, change_params = change_entries[0]
        self.assertEqual(change_params[3], "image_url")
        self.assertEqual(json.loads(change_params[4]), "https://cdn.example.mx/catan-old.webp")
        self.assertEqual(json.loads(change_params[5]), "https://cdn.example.mx/catan-current.webp")
        self.assertTrue(result.changed)

    def test_removed_listing_at_enrolled_store_clears_its_consumed_due_slot(self):
        connection = FakeConnection(fetchone_rows=[("unavailable",)])
        repository = DiscoveryRepository(connection)
        repository.deactivate_claimed_store_item_update(
            confirmed_store_item_record(),
            attempt_id=91, job_id=17, lease_token="token", run_id="continuous:test",
            worker_id="worker-1", worker_name="continuous", clear_schedule=True,
        )

        source_update, _ = connection.cursor_instance.executions[0]
        self.assertIn("next_update_at = null", source_update)
        self.assertNotIn("store_active = false", source_update)

    def test_deactivate_claimed_store_item_update_completes_claim_lifecycle(self):
        connection = FakeConnection(fetchone_rows=[("out_of_stock",)])
        repository = DiscoveryRepository(connection)

        repository.deactivate_claimed_store_item_update(
            confirmed_store_item_record(),
            attempt_id=91,
            job_id=17,
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            run_id="continuous:test",
            worker_id="worker-1",
            worker_name="continuous",
        )

        self.assertEqual(len(connection.cursor_instance.executions), 5)
        source_update, source_params = connection.cursor_instance.executions[0]
        normalized_source_update = " ".join(source_update.casefold().split())
        self.assertIn("availability = 'unavailable'", normalized_source_update)
        self.assertNotIn("store_active", normalized_source_update)
        self.assertIn("for update", normalized_source_update)
        self.assertIn("update_lease_token = null", normalized_source_update)
        self.assertIn("update_lease_expires_at = null", normalized_source_update)
        self.assertIn("consecutive_update_failures = 0", normalized_source_update)
        self.assertIn("last_update_error = ''", normalized_source_update)
        self.assertEqual(
            source_params,
            (501, "ee2bf2df-2330-430b-8f65-ad41dad4dc62"),
        )

        change_log, change_params = connection.cursor_instance.executions[1]
        self.assertIn("insert into store_item_update_change_log", change_log.casefold())
        self.assertEqual(change_params, (17, "continuous:test", 501, '"out_of_stock"', '"unavailable"'))

        attempt_update, attempt_params = connection.cursor_instance.executions[2]
        normalized_attempt_update = " ".join(attempt_update.casefold().split())
        self.assertIn("status = 'deactivated'", normalized_attempt_update)
        self.assertIn("changed = %s", normalized_attempt_update)
        self.assertEqual(attempt_params, (True, 91))

        worker_update, worker_params = connection.cursor_instance.executions[3]
        normalized_worker_update = " ".join(worker_update.casefold().split())
        self.assertIn("update store_item_update_worker_state", normalized_worker_update)
        self.assertNotIn("status =", normalized_worker_update)
        self.assertNotIn("current_store_item_id", normalized_worker_update)
        self.assertIn("last_success_at = now()", normalized_worker_update)
        self.assertEqual(worker_params, ("continuous", "worker-1"))

        job_update, job_params = connection.cursor_instance.executions[4]
        normalized_job_update = " ".join(job_update.casefold().split())
        self.assertIn("scanned_items = scanned_items + 1", normalized_job_update)
        self.assertIn("updated_items = updated_items + %s", normalized_job_update)
        self.assertEqual(job_params, (1, 17))
        self.assertEqual(connection.commits, 1)

    def test_new_item_candidates_do_not_assign_an_update_schedule(self):
        insert_sql = " ".join(_insert_item_candidate_sql().casefold().split())

        self.assertNotIn("next_update_at", insert_sql)

    def test_interrupted_updates_keep_a_fifteen_minute_recovery_backoff(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)

        repository.recover_interrupted_continuous_updates()

        recovery_sql = " ".join(connection.cursor_instance.executions[0][0].casefold().split())
        self.assertIn("next_update_at = greatest(coalesce(next_update_at, now()), now() + interval '15 minutes')", recovery_sql)
        self.assertIn("last_update_attempt_at = clock_timestamp()", recovery_sql)

    def test_woocommerce_429_upserts_store_cooldown_with_failed_item(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        repository = DiscoveryRepository(connection)
        blocked_until = datetime(2026, 8, 4, 18, 15, tzinfo=timezone.utc)

        repository.fail_claimed_store_item_update(
            confirmed_store_item_record(),
            attempt_id=91,
            error="HTTP 429",
            http_status=429,
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            next_update_at=blocked_until,
            store_blocked_until=blocked_until,
            worker_id="worker-1",
            worker_name="continuous",
            job_id=17,
            platform="woocommerce",
        )

        failure_sql = " ".join(connection.cursor_instance.executions[0][0].casefold().split())
        self.assertIn("last_update_attempt_at = clock_timestamp()", failure_sql)
        cooldown_writes = [
            (sql, params)
            for sql, params in connection.cursor_instance.executions
            if "store_item_update_store_cooldown" in sql.casefold()
        ]
        self.assertEqual(len(cooldown_writes), 1)
        sql, params = cooldown_writes[0]
        normalized_sql = " ".join(sql.casefold().split())
        self.assertIn("insert into store_item_update_store_cooldown", normalized_sql)
        self.assertIn("on conflict (worker_name, store_id)", normalized_sql)
        self.assertIn("consecutive_429s = store_item_update_store_cooldown.consecutive_429s + 1", normalized_sql)
        self.assertEqual(params, ("continuous", 12, blocked_until))

    def test_non_rate_limited_platform_failure_does_not_write_store_cooldown(self):
        connection = FakeConnection(fetchone_rows=[(501,)])
        repository = DiscoveryRepository(connection)

        repository.fail_claimed_store_item_update(
            confirmed_store_item_record(),
            attempt_id=91,
            error="HTTP 429",
            http_status=429,
            lease_token="ee2bf2df-2330-430b-8f65-ad41dad4dc62",
            next_update_at=datetime(2026, 8, 4, 18, 15, tzinfo=timezone.utc),
            store_blocked_until=None,
            worker_id="worker-1",
            worker_name="continuous",
            job_id=17,
            platform="custom",
        )

        self.assertFalse(
            any(
                "store_item_update_store_cooldown" in sql.casefold()
                for sql, _params in connection.cursor_instance.executions
            )
        )

    def test_connect_database_maps_pgsslmode_no_verify_to_psycopg_require(self):
        with (
            patch("psycopg.connect", return_value="connection") as connect,
            patch.dict(os.environ, {"PGSSLMODE": "no-verify", "PGOPTIONS": ""}),
        ):
            connection = connect_database("postgresql://ludora")

        self.assertEqual(connection, "connection")
        connect.assert_called_once_with(
            "postgresql://ludora", sslmode="require", connect_timeout=2, options="-c statement_timeout=30000"
        )

    def test_connect_database_rewrites_url_sslmode_no_verify(self):
        with (
            patch("psycopg.connect") as connect,
            patch.dict(os.environ, {"PGSSLMODE": "no-verify", "PGOPTIONS": "-c search_path=existing"}),
        ):
            connect_database("postgresql://ludora.example/db?sslmode=no-verify&application_name=ludora")

        connect.assert_called_once_with(
            "postgresql://ludora.example/db?sslmode=require&application_name=ludora",
            connect_timeout=2,
            options="-c search_path=existing -c statement_timeout=30000",
        )

    def test_connect_database_applies_the_worker_deadline_without_losing_url_options(self):
        database_url = "postgresql://ludora/db?options=-c%20search_path%3Dcustom%20-c%20statement_timeout%3D0"

        with (
            patch("psycopg.connect") as connect,
            patch.dict(os.environ, {"PGSSLMODE": "", "PGOPTIONS": "-c search_path=outside"}),
        ):
            connect_database(database_url, statement_timeout_ms=10_000)

        connect.assert_called_once_with(
            database_url, connect_timeout=2, options="-c search_path=custom -c statement_timeout=0 -c statement_timeout=10000"
        )

    def test_upsert_store_candidate_writes_dirty_store_record(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        record = StoreRecord(
            store_name="Example",
            canonical_domain="example.mx",
            website_url="https://example.mx/",
            instagram_url="https://instagram.com/example",
            facebook_url="https://facebook.com/example",
            city="Ciudad de Mexico",
            state="CDMX",
            country="Mexico",
            store_logo="https://example.mx/logo.png",
            status="ACCEPTED",
            confidence=0.91,
            source_queries=["juegos de mesa mexico"],
            evidence=["boardgame", "online_store", "mexico"],
        )

        repository.upsert_store_candidate(record)

        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        self.assertIn("insert into discovery_store_candidates", normalized_sql)
        for column_name in StoreRecord.output_fields():
            self.assertIn(column_name, normalized_sql)
        for audit_column_name in ["accepted", "reasons", "title", "description"]:
            self.assertNotIn(audit_column_name, normalized_sql)
        self.assertEqual(params[0], "Example")
        self.assertEqual(params[1], "example.mx")
        self.assertEqual(params[2], "https://example.mx/")
        self.assertEqual(params[3], "https://instagram.com/example")
        self.assertEqual(params[4], "https://facebook.com/example")
        self.assertEqual(params[5], "Ciudad de Mexico")
        self.assertEqual(params[6], "CDMX")
        self.assertEqual(params[7], "Mexico")
        self.assertEqual(params[8], "https://example.mx/logo.png")
        self.assertEqual(params[9], "ACCEPTED")
        self.assertEqual(params[10], 0.91)
        self.assertEqual(json.loads(params[11]), ["juegos de mesa mexico"])
        self.assertEqual(json.loads(params[12]), ["boardgame", "online_store", "mexico"])
        self.assertEqual(connection.commits, 1)

    def test_upsert_item_candidate_writes_dirty_item_record(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/collections/juegos",
            title="Catan",
            publisher="Devir",
            description="Juego base",
            item_id=None,
            item_type="base_game",
            min_players=3,
            max_players=4,
            min_minutes=60,
            max_minutes=90,
            min_age=10,
            language="es",
            language_source="product_highlights",
            language_evidence="Highlights: 10+ 3-4 jugadores 60-90 min Español",
            image_url="https://example.mx/catan.jpg",
            raw_price="$899",
            price="899.00",
            price_source="json_ld_offer",
            currency="MXN",
            availability="available",
            availability_source="json_ld_offer",
            store_sku="CATAN-ES",
            raw_payload={"json_ld": {"name": "Catan"}},
            is_boardgame=True,
            is_boardgame_confirmed=False,
            category_confidence=0.87,
            classification_reasons=["player count found", "boardgame category found"],
        )

        result = repository.upsert_item_candidate(record)

        sql, params = connection.cursor_instance.executions[2]
        self.assertEqual(sql.count("%s"), len(params))
        self.assertIn("insert into store_items", sql.casefold())
        self.assertIn("store_active", sql.casefold())
        self.assertNotIn("on conflict (store_id, source_url)", sql.casefold())
        self.assertNotIn("title = excluded.title", sql.casefold())
        self.assertNotIn("on conflict (store_id, source_url, title)", sql.casefold())
        self.assertNotIn("discovery_listing_candidates", sql.casefold())
        for column_name in [
            "source_listing_url",
            "image_url",
            "item_type",
            "min_minutes",
            "max_minutes",
            "min_age",
            "currency",
            "store_sku",
            "raw_payload",
            "price_source",
            "availability_source",
            "is_boardgame",
            "is_boardgame_confirmed",
            "category_confidence",
            "classification_reasons",
            "language_source",
            "language_evidence",
            "last_seen_at",
            "refreshed_date",
        ]:
            self.assertIn(column_name, sql.casefold())
        self.assertEqual(params[0], 12)
        self.assertEqual(params[2], "https://example.mx/collections/juegos")
        self.assertEqual(params[3], "Catan")
        self.assertEqual(params[4], "Catan")
        self.assertEqual(params[5], "Devir")
        self.assertEqual(params[8], "base_game")
        self.assertEqual(params[14], "es")
        self.assertEqual(params[15], "product_highlights")
        self.assertEqual(params[16], "Highlights: 10+ 3-4 jugadores 60-90 min Español")
        self.assertEqual(params[17], "https://example.mx/catan.jpg")
        self.assertEqual(params[19], "$899")
        self.assertEqual(params[20], "899.00")
        self.assertEqual(params[21], "json_ld_offer")
        self.assertEqual(params[22], "MXN")
        self.assertEqual(params[24], "json_ld_offer")
        self.assertEqual(params[25], "CATAN-ES")
        self.assertEqual(json.loads(params[26]), {"json_ld": {"name": "Catan"}})
        self.assertEqual(params[27], True)
        self.assertEqual(params[28], False)
        self.assertEqual(params[29], 0.87)
        self.assertEqual(json.loads(params[30]), ["player count found", "boardgame category found"])
        self.assertEqual(connection.commits, 1)
        self.assertTrue(result.created)

    def test_upsert_item_candidate_sanitizes_null_characters_from_jsonb_values(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        record = DiscoveryItemCandidateRecord(
            store_id=17,
            source_url="https://chocitajuegos.com/juego/sabika/",
            title="SABIKA",
            raw_payload={
                "json_ld": {
                    "description": "A complete board game\x00 for two to four players.",
                },
                "nested": ["safe", {"detail\x00": "value\x00"}],
            },
            is_boardgame=True,
            category_confidence=0.99,
            classification_reasons=[
                'AI classifier: The payload describes "Sabika" as a complete board game (\x00not an accessory).'
            ],
        )

        repository.upsert_item_candidate(record)

        _sql, params = connection.cursor_instance.executions[2]
        self.assertEqual(
            json.loads(params[26]),
            {
                "json_ld": {
                    "description": "A complete board game for two to four players.",
                },
                "nested": ["safe", {"detail": "value"}],
            },
        )
        self.assertEqual(
            json.loads(params[30]),
            ['AI classifier: The payload describes "Sabika" as a complete board game (not an accessory).'],
        )
        self.assertNotIn("\\u0000", params[26])
        self.assertNotIn("\\u0000", params[30])

    def test_upsert_tutorial_link_inserts_candidate_when_item_url_is_new(self):
        connection = FakeConnection(fetchone_rows=[None, (101,)])
        repository = DiscoveryRepository(connection)

        result = repository.upsert_tutorial_link(
            item_id=77,
            url="https://www.tiktok.com/@lacaravanacdmx/video/7552741217180716308",
            title="Como jugar Catan #juegosdemesa",
            language="es",
            source="tiktok",
            status="candidate",
        )

        self.assertEqual(result, TutorialLinkUpsertResult(tutorial_link_id=101, action="inserted"))
        select_sql, select_params = connection.cursor_instance.executions[0]
        insert_sql, insert_params = connection.cursor_instance.executions[1]
        self.assertIn("from tutorial_links", select_sql.casefold())
        self.assertIn("item_id = %s", select_sql.casefold())
        self.assertIn("url = %s", select_sql.casefold())
        self.assertEqual(select_params, (77, "https://www.tiktok.com/@lacaravanacdmx/video/7552741217180716308"))
        self.assertIn("insert into tutorial_links", insert_sql.casefold())
        self.assertIn("returning id", insert_sql.casefold())
        self.assertEqual(
            insert_params,
            (
                77,
                "https://www.tiktok.com/@lacaravanacdmx/video/7552741217180716308",
                "Como jugar Catan #juegosdemesa",
                "es",
                "tiktok",
                "candidate",
            ),
        )
        self.assertEqual(connection.commits, 1)

    def test_registers_store_item_discovery_log_start_and_completion(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        started_at = datetime(2026, 7, 5, 10, 0, tzinfo=timezone.utc)
        completed_at = datetime(2026, 7, 5, 10, 5, tzinfo=timezone.utc)

        repository.start_store_item_discovery_log(
            run_id="run-123",
            store_id=12,
            website_url="https://example.mx/",
            started_at=started_at,
        )
        repository.update_store_item_discovery_progress(
            run_id="run-123",
            new_items=2,
            items_discovered=4,
            confirmed_boardgames=1,
            confirmed_non_boardgames=1,
            unconfirmed_boardgames=1,
            unconfirmed_non_boardgames=1,
        )
        repository.complete_store_item_discovery_log(
            run_id="run-123",
            status="completed",
            completed_at=completed_at,
            new_items=3,
            items_discovered=5,
            confirmed_boardgames=2,
            confirmed_non_boardgames=1,
            unconfirmed_boardgames=1,
            unconfirmed_non_boardgames=1,
            error="",
        )

        insert_sql, insert_params = connection.cursor_instance.executions[0]
        progress_sql, progress_params = connection.cursor_instance.executions[1]
        update_sql, update_params = connection.cursor_instance.executions[2]
        self.assertIn("insert into job_store_item_discovery_log", insert_sql.casefold())
        self.assertIn("run_id", insert_sql.casefold())
        self.assertIn("started_at", insert_sql.casefold())
        self.assertEqual(
            insert_params,
            ("run-123", 12, "https://example.mx/", "running", "", started_at, None, 0, 0, 0, 0, 0, 0),
        )
        self.assertIn("update job_store_item_discovery_log", progress_sql.casefold())
        self.assertIn("items_discovered = %s", progress_sql.casefold())
        self.assertIn("confirmed_boardgames = %s", progress_sql.casefold())
        self.assertEqual(progress_params, (2, 4, 1, 1, 1, 1, "run-123"))
        self.assertIn("update job_store_item_discovery_log", update_sql.casefold())
        self.assertIn("completed_at = %s", update_sql.casefold())
        self.assertIn("new_items = %s", update_sql.casefold())
        self.assertIn("unconfirmed_non_boardgames = %s", update_sql.casefold())
        self.assertEqual(update_params, ("completed", "", completed_at, 3, 5, 2, 1, 1, 1, "run-123"))
        self.assertEqual(connection.commits, 3)

    def test_reaped_store_finalization_inserts_missing_row_and_preserves_existing_counters(self):
        connection = FakeConnection(fetchone_rows=[(91,)])
        repository = DiscoveryRepository(connection)
        ended = datetime(2026, 9, 23, 10, 0, tzinfo=timezone.utc)

        updated = repository.finalize_store_item_discovery_after_child_exit(
            run_id="batch:12", store_id=12, website_url="https://example.mx/",
            completed_at=ended, status="failed", error="child stalled",
        )

        self.assertTrue(updated)
        sql, params = connection.cursor_instance.executions[0]
        normalized = " ".join(sql.casefold().split())
        self.assertIn("insert into job_store_item_discovery_log", normalized)
        self.assertIn("on conflict (run_id) do update", normalized)
        self.assertIn("status = 'running'", normalized)
        self.assertIn("store_id = excluded.store_id", normalized)
        self.assertNotIn("set new_items", normalized)
        self.assertNotIn("items_discovered = excluded", normalized)
        self.assertEqual(params[:5], ("batch:12", 12, "https://example.mx/", "failed", "child stalled"))
        self.assertEqual(connection.commits, 1)

    def test_lists_only_discovery_enabled_store_item_discovery_sources_by_default(self):
        connection = FakeConnection(fetchall_rows=[[]])
        repository = DiscoveryRepository(connection)

        repository.list_store_item_discovery_sources()

        sql, params = connection.cursor_instance.executions[0]
        self.assertIn("where stores.discovery_active = true", sql.casefold())
        self.assertEqual(params, [])

    def test_lists_store_item_discovery_sources_for_selected_stores(self):
        connection = FakeConnection(
            fetchall_rows=[
                [
                    (12, "Alpha Games", "https://alpha.mx/", "shopify"),
                    (34, "Beta Games", "https://beta.mx/", "custom"),
                ]
            ]
        )
        repository = DiscoveryRepository(connection)

        stores = repository.list_store_item_discovery_sources(store_ids=[12, 34])

        sql, params = connection.cursor_instance.executions[0]
        self.assertIn("from stores", sql.casefold())
        self.assertIn("where stores.id in (%s, %s)", sql.casefold())
        self.assertNotIn("stores.active = true", sql.casefold())
        self.assertNotIn("stores.discovery_active", sql.casefold())
        self.assertNotIn("stores.update_active", sql.casefold())
        self.assertIn("store_items.raw_payload::text ilike '%%shopify%%'", sql.casefold())
        self.assertEqual(params, [12, 34])
        self.assertEqual([store.store_id for store in stores], [12, 34])
        self.assertEqual(stores[0].store_name, "Alpha Games")
        self.assertEqual(stores[0].website_url, "https://alpha.mx/")
        self.assertEqual(stores[0].platform, "shopify")

    def test_registers_store_item_update_log_start_and_completion(self):
        connection = FakeConnection(fetchone_rows=[(99,)])
        repository = DiscoveryRepository(connection)
        completed_at = datetime(2026, 7, 5, 10, 5, tzinfo=timezone.utc)

        job_id = repository.start_store_item_update_log(run_id="run-123", store_id=12)
        repository.complete_store_item_update_log(
            job_id=job_id,
            status="completed",
            completed_at=completed_at,
            scanned_items=5,
            updated_items=3,
            error="",
        )

        insert_sql, insert_params = connection.cursor_instance.executions[0]
        update_sql, update_params = connection.cursor_instance.executions[1]
        self.assertEqual(job_id, 99)
        self.assertIn("insert into job_store_item_update_log", insert_sql.casefold())
        self.assertIn("returning id", insert_sql.casefold())
        self.assertIn("store_id", insert_sql.casefold())
        self.assertEqual(insert_params, ("run-123", 12, "running", "", None, 0, 0))
        self.assertIn("update job_store_item_update_log", update_sql.casefold())
        self.assertIn("completed_at = %s", update_sql.casefold())
        self.assertIn("scanned_items = %s", update_sql.casefold())
        self.assertIn("updated_items = %s", update_sql.casefold())
        self.assertEqual(update_params, ("completed", "", completed_at, 5, 3, 99))
        self.assertEqual(connection.commits, 2)

    def test_updates_store_item_update_progress(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)

        repository.update_store_item_update_progress(
            job_id=99,
            scanned_items=5,
            updated_items=3,
        )

        update_sql, update_params = connection.cursor_instance.executions[0]
        normalized_sql = " ".join(update_sql.casefold().split())
        self.assertIn("update job_store_item_update_log", normalized_sql)
        self.assertIn("scanned_items = %s", normalized_sql)
        self.assertIn("updated_items = %s", normalized_sql)
        self.assertIn("updated_at = now()", normalized_sql)
        self.assertEqual(update_params, (5, 3, 99))
        self.assertEqual(connection.commits, 1)

    def test_failed_store_item_update_completion_preserves_persisted_progress(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        completed_at = datetime(2026, 7, 5, 10, 5, tzinfo=timezone.utc)

        repository.complete_store_item_update_log(
            job_id=99,
            status="failed",
            completed_at=completed_at,
            error="update failed",
        )

        update_sql, update_params = connection.cursor_instance.executions[0]
        normalized_sql = " ".join(update_sql.casefold().split())
        self.assertIn("update job_store_item_update_log", normalized_sql)
        self.assertNotIn("scanned_items =", normalized_sql)
        self.assertNotIn("updated_items =", normalized_sql)
        self.assertEqual(update_params, ("failed", "update failed", completed_at, 99))
        self.assertEqual(connection.commits, 1)

    def test_refreshes_write_history_from_locked_and_persisted_prices(self):
        lease_token = "00000000-0000-0000-0000-000000000123"
        existing = replace(confirmed_store_item_record(), price="799.00")
        for method, kwargs in (
            ("update_item_candidate_price_availability", {}),
            ("update_item_candidate_with_change_log", {"job_id": 99, "run_id": "run-123"}),
            ("complete_claimed_store_item_update", {
                "attempt_id": 91, "job_id": 99, "lease_token": lease_token,
                "run_id": "run-123", "worker_id": "worker-1", "worker_name": "worker",
            }),
        ):
            with self.subTest(method=method):
                connection = FakeConnection(fetchone_rows=[(501,)])
                repository = DiscoveryRepository(connection)
                result = getattr(repository, method)(existing, replace(existing), **kwargs)

                # Under a fake connection, verify the SQL contract that history uses the
                # persisted prices instead of the two identical in-memory snapshots.
                refresh_sql, refresh_params = connection.cursor_instance.executions[0]
                sql = " ".join(refresh_sql.casefold().split())
                self.assertIn("insert into store_item_price_history (store_item_id, price)", sql)
                self.assertRegex(sql, r"select id, price from store_items where id = %s.*for no key update")
                self.assertIn("from previous", sql)
                self.assertIn("returning si.id, si.price, previous.price as previous_price", sql)
                self.assertIn("select id, price from refreshed", sql)
                self.assertIn("where price is not null and price is distinct from previous_price", sql)
                self.assertEqual(refresh_params[0], 501)
                if method == "complete_claimed_store_item_update":
                    self.assertIn("and update_lease_token = %s::uuid and update_lease_expires_at > clock_timestamp() for no key update", sql)
                    self.assertEqual(refresh_params[1], lease_token)
                    self.assertIn("update_lease_token = null", sql)
                    self.assertIn("last_update_attempt_at = clock_timestamp()", sql)
                self.assertEqual(connection.commits, 1)
                self.assertFalse(result.changed)

    def test_claimed_refresh_records_lease_loss_without_success_writes(self):
        connection = FakeConnection(fetchone_rows=[None])
        repository = DiscoveryRepository(connection)
        stale_token = "00000000-0000-0000-0000-000000000123"
        existing = replace(confirmed_store_item_record(), price="799.00")

        with self.assertRaisesRegex(RuntimeError, "Store item 501 update lease was lost"):
            repository.complete_claimed_store_item_update(
                existing,
                replace(existing, price="699.00"),
                attempt_id=91,
                job_id=99,
                lease_token=stale_token,
                run_id="run-123",
                worker_id="worker-1",
                worker_name="worker",
            )

        statements = connection.cursor_instance.executions
        self.assertEqual(len(statements), 3)
        (refresh_sql, refresh_params), (attempt_sql, attempt_params), (worker_sql, worker_params) = statements
        self.assertIn("select id from refreshed", refresh_sql)
        self.assertEqual(refresh_params[:2], (501, stale_token))
        self.assertIn("update store_item_update_attempt_log", attempt_sql)
        self.assertIn("set status = 'lease_lost'", attempt_sql)
        self.assertEqual(attempt_params, (91,))
        self.assertIn("update store_item_update_worker_state", worker_sql)
        self.assertIn("set last_failure_at = now()", worker_sql)
        self.assertEqual(worker_params, ("worker", "worker-1"))
        self.assertEqual(connection.commits, 1)

    def test_failed_refresh_write_rolls_back_before_the_connection_is_reused(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        existing = confirmed_store_item_record()

        with patch.object(connection.cursor_instance, "execute", side_effect=RuntimeError("write failed")):
            with self.assertRaisesRegex(RuntimeError, "write failed"):
                repository.update_item_candidate_price_availability(existing, replace(existing, price="799.00"))

        self.assertEqual(connection.rollbacks, 1)
        self.assertEqual(connection.commits, 0)

    def test_updates_item_candidate_and_logs_image_title_price_and_availability_refresh_fields(self):
        connection = FakeConnection(fetchone_rows=[(56,)])
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/sitemap.xml",
            title="Catan",
            publisher="Devir",
            description="Juego base",
            item_id=77,
            raw_price="$899",
            price="899.00",
            availability="available",
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        refreshed_record = replace(
            existing_record,
            title="Catan Nueva Edicion",
            original_title="Catan Edicion 2026",
            description="Updated detail page text",
            image_url="https://example.mx/catan-new.jpg",
            raw_price="$799",
            price="799.00",
            price_source="json_ld_offer",
            currency="USD",
            availability="out_of_stock",
            availability_source="generic_text",
        )

        result = repository.update_item_candidate_with_change_log(
            existing_record,
            refreshed_record,
            job_id=99,
            run_id="run-123",
        )

        self.assertEqual(result.candidate_id, 56)
        self.assertFalse(result.created)
        update_sql, update_params = connection.cursor_instance.executions[0]
        change_entries = connection.cursor_instance.executions[1:]
        self.assertIn("update store_items", update_sql.casefold())
        self.assertIn("title = %s", update_sql.casefold())
        self.assertNotIn("description = %s", update_sql.casefold())
        self.assertIn("image_url = %s", update_sql.casefold())
        self.assertIn("refreshed_date = now()", update_sql.casefold())
        self.assertNotIn("last_updated = now()", update_sql.casefold())
        self.assertIn("next_update_at = null", update_sql.casefold())
        self.assertEqual(update_params[0], 56)
        self.assertEqual(len(change_entries), 9)
        self.assertEqual(connection.commits, 1)
        self.assertTrue(result.changed)
        logged_fields = [params[3] for _sql, params in change_entries]
        self.assertEqual(
            logged_fields,
            [
                "original_title",
                "title",
                "image_url",
                "raw_price",
                "price",
                "price_source",
                "currency",
                "availability",
                "availability_source",
            ],
        )
        for sql, params in change_entries:
            self.assertIn("insert into store_item_update_change_log", sql.casefold())
            self.assertEqual(params[0], 99)
            self.assertEqual(params[1], "run-123")
            self.assertEqual(params[2], 56)
        self.assertEqual(json.loads(change_entries[0][1][4]), "Catan")
        self.assertEqual(json.loads(change_entries[0][1][5]), "Catan Edicion 2026")
        self.assertEqual(json.loads(change_entries[1][1][4]), "Catan")
        self.assertEqual(json.loads(change_entries[1][1][5]), "Catan Nueva Edicion")
        self.assertEqual(json.loads(change_entries[2][1][4]), "")
        self.assertEqual(json.loads(change_entries[2][1][5]), "https://example.mx/catan-new.jpg")
        self.assertEqual(json.loads(change_entries[3][1][4]), "$899")
        self.assertEqual(json.loads(change_entries[3][1][5]), "$799")
        self.assertEqual(json.loads(change_entries[4][1][4]), "899.00")
        self.assertEqual(json.loads(change_entries[4][1][5]), "799.00")

    def test_update_change_log_compares_price_numerically(self):
        connection = FakeConnection(fetchone_rows=[(56,)])
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            raw_price="$700.00",
            price="700.00",
            availability="available",
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        refreshed_record = replace(existing_record, price="700.0")

        result = repository.update_item_candidate_with_change_log(
            existing_record,
            refreshed_record,
            job_id=99,
            run_id="run-123",
        )

        self.assertEqual(result.candidate_id, 56)
        self.assertFalse(result.changed)
        self.assertEqual(len(connection.cursor_instance.executions), 1)
        update_sql, update_params = connection.cursor_instance.executions[0]
        self.assertIn("update store_items", update_sql.casefold())
        self.assertIn("refreshed_date = now()", update_sql.casefold())
        self.assertNotIn("last_updated = now()", update_sql.casefold())
        self.assertEqual(update_params[0], 56)
        self.assertEqual(connection.commits, 1)

    def test_update_item_candidate_excludes_title_when_disabled(self):
        connection = FakeConnection(fetchone_rows=[(56,)])
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://www.amazon.com.mx/dp/B0TEST1234",
            title="Stored game title",
            raw_price="$899",
            price="899.00",
            availability="available",
            listing_status="LISTED",
            is_boardgame=True,
            is_boardgame_confirmed=True,
        )
        refreshed_record = replace(
            existing_record,
            title="Amazon merchandising title",
            original_title="Amazon source title",
            raw_price="$799",
            price="799.00",
            price_source="amazon_detail",
        )

        result = repository.update_item_candidate_with_change_log(
            existing_record,
            refreshed_record,
            job_id=99,
            run_id="run-amazon",
            include_title=False,
        )

        update_sql, update_params = connection.cursor_instance.executions[0]
        change_entries = connection.cursor_instance.executions[1:]
        self.assertNotIn("title = %s", update_sql.casefold())
        self.assertNotIn("original_title = %s", update_sql.casefold())
        self.assertNotIn("Amazon merchandising title", update_params)
        self.assertNotIn("Amazon source title", update_params)
        self.assertEqual(update_params[:3], (56, "", "$799"))
        self.assertEqual(
            [params[3] for _sql, params in change_entries],
            ["raw_price", "price", "price_source"],
        )
        self.assertTrue(result.changed)
        self.assertEqual(connection.commits, 1)

    def test_update_item_candidate_change_log_requires_store_item_id(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
        )

        with self.assertRaisesRegex(ValueError, "store item id is required"):
            repository.update_item_candidate_with_change_log(
                existing_record,
                existing_record,
                job_id=99,
                run_id="run-123",
            )

        self.assertEqual(connection.cursor_instance.executions, [])
        self.assertEqual(connection.commits, 0)

    def test_mark_item_candidate_inactive_updates_flag_and_logs_change(self):
        connection = FakeConnection(fetchone_rows=[("out_of_stock",)])
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            item_id=77,
            listing_status="LISTED",
            store_active=True,
        )

        result = repository.mark_item_candidate_inactive(
            existing_record,
            job_id=99,
            run_id="run-123",
        )

        self.assertTrue(result.changed)
        self.assertTrue(existing_record.store_active)
        self.assertEqual(existing_record.availability, "unavailable")
        self.assertEqual(len(connection.cursor_instance.executions), 2)
        update_sql, update_params = connection.cursor_instance.executions[0]
        self.assertIn("availability = 'unavailable'", update_sql.casefold())
        self.assertNotIn("store_active", update_sql.casefold())
        self.assertIn("refreshed_date = now()", update_sql.casefold())
        self.assertIn("for update", update_sql.casefold())
        self.assertEqual(update_params, (56,))
        log_sql, log_params = connection.cursor_instance.executions[1]
        self.assertIn("insert into store_item_update_change_log", log_sql.casefold())
        self.assertEqual(log_params[:4], (99, "run-123", 56, "availability"))
        self.assertEqual(json.loads(log_params[4]), "out_of_stock")
        self.assertEqual(json.loads(log_params[5]), "unavailable")
        self.assertEqual(connection.commits, 1)

    def test_mark_item_candidate_inactive_does_not_log_when_already_inactive(self):
        connection = FakeConnection(fetchone_rows=[("unavailable",)])
        repository = DiscoveryRepository(connection)
        existing_record = DiscoveryItemCandidateRecord(
            store_item_id=56,
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            store_active=False,
        )

        result = repository.mark_item_candidate_inactive(existing_record, job_id=99, run_id="run-123")

        self.assertFalse(result.changed)
        self.assertEqual(len(connection.cursor_instance.executions), 1)
        self.assertEqual(connection.commits, 1)

    def test_upsert_tutorial_link_refreshes_existing_item_url(self):
        connection = FakeConnection(fetchone_rows=[(44,), (44,)])
        repository = DiscoveryRepository(connection)

        result = repository.upsert_tutorial_link(
            item_id=77,
            url="https://www.tiktok.com/@lacaravanacdmx/video/7552741217180716308",
            title="Catan en TikTok",
            language="es",
            source="tiktok",
            status="candidate",
        )

        self.assertEqual(result, TutorialLinkUpsertResult(tutorial_link_id=44, action="updated"))
        update_sql, update_params = connection.cursor_instance.executions[1]
        normalized_sql = update_sql.casefold()
        self.assertIn("update tutorial_links", normalized_sql)
        self.assertIn("title = %s", normalized_sql)
        self.assertIn("language = %s", normalized_sql)
        self.assertIn("source = %s", normalized_sql)
        self.assertIn("status = %s", normalized_sql)
        self.assertIn("returning id", normalized_sql)
        self.assertEqual(update_params, ("Catan en TikTok", "es", "tiktok", "candidate", 44))
        self.assertEqual(connection.commits, 1)

    def test_upsert_existing_item_candidate_preserves_listing_status_and_refreshes_data(self):
        connection = FakeConnection(fetchone_rows=[(55, "REJECTED", None, "NONE", "2026-05-01T00:00:00Z")])
        repository = DiscoveryRepository(connection)
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/unknown",
            title="Unknown Product",
            image_url="https://example.mx/products/unknown.jpg",
            raw_price="$100",
            price="100.00",
            availability="available",
        )

        result = repository.upsert_item_candidate(record)

        self.assertEqual(result.candidate_id, 55)
        self.assertFalse(result.should_process)
        self.assertFalse(result.created)
        self.assertEqual(len(connection.cursor_instance.executions), 3)
        sql, params = connection.cursor_instance.executions[2]
        normalized_sql = sql.casefold()
        self.assertIn("update store_items", normalized_sql)
        self.assertIn("last_seen_at = now()", normalized_sql)
        self.assertIn("raw_price = %s", normalized_sql)
        self.assertIn("listing_status = %s", normalized_sql)
        self.assertEqual(params[17], "https://example.mx/products/unknown.jpg")
        self.assertEqual(params[18], "REJECTED")

    def test_upsert_linked_store_item_refreshes_store_item_only(self):
        connection = FakeConnection(fetchone_rows=[(56, "LISTED", 7, "LOCAL", "2026-05-01T00:00:00Z")])
        repository = DiscoveryRepository(connection)
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            source_listing_url="https://example.mx/collections/juegos",
            title="Catan",
            language="es",
            publisher="Devir",
            raw_price="$899",
            price="899.00",
            availability="available",
        )

        result = repository.upsert_item_candidate(record)

        self.assertEqual(result.candidate_id, 56)
        self.assertFalse(result.should_process)
        self.assertFalse(result.created)
        self.assertEqual(result.item_id, 7)
        self.assertEqual(len(connection.cursor_instance.executions), 3)
        candidate_sql, candidate_params = connection.cursor_instance.executions[2]
        self.assertIn("update store_items", candidate_sql.casefold())
        self.assertIn("raw_price = %s", candidate_sql.casefold())
        self.assertEqual(candidate_params[18], "LISTED")
        self.assertEqual(candidate_params[7], 7)

    def test_item_candidate_exists_checks_store_and_source_url(self):
        connection = FakeConnection(fetchone_rows=[(1,)])
        repository = DiscoveryRepository(connection)

        exists = repository.item_candidate_exists(12, "https://example.mx/products/catan")

        self.assertTrue(exists)
        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        self.assertIn("from store_items", normalized_sql)
        self.assertIn("store_id is not distinct from %s", normalized_sql)
        self.assertIn("source_url = %s", normalized_sql)
        self.assertEqual(params, (12, "https://example.mx/products/catan", None, None))
        self.assertEqual(connection.commits, 0)

    def test_discovery_url_exists_returns_the_selected_boolean(self):
        for store_id in (12, None):
            for returned_value in (True, False):
                with self.subTest(store_id=store_id, returned_value=returned_value):
                    connection = FakeConnection(fetchone_rows=[(returned_value,)])

                    exists = DiscoveryRepository(connection).discovery_url_exists(
                        store_id, "https://example.mx/products/catan"
                    )

                    self.assertIs(exists, returned_value)
                    self.assertEqual(connection.commits, 0)
                    self.assertEqual(connection.rollbacks, 0)

    def test_discovery_url_exists_finds_a_current_url_with_null_origin(self):
        row = batch_target_row(confirmed_store_item_record())
        connection = DiscoveryUrlSelectConnection([row])
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)

        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/catan"), True)
        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/missing"), False)

    def test_discovery_url_exists_returns_false_for_empty_history(self):
        connection = DiscoveryUrlSelectConnection([])
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)

        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/catan"), False)
        self.assertIs(repository.discovery_url_exists(None, "https://example.mx/products/catan"), False)

    def test_discovery_url_exists_keeps_original_and_current_redirect_urls(self):
        redirected = replace(
            confirmed_store_item_record(),
            source_url="https://example.mx/products/current",
            source_url_origin="https://example.mx/products/original",
        )
        connection = DiscoveryUrlSelectConnection([batch_target_row(redirected)])
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)

        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/original"), True)
        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/current"), True)
        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/other"), False)

    def test_discovery_url_exists_tolerates_multiple_histories_for_one_current_url(self):
        current = replace(confirmed_store_item_record(), source_url="https://example.mx/products/current")
        rows = [
            batch_target_row(current),
            batch_target_row(replace(current, store_item_id=502, source_url_origin="https://example.mx/products/first")),
            batch_target_row(replace(current, store_item_id=503, source_url_origin="https://example.mx/products/second")),
        ]
        connection = DiscoveryUrlSelectConnection(rows)
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)

        for url in (
            "https://example.mx/products/current",
            "https://example.mx/products/first",
            "https://example.mx/products/second",
        ):
            with self.subTest(url=url):
                self.assertIs(repository.discovery_url_exists(12, url), True)
        self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/missing"), False)

    def test_discovery_url_exists_isolates_current_and_original_urls_by_store_including_null(self):
        current = confirmed_store_item_record()
        rows = [
            batch_target_row(replace(current, source_url="https://example.mx/12-current", source_url_origin="https://example.mx/12-original")),
            batch_target_row(replace(current, store_item_id=502, store_id=13, source_url="https://example.mx/13-current", source_url_origin="https://example.mx/13-original")),
            batch_target_row(replace(current, store_item_id=503, store_id=None, source_url="https://example.mx/null-current", source_url_origin="https://example.mx/null-original")),
        ]
        connection = DiscoveryUrlSelectConnection(rows)
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)
        cases = (
            (12, "12-current", True), (12, "12-original", True),
            (12, "13-current", False), (12, "13-original", False),
            (12, "null-current", False), (12, "null-original", False),
            (13, "13-current", True), (13, "13-original", True),
            (13, "12-current", False), (13, "12-original", False),
            (13, "null-current", False), (13, "null-original", False),
            (None, "null-current", True), (None, "null-original", True),
            (None, "12-current", False), (None, "12-original", False),
            (None, "13-current", False), (None, "13-original", False),
            (99, "12-current", False), (99, "12-original", False),
        )
        for store_id, path, expected in cases:
            with self.subTest(store_id=store_id, path=path):
                self.assertIs(repository.discovery_url_exists(store_id, f"https://example.mx/{path}"), expected)

    def test_discovery_url_exists_removes_fragments_but_preserves_other_url_identity(self):
        current = replace(
            confirmed_store_item_record(),
            source_url="https://example.mx/products/Catan?edition=es&stock=1",
            source_url_origin="https://example.mx/products/old-catan?edition=es",
        )
        connection = DiscoveryUrlSelectConnection([batch_target_row(current)])
        self.addCleanup(connection.close)
        repository = DiscoveryRepository(connection)
        cases = (
            ("https://example.mx/products/Catan?edition=es&stock=1#details", True),
            ("https://example.mx/products/old-catan?edition=es#details", True),
            ("http://example.mx/products/Catan?edition=es&stock=1", False),
            ("https://example.mx/products/catan?edition=es&stock=1", False),
            ("https://example.mx/products/Catan/?edition=es&stock=1", False),
            ("https://example.mx/products/Catan?edition=en&stock=1", False),
            ("https://example.mx/products/Catan?stock=1&edition=es", False),
            ("https://example.mx/products/Catan", False),
        )
        for url, expected in cases:
            with self.subTest(url=url):
                self.assertIs(repository.discovery_url_exists(12, url), expected)

    def test_discovery_url_exists_includes_inactive_rejected_and_unconfirmed_rows(self):
        current = confirmed_store_item_record()
        states = (
            {"store_active": False},
            {"listing_status": "PENDING"},
            {"listing_status": "REJECTED"},
            {"listing_status": "UNLISTED"},
            {"is_boardgame_confirmed": False},
            {"item_id": None},
            {"is_boardgame": False, "is_boardgame_confirmed": False, "item_id": None},
            {"availability": "unavailable"},
        )
        for changes in states:
            with self.subTest(changes=changes):
                record = replace(current, source_url_origin="https://example.mx/products/original", **changes)
                connection = DiscoveryUrlSelectConnection([batch_target_row(record)])
                self.addCleanup(connection.close)
                repository = DiscoveryRepository(connection)

                self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/catan"), True)
                self.assertIs(repository.discovery_url_exists(12, "https://example.mx/products/original"), True)

    def test_lists_confirmed_boardgame_item_candidates_for_updates(self):
        connection = FakeConnection(
            fetchall_rows=[
                [
                    (
                        12,
                        "https://example.mx/products/catan",
                        "https://example.mx/sitemap.xml",
                        "Catan",
                        "Catan",
                        "Devir",
                        "Juego base",
                        77,
                        "base_game",
                        3,
                        4,
                        60,
                        90,
                        10,
                        "es",
                        "product_highlights",
                        "3-4 jugadores",
                        "https://example.mx/catan.jpg",
                        "LISTED",
                        "$899",
                        "899.00",
                        "json_ld_offer",
                        "MXN",
                        "available",
                        "json_ld_offer",
                        True,
                        "CATAN-ES",
                        '{"json_ld": {"name": "Catan"}}',
                        True,
                        True,
                        0.91,
                        '["previously confirmed"]',
                        "LOCAL",
                        13,
                        "Catan",
                        0.96,
                        '["name match"]',
                        '{"source": "local"}',
                        "2026-05-01T00:00:00Z",
                        "2026-05-01T00:00:00Z",
                        "",
                        56,
                        None, None, None, None, None, True,
                    )
                ]
            ]
        )
        repository = DiscoveryRepository(connection)

        records = repository.list_confirmed_boardgame_item_candidates(limit=50)

        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        compact_sql = " ".join(normalized_sql.split())
        self.assertIn("from store_items", normalized_sql)
        self.assertIn("is_boardgame = true", normalized_sql)
        self.assertIn("is_boardgame_confirmed = true", normalized_sql)
        self.assertIn("item_id is not null", normalized_sql)
        self.assertIn("source_url <> ''", normalized_sql)
        self.assertIn("listing_status = 'listed'", normalized_sql)
        self.assertIn("store_active = true", normalized_sql)
        self.assertIn("store_items.availability_source, store_items.store_active, store_items.store_sku", compact_sql)
        self.assertIn("(store_items.availability <> 'unavailable' or lower(trim(stores.platform)) = 'ml_affiliate')", compact_sql)
        self.assertIn("stores.update_active = true", normalized_sql)
        self.assertIn("store_items.update_lease_expires_at <= now()", normalized_sql)
        self.assertIn("order by store_items.refreshed_date asc nulls first, store_items.id asc", normalized_sql)
        self.assertIn("limit %s", normalized_sql)
        self.assertEqual(params, (50,))
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].store_item_id, 56)
        self.assertEqual(records[0].store_id, 12)
        self.assertEqual(records[0].source_url, "https://example.mx/products/catan")
        self.assertEqual(records[0].original_title, "Catan")
        self.assertEqual(records[0].item_id, 77)
        self.assertTrue(records[0].is_boardgame)
        self.assertTrue(records[0].is_boardgame_confirmed)
        self.assertTrue(records[0].store_active)
        self.assertEqual(records[0].raw_payload, {"json_ld": {"name": "Catan"}})
        self.assertEqual(records[0].classification_reasons, ["previously confirmed"])
        self.assertEqual(records[0].match_payload, {"source": "local"})
        self.assertEqual(connection.commits, 0)

    def test_manual_candidates_include_unavailable_listings_only_at_affiliate_or_enrolled_stores(self):
        connection = FakeConnection(fetchall_rows=[[]])
        repository = DiscoveryRepository(connection)
        repository.list_confirmed_boardgame_item_candidates(
            limit=50, store_ids=[12, 34], verified_sitemap_store_ids=(34,),
        )

        sql, params = connection.cursor_instance.executions[0]
        self.assertIn("(store_items.availability <> 'unavailable' or lower(trim(stores.platform)) = 'ml_affiliate' "
                      "or store_items.store_id = any(%s::bigint[]))", sql)
        self.assertEqual(params, ([34], 12, 34, 50))

    def test_lists_confirmed_boardgame_item_candidates_filters_selected_stores_before_limit(self):
        connection = FakeConnection(fetchall_rows=[[]])
        repository = DiscoveryRepository(connection)

        records = repository.list_confirmed_boardgame_item_candidates(limit=50, store_ids=[12, 34])

        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        self.assertEqual(records, [])
        self.assertIn("store_items.store_id in (%s, %s)", normalized_sql)
        self.assertIn("order by store_items.refreshed_date asc nulls first, store_items.id asc", normalized_sql)
        self.assertIn("limit %s", normalized_sql)
        self.assertEqual(params, (12, 34, 50))
        self.assertEqual(connection.commits, 0)

    def test_marks_processing_state_without_listing_status_changes(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)

        repository.mark_item_candidate_not_boardgame(56, ["non-boardgame terms found: sleeves"])
        repository.mark_item_candidate_match_not_found(57, ["no match above threshold"])
        repository.mark_item_candidate_processing_error(58, "BGG client is not configured")

        status_sql, status_params = connection.cursor_instance.executions[0]
        missing_sql, missing_params = connection.cursor_instance.executions[1]
        error_sql, error_params = connection.cursor_instance.executions[2]
        self.assertNotIn("listing_status", status_sql.casefold())
        self.assertNotIn("status = %s", status_sql.casefold())
        self.assertIn("match_source = 'NONE'", status_sql)
        self.assertEqual(json.loads(status_params[0]), ["non-boardgame terms found: sleeves"])
        self.assertEqual(status_params[-1], 56)
        self.assertEqual(json.loads(missing_params[0]), ["no match above threshold"])
        self.assertEqual(missing_params[-1], 57)
        self.assertIn("processing_error = %s", error_sql.casefold())
        self.assertEqual(error_params, ("BGG client is not configured", 58))
        self.assertEqual(connection.commits, 3)

    def test_exhausted_match_only_writes_an_error_when_processing_has_not_advanced(self):
        previous = datetime(2026, 12, 9, 12, 0, 0, 123456, tzinfo=timezone.utc)
        linked = datetime(2026, 12, 9, 12, 0, 1, 654321, tzinfo=timezone.utc)
        terminal_error = "Admin item matcher failed with 503: Database temporarily unavailable"
        for scenario, prior_timestamp, current_timestamp in [
            ("new row unchanged", None, None),
            ("new row linked", None, linked),
            ("prior failure unchanged", previous, previous),
            ("prior failure superseded by a link", previous, linked),
        ]:
            with self.subTest(scenario=scenario):
                prior_error = "Previous match failed" if prior_timestamp else ""
                rows = [None, (42, "PENDING", None)] if prior_timestamp is None else [
                    (42, "PENDING", None, "NONE", prior_timestamp, prior_error)
                ]
                if current_timestamp != prior_timestamp:
                    # A read of the linked row can see classification before the full Admin match finishes.
                    rows.append((True, True))
                connection = FakeConnection(fetchone_rows=rows)
                repository = DiscoveryRepository(connection)
                record = replace(
                    confirmed_store_item_record(), processed_at="2020-01-01T00:00:00Z",
                    is_boardgame_confirmed=False,
                )
                trace_logger = Mock()
                matcher = AdminItemMatcher(
                    "http://admin.test", repository, retry_transient_failures=True, trace_logger=trace_logger
                )
                cursor_execute = connection.cursor_instance.execute
                current_error = prior_error
                stored_timestamp = prior_timestamp

                def execute(sql, params):
                    nonlocal current_error
                    cursor_execute(sql, params)
                    if "set processing_error = %s" in sql:
                        stored_value = str(stored_timestamp) if stored_timestamp is not None else None
                        applied = "processed_at is not distinct from" not in sql or params[2] == stored_value
                        connection.cursor_instance.rowcount = int(applied)
                        if applied:
                            current_error = params[0]

                def fail_final_read(*_args, **_kwargs):
                    nonlocal stored_timestamp, current_error
                    if current_timestamp != prior_timestamp:
                        stored_timestamp = current_timestamp
                        current_error = ""
                    raise HTTPError(
                        "http://admin.test/discovery/listings/42/confirm-boardgame", 503, "Service Unavailable", {},
                        io.BytesIO(b'{"error":{"message":"Database temporarily unavailable"}}'),
                    )

                with patch.object(connection.cursor_instance, "execute", side_effect=execute), patch(
                    "ludora.admin_matching.urlopen", side_effect=fail_final_read
                ) as urlopen, patch("ludora.admin_matching.wait_for_discovery_delay"):
                    with self.assertRaisesRegex(RuntimeError, f"^{terminal_error}$"):
                        prepare_discovery_candidate(
                            record, repository, item_classifier=lambda _: None, item_processor=matcher
                        )

                self.assertEqual(urlopen.call_count, 4)
                self.assertEqual(current_error, terminal_error if current_timestamp == prior_timestamp else "")
                self.assertEqual(len(connection.cursor_instance.executions), 4)
                self.assertEqual(connection.commits, 2)
                expected_timestamp = str(prior_timestamp) if prior_timestamp is not None else None
                self.assertEqual(record.processed_at, expected_timestamp)
                self.assertFalse(record.is_boardgame_confirmed)
                sql, params = connection.cursor_instance.executions[-1]
                self.assertIn("where id = %s and processed_at is not distinct from %s::timestamptz", " ".join(sql.split()))
                self.assertEqual(params, (terminal_error, 42, expected_timestamp))
                trace_logger.log.assert_called_with(
                    "admin_matcher.request.failed", candidate_id=42, error=terminal_error,
                    source_url=record.source_url, status_code=503,
                )

    def test_lists_item_search_embedding_sources_with_taxonomy(self):
        connection = FakeConnection(
            fetchall_rows=[
                [
                    (
                        77,
                        "Calico",
                        "Calico",
                        "A puzzly tile-laying game about sewing quilts and attracting cats.",
                        "Un juego sobre coser colchas y atraer gatos.",
                        1,
                        4,
                        30,
                        40,
                        "1.8",
                        10,
                        ["Animals", "Puzzle"],
                        ["Animales", "Rompecabezas"],
                        ["Pattern Building", "Tile Placement"],
                        ["Construccion de patrones", "Colocacion de losetas"],
                        ["Cats"],
                        ["Gatos"],
                    )
                ]
            ]
        )
        repository = DiscoveryRepository(connection)

        sources = repository.list_item_search_embedding_sources(refresh_mode="missing")

        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        self.assertIn("from active_item i", normalized_sql)
        self.assertIn("left join item_search_embeddings ise", normalized_sql)
        self.assertIn("where ise.item_id is null", normalized_sql)
        self.assertIn("from item_categories", normalized_sql)
        self.assertIn("bc.name_es", normalized_sql)
        self.assertIn("from item_mechanics", normalized_sql)
        self.assertIn("bm.name_es", normalized_sql)
        self.assertIn("from item_families", normalized_sql)
        self.assertIn("bf.name_es", normalized_sql)
        self.assertEqual(params, ())
        self.assertEqual(
            sources,
            [
                ItemSearchEmbeddingSource(
                    item_id=77,
                    canonical_name="Calico",
                    canonical_name_es="Calico",
                    description="A puzzly tile-laying game about sewing quilts and attracting cats.",
                    description_es="Un juego sobre coser colchas y atraer gatos.",
                    min_players=1,
                    max_players=4,
                    min_minutes=30,
                    max_minutes=40,
                    complexity=1.8,
                    min_age=10,
                    categories=["Animals", "Puzzle"],
                    categories_es=["Animales", "Rompecabezas"],
                    mechanics=["Pattern Building", "Tile Placement"],
                    mechanics_es=["Construccion de patrones", "Colocacion de losetas"],
                    families=["Cats"],
                    families_es=["Gatos"],
                )
            ],
        )

    def test_full_item_search_embedding_source_refresh_includes_all_items(self):
        connection = FakeConnection(fetchall_rows=[[]])
        repository = DiscoveryRepository(connection)

        repository.list_item_search_embedding_sources(refresh_mode="full")

        sql, params = connection.cursor_instance.executions[0]
        self.assertIn("from active_item i", sql.casefold())
        self.assertNotIn("where ise.item_id is null", sql.casefold())
        self.assertEqual(params, ())

    def test_upserts_item_search_embedding(self):
        connection = FakeConnection()
        repository = DiscoveryRepository(connection)

        repository.upsert_item_search_embedding(
            item_id=77,
            embedding=[0.1, -0.2, 0.3],
            source_text="Name: Calico",
            source_hash="source-hash",
            model="text-embedding-3-small",
        )

        sql, params = connection.cursor_instance.executions[0]
        normalized_sql = sql.casefold()
        self.assertIn("insert into item_search_embeddings", normalized_sql)
        self.assertIn("on conflict (item_id) do update", normalized_sql)
        self.assertIn("%s::vector", normalized_sql)
        self.assertEqual(params[0], 77)
        self.assertEqual(params[1], "[0.1,-0.2,0.3]")
        self.assertEqual(params[2], "Name: Calico")
        self.assertEqual(params[3], "source-hash")
        self.assertEqual(params[4], "text-embedding-3-small")
        self.assertEqual(params[5], 3)
        self.assertEqual(connection.commits, 1)

    def test_acquires_item_discovery_coordinator_with_distinct_advisory_key(self):
        connection = FakeConnection(fetchone_rows=[(True,), (True,)])
        repository = DiscoveryRepository(connection)

        self.assertTrue(repository.try_acquire_item_discovery_coordinator_lock())
        self.assertTrue(repository.try_acquire_store_item_update_coordinator_lock())

        discovery_sql, discovery_params = connection.cursor_instance.executions[0]
        update_sql, update_params = connection.cursor_instance.executions[1]
        self.assertIn("pg_try_advisory_lock", discovery_sql.casefold())
        self.assertIn("pg_try_advisory_lock", update_sql.casefold())
        self.assertEqual(discovery_params, ("ludora:item-discovery-coordinator",))
        self.assertEqual(update_params, ("ludora:store-item-update-coordinator",))
        self.assertNotEqual(discovery_params, update_params)

    def test_downgrade_acquires_shared_lock_before_releasing_exclusive_lock(self):
        connection = FakeConnection(fetchone_rows=[(True,), (True,)])
        repository = DiscoveryRepository(connection)

        repository.downgrade_store_item_update_coordinator_lock()

        [(shared_sql, shared_params), (unlock_sql, unlock_params)] = connection.cursor_instance.executions
        self.assertIn("pg_try_advisory_lock_shared", shared_sql)
        self.assertIn("pg_advisory_unlock(", unlock_sql)
        self.assertEqual(shared_params, ("ludora:store-item-update-coordinator",))
        self.assertEqual(unlock_params, shared_params)

    def test_slot_rechecks_attempt_owner_and_expiring_item_lease(self):
        connection = FakeConnection(fetchone_rows=[(False,)])
        repository = DiscoveryRepository(connection)
        claim = ClaimedStoreItemUpdate(
            attempt_id=91, consecutive_failures=0, lease_token="lease",
            platform="shopify", record=confirmed_store_item_record(), store_consecutive_429s=0,
            store_name="Example",
        )

        self.assertFalse(repository.continuous_update_claim_is_owned(claim=claim, worker_id="worker-1"))

        query, params = connection.cursor_instance.executions[0]
        self.assertIn("attempt.status = 'running'", query)
        self.assertIn("store_items.update_lease_token = attempt.lease_token", query)
        self.assertIn("store_items.update_lease_expires_at > now()", query)
        self.assertEqual(params, (91, "worker-1", "lease", 501))
        self.assertEqual(connection.commits, 1)


if __name__ == "__main__":
    unittest.main()
