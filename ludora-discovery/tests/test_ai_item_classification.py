import io
import json
import socket
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora.ai_item_classification import CodexApiItemClassifier
from ludora.cancellation import CancellationToken, OperationCancelled
from ludora.models import DiscoveryItemCandidateRecord


CODEX_TIMEOUT_BODY = b'{"error":{"code":"codex_timeout","message":"Codex request timed out"}}'


def http_error(status, body=CODEX_TIMEOUT_BODY, *, request_id=None):
    headers = {"X-Request-ID": request_id} if request_id is not None else {}
    return HTTPError("http://localhost/responses", status, "request failed", headers, io.BytesIO(body))


class AIItemClassificationTests(unittest.TestCase):
    def test_success_uses_one_request_with_a_sixty_second_socket_timeout(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        with patch("ludora.ai_item_classification.urlopen") as transport:
            transport.return_value.__enter__.return_value.read.return_value = b'{"output_text":"{}"}'
            CodexApiItemClassifier(model="model")._request_classification(record)
        self.assertEqual(transport.call_count, 1)
        self.assertEqual(transport.call_args.kwargs["timeout"], 60)

    def test_retries_supported_timeouts_after_a_pause_with_the_same_payload(self):
        for error in [http_error(504), socket.timeout("read timed out"), URLError(socket.timeout("connect timed out"))]:
            with self.subTest(error=error):
                record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
                requests = []
                pauses = []

                def open_request(request, *, timeout):
                    requests.append((request.data, timeout))
                    if len(requests) == 1:
                        record.title = "Changed after the first request"
                        raise error
                    self.assertEqual(len(pauses), 1)
                    return io.BytesIO(b'{"output_text":"{}"}')

                def wait(delay_seconds, _token):
                    self.assertGreater(delay_seconds, 0)
                    pauses.append(delay_seconds)

                with patch("ludora.ai_item_classification.urlopen", side_effect=open_request), patch(
                    "ludora.ai_item_classification.wait_for_discovery_delay", side_effect=wait
                ):
                    response = CodexApiItemClassifier(model="model")._request_classification(record)

                self.assertEqual(response, {"output_text": "{}"})
                self.assertEqual(len(requests), 2)
                self.assertEqual(requests[0], requests[1])
                self.assertEqual(requests[1][1], 60)

    def test_exhausts_three_retries_and_reports_the_final_http_correlation_id(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        first_id = "call_" + "1" * 32
        last_id = "call_" + "4" * 32
        errors = [
            http_error(504, request_id=first_id),
            socket.timeout("read timed out"),
            URLError(socket.timeout("connect timed out")),
            http_error(504, request_id=last_id),
        ]

        stderr = io.StringIO()
        with patch("ludora.ai_item_classification.urlopen", side_effect=errors) as transport, patch(
            "ludora.ai_item_classification.wait_for_discovery_delay"
        ) as wait, redirect_stderr(stderr):
            with self.assertRaisesRegex(RuntimeError, f"HTTP 504.*request_id={last_id}") as caught:
                CodexApiItemClassifier(model="model")._request_classification(record)

        self.assertEqual(transport.call_count, 4)
        self.assertEqual(wait.call_count, 3)
        self.assertNotIn(first_id, str(caught.exception))
        self.assertIs(caught.exception.__cause__, errors[-1])
        frames = [json.loads(line.removeprefix("@@LUDORA_API_EVENT@@")) for line in stderr.getvalue().splitlines()]
        self.assertEqual([frame["attempt"] for frame in frames], [1, 2, 3, 4])
        self.assertEqual([frame["willRetry"] for frame in frames], [True, True, True, False])
        self.assertEqual([frame["kind"] for frame in frames], ["http", "timeout", "timeout", "http"])
        self.assertEqual(frames[0]["providerRequestId"], first_id)
        self.assertEqual(frames[-1]["providerRequestId"], last_id)
        self.assertNotIn("localhost", stderr.getvalue())
        self.assertNotIn("timed out", stderr.getvalue())

    def test_retries_a_stalled_http_error_body_only_for_504(self):
        class StalledBody(io.BytesIO):
            def read(self):
                raise socket.timeout("error body timed out")

        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        for status, expected_attempts in [(504, 4), (503, 1)]:
            with self.subTest(status=status):
                bodies = [StalledBody() for _ in range(expected_attempts)]
                request_ids = ["call_" + str(attempt + 1) * 32 for attempt in range(expected_attempts)]
                errors = [
                    HTTPError("http://localhost/responses", status, "request failed", {"X-Request-ID": request_id}, body)
                    for request_id, body in zip(request_ids, bodies)
                ]

                def wait(_delay_seconds, _token):
                    self.assertTrue(bodies[transport.call_count - 1].closed)

                with patch("ludora.ai_item_classification.urlopen", side_effect=errors) as transport, patch(
                    "ludora.ai_item_classification.wait_for_discovery_delay", side_effect=wait
                ) as retry_pause:
                    with self.assertRaisesRegex(RuntimeError, f"HTTP {status}.*request_id={request_ids[-1]}") as caught:
                        CodexApiItemClassifier(model="model")._request_classification(record)

                self.assertEqual(transport.call_count, expected_attempts)
                self.assertEqual(retry_pause.call_count, expected_attempts - 1)
                self.assertTrue(bodies[-1].closed)
                self.assertIs(caught.exception.__cause__, errors[-1])

    def test_does_not_retry_unrelated_http_or_transport_failures(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        errors = [
            http_error(500),
            http_error(504, b'{"error":{"code":"gateway_timeout","message":"codex_timeout"}}'),
            http_error(504, b'{"error":{"code":"CODEX_TIMEOUT"}}'),
            http_error(504, b'{"code":"codex_timeout"}'),
            http_error(504, b"codex_timeout"),
            URLError("timed out"),
            URLError(ConnectionRefusedError("connection refused")),
            ConnectionResetError("connection reset"),
        ]
        for error in errors:
            with self.subTest(error=error), patch(
                "ludora.ai_item_classification.urlopen", side_effect=error
            ) as transport:
                with self.assertRaisesRegex(RuntimeError, "AI item classifier request failed"):
                    CodexApiItemClassifier(model="model")._request_classification(record)
                self.assertEqual(transport.call_count, 1)

    def test_cancelled_job_does_not_send_the_initial_request(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        token = CancellationToken()
        token.cancel()

        with patch("ludora.ai_item_classification.urlopen") as transport:
            with self.assertRaises(OperationCancelled):
                CodexApiItemClassifier(model="model", cancellation_token=token).classify(record)
        transport.assert_not_called()

    def test_cancellation_during_the_retry_pause_prevents_another_request(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        token = CancellationToken()

        with patch("ludora.ai_item_classification.urlopen", side_effect=socket.timeout("timed out")) as transport, patch(
            "ludora.product_discovery_throttle.time.sleep", side_effect=lambda _delay: token.cancel()
        ):
            with self.assertRaises(OperationCancelled):
                CodexApiItemClassifier(model="model", cancellation_token=token).classify(record)
        self.assertEqual(transport.call_count, 1)

    def test_http_errors_include_only_a_valid_server_correlation_id_without_retry(self):
        record = DiscoveryItemCandidateRecord(store_id=66, source_url="https://example.test/game", title="Game")
        safe_id = "call_0123456789abcdef0123456789abcdef"
        for header, expected in [(safe_id, True), ("call_bad", False), (safe_id + "\nsecret", False), ("https://secret.test", False), (None, False)]:
            with self.subTest(header=header):
                headers = {} if header is None else {"X-Request-ID": header}
                error = HTTPError("http://localhost/responses", 500, "failed", headers, io.BytesIO(b'{"error":{"code":"codex_cli_error"}}'))
                with patch("ludora.ai_item_classification.urlopen", side_effect=error) as transport:
                    with self.assertRaises(RuntimeError) as caught:
                        CodexApiItemClassifier(model="model")._request_classification(record)
                self.assertEqual(transport.call_count, 1)
                self.assertEqual(f"request_id={safe_id}" in str(caught.exception), expected)
                self.assertNotIn("secret", str(caught.exception))

    def test_classifier_uses_local_compatibility_authorization(self):
        classifier = CodexApiItemClassifier(model="gpt-6.1-terra")
        request = classifier._build_request(
            DiscoveryItemCandidateRecord(store_id=12, source_url="https://example.mx/products/catan", title="Catan")
        )

        self.assertEqual(request.headers["Authorization"], "Bearer codexapi-local")

    def test_classifies_boardgame_from_codex_api_response(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            description="Juego de mesa para 3 a 4 jugadores.",
            raw_payload={"json_ld": {"name": "Catan"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_BOARDGAME",
                    "confidence": 87,
                    "reasoning": "The raw payload describes a boxed board game with player count.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            classifier = CodexApiItemClassifier(model="model", base_url="http://ai.test/v1")
            classifier.apply_item_classification(record)

        request = urlopen.call_args.args[0]
        request_payload = json.loads(request.data.decode("utf-8"))
        self.assertEqual(request.full_url, "http://ai.test/v1/responses")
        self.assertEqual(request.headers["Authorization"], "Bearer codexapi-local")
        self.assertEqual(request_payload["model"], "model")
        self.assertIn('"raw_payload"', request_payload["input"][1]["content"])
        self.assertTrue(record.is_boardgame)
        self.assertFalse(record.is_boardgame_confirmed)
        self.assertEqual(record.category_confidence, 0.87)
        self.assertEqual(
            record.classification_reasons,
            ["AI classifier: The raw payload describes a boxed board game with player count."],
        )

    def test_sanitizes_null_character_from_openai_reasoning(self):
        record = DiscoveryItemCandidateRecord(
            store_id=17,
            source_url="https://chocitajuegos.com/juego/sabika/",
            title="SABIKA",
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_BOARDGAME",
                    "confidence": 99,
                    "reasoning": 'The payload describes "Sabika" as a complete board game (\x00not an accessory).',
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        self.assertEqual(
            record.classification_reasons,
            ['AI classifier: The payload describes "Sabika" as a complete board game (not an accessory).'],
        )

    def test_prompt_treats_boardgame_expansions_as_positive_items(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan-expansion",
            title="Catan Navegantes Expansion",
            description="Expansion para Catan. Requiere el juego base.",
            raw_payload={"json_ld": {"name": "Catan Navegantes Expansion"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_BOARDGAME",
                    "confidence": 86,
                    "reasoning": "The payload describes a board-game expansion for Catan.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        request = urlopen.call_args.args[0]
        request_payload = json.loads(request.data.decode("utf-8"))
        system_prompt = request_payload["input"][0]["content"]
        self.assertIn("board-game expansions", system_prompt)
        self.assertIn("requires a base game", system_prompt)
        self.assertIn("LIKELY_BOARDGAME", system_prompt)
        self.assertTrue(record.is_boardgame)

    def test_classifies_non_boardgame_from_openai_response(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/sleeves",
            title="Card Sleeves",
            raw_payload={"json_ld": {"name": "Card Sleeves"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_NON_BOARDGAME",
                    "confidence": 91,
                    "reasoning": "The raw payload describes card accessories, not a board game.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        self.assertFalse(record.is_boardgame)
        self.assertTrue(record.is_boardgame_confirmed)
        self.assertEqual(record.category_confidence, 0.91)

    def test_normalizes_non_boardgame_classification_alias_from_openai_response(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/sleeves",
            title="Card Sleeves",
            raw_payload={"json_ld": {"name": "Card Sleeves"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_NON_BOARD_GAME",
                    "confidence": 91,
                    "reasoning": "The raw payload describes card accessories, not a board game.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        self.assertFalse(record.is_boardgame)
        self.assertTrue(record.is_boardgame_confirmed)
        self.assertEqual(record.category_confidence, 0.91)

    def test_normalizes_boardgame_classification_alias_from_openai_response(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/catan",
            title="Catan",
            raw_payload={"json_ld": {"name": "Catan"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_BOARD_GAME",
                    "confidence": 88,
                    "reasoning": "The raw payload describes a standalone board game.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        self.assertTrue(record.is_boardgame)
        self.assertFalse(record.is_boardgame_confirmed)
        self.assertEqual(record.category_confidence, 0.88)

    def test_does_not_auto_confirm_non_boardgame_at_sixty_percent_confidence(self):
        record = DiscoveryItemCandidateRecord(
            store_id=12,
            source_url="https://example.mx/products/sleeves-review",
            title="Card Sleeves Review",
            raw_payload={"json_ld": {"name": "Card Sleeves Review"}},
        )
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_NON_BOARDGAME",
                    "confidence": 60,
                    "reasoning": "The payload likely describes accessories but confidence is at the review boundary.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            CodexApiItemClassifier(model="model").apply_item_classification(record)

        self.assertFalse(record.is_boardgame)
        self.assertFalse(record.is_boardgame_confirmed)
        self.assertEqual(record.category_confidence, 0.6)

    def test_rejects_invalid_ai_classification(self):
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "UNCERTAIN",
                    "confidence": 70,
                    "reasoning": "Not allowed by the contract.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            with self.assertRaisesRegex(RuntimeError, "invalid classification"):
                CodexApiItemClassifier(model="model").apply_item_classification(
                    DiscoveryItemCandidateRecord(store_id=None, source_url="", title="")
                )

    def test_rejects_invalid_ai_confidence(self):
        response_body = {
            "output_text": json.dumps(
                {
                    "classification": "LIKELY_BOARDGAME",
                    "confidence": 101,
                    "reasoning": "Out of range.",
                }
            )
        }

        with patch("ludora.ai_item_classification.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = json.dumps(response_body).encode("utf-8")

            with self.assertRaisesRegex(RuntimeError, "confidence"):
                CodexApiItemClassifier(model="model").apply_item_classification(
                    DiscoveryItemCandidateRecord(store_id=None, source_url="", title="")
                )

    def test_wraps_openai_request_errors(self):
        with patch("ludora.ai_item_classification.urlopen", side_effect=URLError("connection refused")):
            with self.assertRaisesRegex(RuntimeError, "AI item classifier request failed"):
                CodexApiItemClassifier(model="model").apply_item_classification(
                    DiscoveryItemCandidateRecord(store_id=None, source_url="", title="")
                )


if __name__ == "__main__":
    unittest.main()
