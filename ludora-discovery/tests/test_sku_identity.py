import sys
import unittest
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.database import DiscoveryRepository
from ludora.discovery_pairs import DiscoveryPairState, reconcile_discovery_pairs
from ludora.models import DiscoveryItemCandidateRecord
from test_database import FakeConnection

URL = "https://www.elduende.com.mx/product/lying-pirates"


def product(sku, **fields):
    return DiscoveryItemCandidateRecord(
        store_id=24, source_url=URL, title="Pirates", store_sku=sku,
        identity_sku=sku, **fields,
    )


class IdentityTests(unittest.TestCase):
    def test_redirect_suppresses_only_competitors_with_same_key(self):
        a = DiscoveryPairState(1, URL, None, True, 'LISTED', processed_at='today', identity_sku='A')
        b = replace(a, id=2, identity_sku='B', store_active=False)
        old_b = replace(b, id=3, store_active=True, source_url_origin='old')
        changes = reconcile_discovery_pairs([a, b, old_b], 2, allow_activation=True)
        self.assertEqual({row.id: row.store_active for row in changes}, {2: True, 3: False})

    def test_ordinary_sku_does_not_change_identity(self):
        row = replace(product("ABC"), identity_sku=None)
        self.assertIsNone(row.to_db_dict()["identity_sku"])
        self.assertEqual(row.to_db_dict()["store_sku"], "ABC")

    def test_insert_and_pair_lookup_preserve_distinct_identity(self):
        db = FakeConnection(fetchone_rows=[None, (7, "PENDING", None), (7,)])
        repo = DiscoveryRepository(db)
        repo.prepare_discovery_pair(product("0012"))
        repo.get_completed_discovery_pair_id(24, URL, URL, identity_sku="0012")
        lookup, insert, completed = db.cursor_instance.executions[-3:]
        for sql, params in (lookup, insert, completed):
            self.assertIn("identity_sku", sql)
            self.assertIn("0012", params)
            self.assertEqual(sql.count("%s"), len(params))

    def test_url_is_selected_only_once_for_both_schedulers(self):
        for per_store in (False, True):
            db = FakeConnection()
            repo = DiscoveryRepository(db)
            if per_store:
                repo._lease_per_store_update_item(db.cursor_instance, 24, "today", "lease", 60, include_recovery=True)
            else:
                repo.claim_due_store_item_update(worker_name="w", worker_id="1", lease_token="lease", lease_seconds=60)
            sql = db.cursor_instance.executions[0][0]
            self.assertIn("identity_sku is null", sql)
            self.assertIn("sibling.source_url = store_items.source_url", sql)
            self.assertIn("sibling.store_id = store_items.store_id", sql)
            self.assertIn("sibling.update_lease_expires_at", sql)

class ReconciliationTests(unittest.TestCase):
    def setUp(self):
        from ludora.sku_identity import reconcile_snapshot
        self.plan = reconcile_snapshot
        self.a = product("7350148610382", price="990", availability="available")
        self.b = product("7350148610214", price="2180", availability="out_of_stock")
        self.legacy = replace(self.a, identity_sku=None, store_item_id=50218, item_id=2243,
                              listing_status="LISTED", processed_at="yesterday", price="100")

    def test_promote_in_place_then_second_scan_is_idempotent(self):
        result = self.plan([self.b, self.a], [self.legacy])
        self.assertEqual(result.pending, [self.b])
        promoted = result.refreshes[0][1]
        self.assertEqual((promoted.identity_sku, promoted.store_item_id, promoted.item_id,
                          promoted.listing_status, promoted.price), (self.a.store_sku, 50218, 2243, "LISTED", "990"))
        existing_b = replace(self.b, processed_at="now", store_item_id=10)
        self.assertEqual(self.plan([self.a, self.b], [promoted, existing_b]).pending, [])

    def test_missing_edition_and_return_keep_history_and_price(self):
        a = replace(self.legacy, identity_sku=self.a.store_sku)
        absent = self.plan([self.b], [a]).refreshes[0][1]
        self.assertEqual((absent.availability, absent.price, absent.identity_sku), ("unavailable", "100", a.store_sku))
        recovered = self.plan([self.a], [absent]).refreshes[0][1]
        self.assertEqual((recovered.availability, recovered.store_item_id), ("available", 50218))

    def test_hidden_review_not_retried_and_error_retried_alone(self):
        a = replace(self.legacy, identity_sku=self.a.store_sku, store_active=False)
        b = replace(self.b, store_active=False, processing_error="timeout", store_item_id=10)
        result = self.plan([self.a, self.b], [a, b])
        self.assertEqual(result.pending, [self.b])
        self.assertFalse(result.refreshes)

    def test_unknown_raw_sku_never_inherits_primary_item(self):
        result = self.plan([self.a, self.b], [replace(self.legacy, store_sku="gone")])
        self.assertEqual(len(result.pending), 2)
        self.assertTrue(all(v.item_id is None for v in result.pending))
        self.assertEqual(result.refreshes[0][1].availability, "unavailable")

    def test_unique_valid_upc_leading_zero_on_ordinary_product(self):
        old = replace(self.legacy, store_sku="35756007003")
        current = replace(self.a, store_sku="035756007003", identity_sku=None)
        plan = self.plan([current], [old])
        self.assertFalse(plan.pending)
        self.assertIsNone(plan.refreshes[0][1].identity_sku)
        self.assertEqual(plan.refreshes[0][1].store_sku, current.store_sku)

    def test_malformed_snapshot_does_not_remove_a_product(self):
        from ludora.sku_identity import VariantReconciliationDeferred
        for entries in ([], [self.a, self.a], [self.a, replace(self.b, source_url="other")]):
            with self.assertRaises(VariantReconciliationDeferred):
                self.plan(entries, [self.legacy])


