import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError
from uuid import UUID


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.admin_matching import AdminItemMatcher
from ludora.cancellation import CancellationToken, OperationCancelled
from ludora.models import DiscoveryItemCandidateRecord


class AdminItemMatcherTests(unittest.TestCase):
    def test_posts_boardgame_candidates_to_admin_confirm_endpoint(self):
        repository = Mock()
        trace_logger = Mock()
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/catan",
            title="Catan",
            is_boardgame=True,
        )

        with patch("ludora.admin_matching.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = (
                b'{"data": {"id": 42, "is_boardgame": true, "is_boardgame_confirmed": true}}'
            )

            AdminItemMatcher(
                "http://admin.test/",
                repository,
                internal_api_token="internal-test-token",
                trace_logger=trace_logger,
            ).process_candidate(
                42,
                record,
            )

        request = urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "http://admin.test/discovery/listings/42/confirm-boardgame")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(urlopen.call_args.kwargs["timeout"], 180)
        self.assertEqual(request.headers["Content-type"], "application/json")
        self.assertEqual(request.headers["X-ludora-internal-token"], "internal-test-token")
        self.assertEqual(json.loads(request.data.decode("utf-8")), {"confirmation_source": "automated"})
        repository.mark_item_candidate_processing_error.assert_not_called()
        self.assertEqual(
            [call.args[0] for call in trace_logger.log.call_args_list],
            ["admin_matcher.request.start", "admin_matcher.request.completed"],
        )
        self.assertEqual(trace_logger.log.call_args_list[0].kwargs["candidate_id"], 42)
        self.assertEqual(trace_logger.log.call_args_list[0].kwargs["title"], "Catan")
        self.assertTrue(record.is_boardgame)
        self.assertTrue(record.is_boardgame_confirmed)

    def test_forwards_trace_context_to_admin_confirm_endpoint(self):
        repository = Mock()
        trace_logger = Mock(run_id="run-123")
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/catan",
            title="Catan",
            is_boardgame=True,
        )

        with patch("ludora.admin_matching.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = b'{"data": {"id": 42}}'

            AdminItemMatcher("http://admin.test/", repository, trace_logger=trace_logger).process_candidate(42, record)

        request = urlopen.call_args.args[0]
        self.assertEqual(request.headers["X-ludora-trace-run-id"], "run-123")
        self.assertNotIn("X-ludora-trace-path", request.headers)

    def test_accepts_confirmed_processing_error_from_successful_admin_response(self):
        repository = Mock()
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/catan",
            title="Catan",
            is_boardgame=True,
            is_boardgame_confirmed=False,
        )

        with patch("ludora.admin_matching.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = (
                b'{"data":{"id":42,"is_boardgame":true,"is_boardgame_confirmed":true,'
                b'"processing_error":"AI cache write failed"}}'
            )

            AdminItemMatcher("http://admin.test", repository).process_candidate(42, record)

        repository.mark_item_candidate_processing_error.assert_not_called()
        self.assertTrue(record.is_boardgame)
        self.assertTrue(record.is_boardgame_confirmed)

    def test_skips_non_boardgame_candidates(self):
        repository = Mock()
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/sleeves",
            title="Card Sleeves",
            is_boardgame=False,
        )

        with patch("ludora.admin_matching.urlopen") as urlopen:
            AdminItemMatcher("http://admin.test", repository).process_candidate(43, record)

        urlopen.assert_not_called()
        repository.mark_item_candidate_processing_error.assert_not_called()

    def test_records_admin_error_message_on_http_failure(self):
        repository = Mock()
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/catan",
            title="Catan",
            is_boardgame=True,
        )
        error = HTTPError(
            "http://admin.test/discovery/listings/42/confirm-boardgame",
            503,
            "Service Unavailable",
            {},
            io.BytesIO(b'{"error":{"message":"Item matching service is not configured"}}'),
        )

        with patch("ludora.admin_matching.urlopen", side_effect=error) as urlopen:
            with self.assertRaisesRegex(
                RuntimeError,
                "Admin item matcher failed with 503: Item matching service is not configured",
            ):
                AdminItemMatcher("http://admin.test", repository, retry_transient_failures=True).process_candidate(
                    42, record
                )

        urlopen.assert_called_once()
        repository.mark_item_candidate_processing_error.assert_called_once_with(
            42,
            "Admin item matcher failed with 503: Item matching service is not configured",
            expected_processed_at=None,
        )

    def test_does_not_retry_an_http_error_when_its_body_stalls(self):
        for status, reason in [(403, "Forbidden"), (503, "Service Unavailable")]:
            with self.subTest(status=status):
                repository = Mock()
                body = io.BytesIO()
                error = HTTPError(
                    "http://admin.test/discovery/listings/42/confirm-boardgame", status, reason, {}, body
                )
                message = f"Admin item matcher failed with {status}: {reason}"
                with patch("ludora.admin_matching.urlopen", side_effect=error) as urlopen, patch.object(
                    body, "read", side_effect=TimeoutError("response stalled")
                ), patch("ludora.admin_matching.wait_for_discovery_delay") as wait:
                    with self.assertRaisesRegex(RuntimeError, f"^{message}$"):
                        AdminItemMatcher(
                            "http://admin.test", repository, retry_transient_failures=True
                        ).process_candidate(42, _boardgame_record())

                urlopen.assert_called_once()
                wait.assert_not_called()
                self.assertTrue(body.closed)
                repository.mark_item_candidate_processing_error.assert_called_once_with(
                    42, message, expected_processed_at=None
                )

    def test_retries_exact_database_unavailable_response(self):
        repository = Mock()
        token = CancellationToken()
        record = _boardgame_record()
        error = _database_unavailable_response()

        with patch("ludora.admin_matching.urlopen") as urlopen, patch(
            "ludora.admin_matching.wait_for_discovery_delay"
        ) as wait:
            urlopen.return_value.__enter__.return_value.read.return_value = (
                b'{"data":{"is_boardgame":false,"is_boardgame_confirmed":true}}'
            )
            urlopen.side_effect = [error, urlopen.return_value]
            matcher = AdminItemMatcher(
                "http://admin.test", repository, retry_transient_failures=True, cancellation_token=token
            )
            matcher.process_candidate(42, record)

        wait.assert_called_once_with(2.5, token)
        self.assertTrue(error.fp.closed)
        self.assertFalse(record.is_boardgame)
        self.assertTrue(record.is_boardgame_confirmed)
        repository.mark_item_candidate_processing_error.assert_not_called()

    def test_retries_direct_wrapped_and_response_read_timeouts_with_one_request_id(self):
        repository = Mock()
        with patch("ludora.admin_matching.urlopen") as urlopen, patch(
            "ludora.admin_matching.wait_for_discovery_delay"
        ) as wait:
            urlopen.return_value.__enter__.return_value.read.side_effect = [
                TimeoutError("response stalled"),
                b'{"data":{"is_boardgame_confirmed":true}}',
                b'{"data":{"is_boardgame_confirmed":true}}',
            ]
            urlopen.side_effect = [
                TimeoutError("direct timeout"),
                URLError(TimeoutError("connection timed out")),
                urlopen.return_value,
                urlopen.return_value,
                urlopen.return_value,
            ]
            matcher = AdminItemMatcher("http://admin.test", repository, retry_transient_failures=True)
            first_record = _boardgame_record()
            matcher.process_candidate(42, first_record)
            matcher.process_candidate(42, _boardgame_record())

        self.assertTrue(first_record.is_boardgame_confirmed)
        self.assertEqual(wait.call_count, 3)
        self.assertEqual([call.kwargs["timeout"] for call in urlopen.call_args_list], [180] * 5)
        requests = [call.args[0] for call in urlopen.call_args_list]
        request_ids = [request.get_header("X-ludora-match-request-id") for request in requests]
        self.assertTrue(all(UUID(request_id).version == 4 for request_id in request_ids))
        self.assertEqual(request_ids[:4], [request_ids[0]] * 4)
        self.assertNotEqual(request_ids[4], request_ids[0])
        self.assertEqual([request.data for request in requests], [requests[0].data] * 5)
        repository.mark_item_candidate_processing_error.assert_not_called()

    def test_records_database_unavailable_only_after_four_failed_attempts(self):
        repository = Mock()
        errors = [_database_unavailable_response() for _ in range(4)]
        message = "Admin item matcher failed with 503: Database temporarily unavailable"
        with patch("ludora.admin_matching.urlopen", side_effect=errors) as urlopen, patch(
            "ludora.admin_matching.wait_for_discovery_delay"
        ) as wait:
            wait.side_effect = lambda *_args: repository.mark_item_candidate_processing_error.assert_not_called()
            with self.assertRaisesRegex(RuntimeError, f"^{message}$"):
                AdminItemMatcher("http://admin.test", repository, retry_transient_failures=True).process_candidate(
                    42, _boardgame_record()
                )

        self.assertEqual(urlopen.call_count, 4)
        self.assertEqual(wait.call_count, 3)
        self.assertTrue(all(error.fp.closed for error in errors))
        repository.mark_item_candidate_processing_error.assert_called_once_with(42, message, expected_processed_at=None)

    def test_records_the_original_socket_timeout_error_after_four_attempts(self):
        repository = Mock()
        with patch("ludora.admin_matching.urlopen", side_effect=TimeoutError("timed out")) as urlopen, patch(
            "ludora.admin_matching.wait_for_discovery_delay"
        ) as wait:
            with self.assertRaisesRegex(RuntimeError, "^Admin item matcher failed: timed out$"):
                AdminItemMatcher("http://admin.test", repository, retry_transient_failures=True).process_candidate(
                    42, _boardgame_record()
                )

        self.assertEqual(urlopen.call_count, 4)
        self.assertEqual(wait.call_count, 3)
        repository.mark_item_candidate_processing_error.assert_called_once_with(
            42, "Admin item matcher failed: timed out", expected_processed_at=None
        )

    def test_cancellation_during_retry_delay_stops_the_match_without_recording_an_error(self):
        token = CancellationToken()
        repository = Mock()
        with patch("ludora.admin_matching.urlopen", side_effect=TimeoutError("timed out")) as urlopen, patch(
            "ludora.product_discovery_throttle.time.sleep", side_effect=lambda _seconds: token.cancel()
        ) as sleep:
            with self.assertRaises(OperationCancelled):
                AdminItemMatcher(
                    "http://admin.test", repository, retry_transient_failures=True, cancellation_token=token
                ).process_candidate(42, _boardgame_record())

        urlopen.assert_called_once()
        sleep.assert_called_once()
        repository.mark_item_candidate_processing_error.assert_not_called()

    def test_does_not_retry_socket_timeout_by_default(self):
        repository = Mock()
        with patch("ludora.admin_matching.urlopen", side_effect=TimeoutError("timed out")) as urlopen:
            with self.assertRaisesRegex(RuntimeError, "^Admin item matcher failed: timed out$"):
                AdminItemMatcher("http://admin.test", repository).process_candidate(42, _boardgame_record())

        urlopen.assert_called_once()
        self.assertIsNone(urlopen.call_args.args[0].get_header("X-ludora-match-request-id"))
        repository.mark_item_candidate_processing_error.assert_called_once_with(42, "Admin item matcher failed: timed out")

    def test_records_network_error_message(self):
        repository = Mock()
        trace_logger = Mock()
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://store.mx/products/catan",
            title="Catan",
            is_boardgame=True,
        )

        with patch("ludora.admin_matching.urlopen", side_effect=URLError("connection refused")) as urlopen:
            with self.assertRaisesRegex(RuntimeError, "Admin item matcher failed:"):
                AdminItemMatcher(
                    "http://admin.test", repository, trace_logger=trace_logger, retry_transient_failures=True
                ).process_candidate(42, record)

        urlopen.assert_called_once()
        self.assertIn(
            "Admin item matcher failed:",
            repository.mark_item_candidate_processing_error.call_args.args[1],
        )
        self.assertEqual(
            [call.args[0] for call in trace_logger.log.call_args_list],
            ["admin_matcher.request.start", "admin_matcher.request.failed"],
        )
        self.assertIn("connection refused", trace_logger.log.call_args_list[1].kwargs["error"])


def _boardgame_record() -> DiscoveryItemCandidateRecord:
    return DiscoveryItemCandidateRecord(
        store_id=12, source_url="https://store.mx/products/catan", title="Catan", is_boardgame=True
    )


def _database_unavailable_response() -> HTTPError:
    return HTTPError(
        "http://admin.test/discovery/listings/42/confirm-boardgame",
        503,
        "Service Unavailable",
        {},
        io.BytesIO(b'{"error":{"message":"Database temporarily unavailable"}}'),
    )


if __name__ == "__main__":
    unittest.main()
