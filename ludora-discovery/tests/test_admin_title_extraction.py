import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import call, patch
from urllib.error import HTTPError, URLError


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.admin_title_extraction import AdminAmazonTitleExtractor
from ludora.cancellation import CancellationToken, OperationCancelled
from ludora.models import DiscoveryItemCandidateRecord


class StalledResponseBody(io.BytesIO):
    def read(self, *args):
        raise TimeoutError("error body timed out")


class AdminAmazonTitleExtractorTests(unittest.TestCase):
    def setUp(self):
        self.record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://www.amazon.com.mx/dp/B0TEST1234",
            title="La Compania de los Juegos | Yokai Pagoda | Juego en Espanol",
        )

    def test_posts_amazon_title_to_admin_ai_endpoint(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://www.amazon.com.mx/dp/B0TEST1234",
            title="La Compania de los Juegos | Yokai Pagoda | Juego en Espanol",
            raw_payload={"amazon": {"asin": "B0TEST1234"}},
        )

        with patch("ludora.admin_title_extraction.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(
                {"data": {"game_title": "Yokai Pagoda"}}
            ).encode("utf-8")

            title = AdminAmazonTitleExtractor("http://admin.test/", internal_api_token="internal-test-token").extract_title(
                record
            )

        request = urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "http://admin.test/admin/ai/amazon-title-extractions")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.headers["Content-type"], "application/json")
        self.assertEqual(request.headers["X-ludora-internal-token"], "internal-test-token")
        self.assertEqual(
            json.loads(request.data.decode("utf-8")),
            {
                "amazon_title": "La Compania de los Juegos | Yokai Pagoda | Juego en Espanol",
                "raw_payload": {"amazon": {"asin": "B0TEST1234"}},
                "source_url": "https://www.amazon.com.mx/dp/B0TEST1234",
            },
        )
        self.assertEqual(title, "Yokai Pagoda")

    def test_raises_when_admin_ai_is_not_configured(self):
        error = HTTPError(
            "http://admin.test/admin/ai/amazon-title-extractions",
            503,
            "Service Unavailable",
            {},
            io.BytesIO(b'{"error":{"message":"Amazon title extraction service is not configured"}}'),
        )

        with patch("ludora.admin_title_extraction.urlopen", side_effect=error) as urlopen:
            with self.assertRaisesRegex(
                RuntimeError,
                "Admin Amazon title extractor failed with 503: Amazon title extraction service is not configured",
            ):
                AdminAmazonTitleExtractor("http://admin.test", retry_timeouts=True).extract_title(self.record)
            self.assertEqual(urlopen.call_count, 1)

    def test_raises_on_network_error(self):
        with patch("ludora.admin_title_extraction.urlopen", side_effect=URLError("connection refused")) as urlopen:
            with self.assertRaisesRegex(RuntimeError, "Admin Amazon title extractor failed:"):
                AdminAmazonTitleExtractor("http://admin.test", retry_timeouts=True).extract_title(self.record)
            self.assertEqual(urlopen.call_count, 1)

    def test_timeouts_use_one_request_by_default(self):
        with patch("ludora.admin_title_extraction.urlopen", side_effect=TimeoutError("timed out")) as urlopen:
            with self.assertRaisesRegex(RuntimeError, "Admin Amazon title extractor failed:"):
                AdminAmazonTitleExtractor("http://admin.test").extract_title(self.record)
            self.assertEqual(urlopen.call_count, 1)

    def test_retries_socket_timeouts_and_admin_504_then_returns_game_title(self):
        token = CancellationToken()
        stalled_response = StalledResponseBody()
        stalled_error_body = StalledResponseBody()
        responses = [
            stalled_response,
            URLError(TimeoutError("connection timed out")),
            HTTPError("http://admin.test", 504, "Gateway Timeout", {}, stalled_error_body),
            io.BytesIO(b'{"data":{"game_title":"Yokai Pagoda"}}'),
        ]
        with (
            patch("ludora.admin_title_extraction.urlopen", side_effect=responses) as urlopen,
            patch("ludora.admin_title_extraction.wait_for_discovery_delay") as wait,
        ):
            result = AdminAmazonTitleExtractor(
                "http://admin.test", retry_timeouts=True, cancellation_token=token
            ).extract_title(self.record)

        self.assertEqual(result, "Yokai Pagoda")
        self.assertEqual([attempt.kwargs["timeout"] for attempt in urlopen.call_args_list], [60] * 4)
        self.assertEqual(wait.call_args_list, [call(2.5, token)] * 3)
        self.assertTrue(stalled_response.closed)
        self.assertTrue(stalled_error_body.closed)

    def test_surfaces_fourth_timeout_with_status_when_http_error_body_stalls(self):
        last_body = StalledResponseBody()
        errors = [TimeoutError("timed out")] * 3 + [
            HTTPError("http://admin.test", 504, "Gateway Timeout", {}, last_body)
        ]
        with (
            patch("ludora.admin_title_extraction.urlopen", side_effect=errors) as urlopen,
            patch("ludora.admin_title_extraction.wait_for_discovery_delay") as wait,
        ):
            with self.assertRaisesRegex(RuntimeError, "failed with 504: Gateway Timeout"):
                AdminAmazonTitleExtractor("http://admin.test", retry_timeouts=True).extract_title(self.record)

        self.assertEqual(urlopen.call_count, 4)
        self.assertEqual(wait.call_count, 3)
        self.assertTrue(last_body.closed)

    def test_cancellation_during_timeout_wait_prevents_another_request(self):
        token = CancellationToken()
        with (
            patch("ludora.admin_title_extraction.urlopen", side_effect=TimeoutError("timed out")) as urlopen,
            patch("ludora.product_discovery_throttle.time.sleep", side_effect=lambda _: token.cancel()),
        ):
            with self.assertRaises(OperationCancelled):
                AdminAmazonTitleExtractor(
                    "http://admin.test", retry_timeouts=True, cancellation_token=token
                ).extract_title(self.record)

        self.assertEqual(urlopen.call_count, 1)

    def test_does_not_retry_malformed_or_empty_game_titles(self):
        for body, message in [
            (b'invalid JSON', "invalid response"),
            (b'{"data":{"game_title":42}}', "game title"),
            (b'{"data":{"game_title":" "}}', "empty game title"),
        ]:
            with self.subTest(body=body), patch(
                "ludora.admin_title_extraction.urlopen", return_value=io.BytesIO(body)
            ) as urlopen:
                with self.assertRaisesRegex(RuntimeError, message):
                    AdminAmazonTitleExtractor("http://admin.test", retry_timeouts=True).extract_title(self.record)
                self.assertEqual(urlopen.call_count, 1)


if __name__ == "__main__":
    unittest.main()