class StoreSkuPersistenceTests(unittest.TestCase):
    def stored(self, sku="A", identity=None, item_id=50218, lease="lease"):
        from test_database import confirmed_store_item_row
        row = list(confirmed_store_item_row(store_id=24, store_item_id=item_id)[:44])
        row[1], row[26], row[39], row[43] = URL, sku, "yesterday", identity
        return (*row, lease)

    def test_reconciliation_transaction_refreshes_other_ids_and_preserves_claim(self):
        db = FakeConnection(fetchall_rows=[[self.stored(), self.stored("B", "B", 4, None)]],
                            fetchone_rows=[(50218,), (4,), (50218,)])
        request = replace(product("A"), identity_sku=None, store_item_id=50218)
        pending, primary = DiscoveryRepository(db).reconcile_url_skus(
            [product("C"), product("B", price="50"), product("A", price="42")],
            existing_record=request, lease_token="lease", job_id=44, run_id="worker")
        self.assertEqual([v.identity_sku for v in pending], ["C"])
        self.assertEqual((primary.store_item_id, primary.identity_sku, primary.price), (50218, "A", "42"))
        self.assertEqual(db.commits, 1)
        calls = db.cursor_instance.executions
        writes = [args for sql, args in calls if "insert into store_item_price_history" in sql]
        self.assertEqual(len(writes), 2)
        self.assertEqual(writes[0][0], 50218)
        self.assertIn("42", writes[0])
        self.assertEqual(writes[1][0], 4)
        self.assertIn("50", writes[1])
        self.assertTrue(primary.sku_snapshot_changed)
        after = len(calls)
        DiscoveryRepository(db).complete_claimed_store_item_update(
            request, primary, attempt_id=34, job_id=44, lease_token="lease",
            run_id="worker", worker_id="1", worker_name="w")
        self.assertIn("update_lease_expires_at > clock_timestamp()", calls[after][0])
        self.assertFalse(any("insert into store_item_price_history" in q for q, _ in calls[after:]))
        self.assertTrue(any(args[:3] == (44, "worker", 4) for _, args in calls))
        for sql, args in calls:
            self.assertEqual(sql.count("%s"), len(args))

    def test_partial_snapshot_preserves_omitted_claim_and_refreshes_observed_sibling(self):
        db = FakeConnection(fetchall_rows=[[self.stored("A", "A"), self.stored("B", "B", 4, None)]],
                            fetchone_rows=[(4,)])
        request = product("A", store_item_id=50218)
        pending, primary = DiscoveryRepository(db).reconcile_url_skus(
            [product("B", price="50")], existing_record=request, lease_token="lease", complete_snapshot=False,
        )
        self.assertEqual(pending, [])
        self.assertIsNone(primary)
        self.assertEqual(db.commits, 1)
        self.assertEqual(db.rollbacks, 0)
        calls = db.cursor_instance.executions
        metadata_writes = [args for sql, args in calls if "set identity_sku" in sql]
        refresh_writes = [args for sql, args in calls if "insert into store_item_price_history" in sql]
        self.assertEqual([args[-1] for args in metadata_writes], [4])
        self.assertEqual([args[0] for args in refresh_writes], [4])
        self.assertIn("50", refresh_writes[0])

    def test_lost_claim_or_other_lease_defers_all_writes(self):
        from ludora.sku_identity import VariantReconciliationDeferred
        for rows in ([self.stored(lease=None)], [self.stored(), self.stored("B", "B", 5, "foreign")]):
            db = FakeConnection(fetchall_rows=[rows])
            with self.assertRaises(VariantReconciliationDeferred):
                DiscoveryRepository(db).reconcile_url_skus(
                    [product("A"), product("B")], existing_record=replace(product("A"), identity_sku=None,
                    store_item_id=50218), lease_token="lease")
            self.assertEqual(db.rollbacks, 1)
            self.assertFalse(any("update store_items " in sql for sql, _ in db.cursor_instance.executions))

    def test_discovery_picks_known_exceptional_urls_and_periodic_rechecks(self):
        db = FakeConnection(fetchall_rows=[[(URL, True, None), ("legacy", False, None)]])
        self.assertEqual(DiscoveryRepository(db).sku_discovery_urls(24), {URL: True, "legacy": False})
        sql, args = db.cursor_instance.executions[0]
        self.assertIn("offerCount", sql)
        self.assertIn("current_date", sql)
        self.assertEqual(args, (24,))


    def test_stale_removal_cannot_hide_leased_sibling(self):
        from ludora.sku_identity import VariantReconciliationDeferred
        db = FakeConnection(fetchall_rows=[[self.stored("A", "A", lease=None),
                                            self.stored("B", "B", 12, "other")]])
        with self.assertRaises(VariantReconciliationDeferred):
            DiscoveryRepository(db).mark_item_candidate_inactive(product("A", store_item_id=50218))
        self.assertFalse(any("update store_items" in q for q, _ in db.cursor_instance.executions))
        self.assertEqual(db.rollbacks, 1)

    def test_unfinished_match_is_not_claimed_twice(self):
        from ludora.sku_identity import VariantReconciliationDeferred
        db = FakeConnection(fetchone_rows=[(50218, "PENDING", None, "", None, "", "A", True)])
        with self.assertRaisesRegex(VariantReconciliationDeferred, "in progress"):
            DiscoveryRepository(db).prepare_discovery_pair(product("A"))
        self.assertEqual(db.rollbacks, 1)

    def test_redirect_in_discovery_retires_missing_old_rows(self):
        old_url = URL + "-legacy"
        old = list(self.stored("A", None, lease=None))
        old[1] = old_url
        db = FakeConnection(fetchall_rows=[[tuple(old)]], fetchone_rows=[(50218,)])
        pending, primary = DiscoveryRepository(db).reconcile_url_skus(
            [product("B", source_url_origin=old_url), product("C", source_url_origin=old_url)])
        self.assertIsNone(primary)
        self.assertEqual(len(pending), 2)
        writes = [args for sql, args in db.cursor_instance.executions if "set identity_sku" in sql]
        self.assertFalse(writes[0][2])

    def test_manual_refresh_is_persisted_only_once(self):
        db = FakeConnection(fetchall_rows=[[self.stored("A", "A", lease=None)]], fetchone_rows=[(50218,)])
        repo = DiscoveryRepository(db)
        request = product("A", store_item_id=50218)
        pending, primary = repo.reconcile_url_skus([product("A", price="90")], existing_record=request)
        self.assertFalse(pending)
        self.assertTrue(repo.update_item_candidate_price_availability(request, primary).changed)
        self.assertTrue(repo.update_item_candidate_with_change_log(request, primary, job_id=11, run_id="r").changed)
        self.assertEqual(sum("insert into store_item_price_history" in q for q, _ in db.cursor_instance.executions), 1)

    def test_hidden_rows_preserve_identity_and_approved_legacy_refreshes(self):
        from ludora.sku_identity import reconcile_snapshot
        a = product("A", store_item_id=11, processed_at="now", listing_status="REJECTED", store_active=False)
        b = product("B", store_item_id=12, processed_at=None, listing_status="LISTED", item_id=222,
                    is_boardgame=True, is_boardgame_confirmed=True)
        snapshot = reconcile_snapshot([product("A"), product("B", price="599")],
                                      [replace(a, identity_sku=None), b])
        self.assertFalse(snapshot.pending)
        self.assertEqual(snapshot.refreshes[0][1], a)
        self.assertEqual(snapshot.refreshes[1][1].price, "599")
        failed = replace(b, store_active=False, processing_error="redirect failed")
        self.assertEqual(reconcile_snapshot([product("B")], [failed]).pending, [product("B")])

    def test_single_candidate_probe_respects_the_exception_filter(self):
        db = FakeConnection(fetchall_rows=[[]])
        self.assertEqual(DiscoveryRepository(db).sku_discovery_urls(24, {URL}), {})
        query, args = db.cursor_instance.executions[0]
        self.assertIn("source_url = %s or source_url_origin = %s", query)
        self.assertIn("offerCount", query)
        self.assertEqual(args, (24, URL, URL))

    def test_retried_matcher_uses_the_reset_processing_timestamp(self):
        db = FakeConnection(fetchone_rows=[(4, "PENDING", None, "", "yesterday", "timeout", "A", False)])
        row = product("A")
        result = DiscoveryRepository(db).prepare_discovery_pair(row)
        self.assertTrue(result.should_process)
        self.assertIsNone(row.processed_at)

    def test_completed_identity_cannot_be_duplicated_by_a_generic_candidate(self):
        from ludora.sku_identity import VariantReconciliationDeferred
        db = FakeConnection(fetchone_rows=[(4, "LISTED", 31, "", "yesterday", "", "A", False)])
        with self.assertRaises(VariantReconciliationDeferred):
            DiscoveryRepository(db).prepare_discovery_pair(replace(product("A"), identity_sku=None))
        self.assertEqual(db.rollbacks, 1)
