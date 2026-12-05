from __future__ import annotations

import json
import re
import time
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from ludora.api_error_logging import emit_api_failure
from ludora.cancellation import CancellationToken, raise_if_cancelled
from ludora.config import DEFAULT_CODEX_API_BASE_URL
from ludora.item_classification import ClassificationResult, should_auto_confirm_classification
from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_discovery_throttle import wait_for_discovery_delay


MAX_CLASSIFIER_TIMEOUT_RETRIES = 3
# Allow for CodexAPI's two one-second termination grace periods after a disconnect.
CLASSIFIER_RETRY_DELAY_SECONDS = 2.5
ALLOWED_CLASSIFICATIONS = {"LIKELY_BOARDGAME", "LIKELY_NON_BOARDGAME"}
CLASSIFICATION_ALIASES = {
    "LIKELY_BOARD_GAME": "LIKELY_BOARDGAME",
    "LIKELY_NON_BOARD_GAME": "LIKELY_NON_BOARDGAME",
}

SYSTEM_PROMPT = """
You classify store product payloads for a board-game catalog.
Use the raw product payload and extracted fields only. Decide whether the product itself is a board-game catalog item.
Classify standalone board games and board-game expansions as LIKELY_BOARDGAME.
Board-game expansions include products described as expansions or ampliaciones, products that add content to a base game, and products whose payload says the product requires a base game.
Do not reject board-game expansions only because they are not playable without the base game.
Accessories, sleeves, dice, paints, replacement parts, food, events, boosters, TCG singles, and unrelated merchandise are non-boardgames.
Return JSON only with:
- classification: LIKELY_BOARDGAME or LIKELY_NON_BOARDGAME
- confidence: number from 0 to 100
- reasoning: short explanation grounded in the payload
""".strip()


class CodexApiItemClassifier:
    def __init__(
        self,
        *,
        model: str,
        base_url: str = DEFAULT_CODEX_API_BASE_URL,
        timeout_seconds: float = 60,
        retry_timeouts: bool = True,
        cancellation_token: CancellationToken | None = None,
    ) -> None:
        self.model = model
        self.base_url = base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds
        self.retry_timeouts = retry_timeouts
        self.cancellation_token = cancellation_token

    def classify(self, record: DiscoveryItemCandidateRecord) -> ClassificationResult:
        payload = self._request_classification(record)
        classification_payload = _parse_classification_payload(payload)
        classification = _normalize_classification(classification_payload.get("classification"))
        if classification not in ALLOWED_CLASSIFICATIONS:
            raise RuntimeError(f"AI item classifier returned invalid classification: {classification!r}")

        confidence = classification_payload.get("confidence")
        if not isinstance(confidence, int | float) or confidence < 0 or confidence > 100:
            raise RuntimeError(f"AI item classifier returned invalid confidence: {confidence!r}")

        reasoning = classification_payload.get("reasoning")
        if not isinstance(reasoning, str) or not reasoning.strip():
            raise RuntimeError("AI item classifier returned invalid reasoning")
        sanitized_reasoning = reasoning.replace("\x00", "").strip()
        if not sanitized_reasoning:
            raise RuntimeError("AI item classifier returned invalid reasoning")

        return ClassificationResult(
            classification,
            round(float(confidence) / 100, 2),
            [f"AI classifier: {sanitized_reasoning}"],
        )

    def apply_item_classification(self, record: DiscoveryItemCandidateRecord) -> DiscoveryItemCandidateRecord:
        result = self.classify(record)
        record.is_boardgame = result.category == "LIKELY_BOARDGAME"
        record.is_boardgame_confirmed = should_auto_confirm_classification(result)
        record.category_confidence = result.confidence
        record.classification_reasons = result.reasons
        return record

    def _request_classification(self, record: DiscoveryItemCandidateRecord) -> dict[str, object]:
        request = self._build_request(record)
        retries_remaining = MAX_CLASSIFIER_TIMEOUT_RETRIES if self.retry_timeouts else 0
        attempt = 0

        while True:
            raise_if_cancelled(self.cancellation_token)
            attempt += 1
            started_at = time.monotonic()
            try:
                with urlopen(request, timeout=self.timeout_seconds) as response:
                    return json.loads(response.read().decode("utf-8"))
            except HTTPError as exc:
                body, body_timed_out = _read_http_error_body(exc)
                should_retry = retries_remaining > 0 and exc.code == 504 and (
                    body_timed_out or _is_codex_timeout(body)
                )
                request_id = exc.headers.get("X-Request-ID") if exc.headers is not None else None
                if not isinstance(request_id, str) or not re.fullmatch(r"call_[0-9a-f]{32}", request_id):
                    request_id = None
                emit_api_failure(
                    "classifier.api_failed", attempt=attempt, will_retry=should_retry, started_at=started_at,
                    kind="http", status=exc.code, provider_request_id=request_id,
                )
                if not should_retry:
                    message = body or exc.reason or "request failed"
                    correlation = f" (request_id={request_id})" if request_id else ""
                    raise RuntimeError(
                        f"AI item classifier request failed with HTTP {exc.code}: {message}{correlation}"
                    ) from exc
            except OSError as exc:
                reason = exc.reason if isinstance(exc, URLError) else exc
                timed_out = isinstance(reason, TimeoutError)
                should_retry = retries_remaining > 0 and timed_out
                emit_api_failure(
                    "classifier.api_failed", attempt=attempt, will_retry=should_retry, started_at=started_at,
                    kind="timeout" if timed_out else "network",
                )
                if not should_retry:
                    raise RuntimeError(f"AI item classifier request failed: {reason}") from exc
            except HTTPException:
                emit_api_failure(
                    "classifier.api_failed", attempt=attempt, will_retry=False, started_at=started_at, kind="network",
                )
                raise
            except json.JSONDecodeError as exc:
                emit_api_failure(
                    "classifier.api_failed", attempt=attempt, will_retry=False, started_at=started_at,
                    kind="invalid_response",
                )
                raise RuntimeError("AI item classifier returned invalid JSON response") from exc

            retries_remaining -= 1
            wait_for_discovery_delay(CLASSIFIER_RETRY_DELAY_SECONDS, self.cancellation_token)

    def _build_request(self, record: DiscoveryItemCandidateRecord) -> Request:
        return Request(
            f"{self.base_url}/responses",
            data=json.dumps(_request_payload(self.model, record)).encode("utf-8"),
            headers={
                "Authorization": "Bearer codexapi-local",
                "Content-Type": "application/json",
            },
            method="POST",
        )


def _request_payload(model: str, record: DiscoveryItemCandidateRecord) -> dict[str, object]:
    return {
        "model": model,
        "input": [
            {
                "role": "system",
                "content": SYSTEM_PROMPT,
            },
            {
                "role": "user",
                "content": json.dumps(_record_payload(record), ensure_ascii=False, sort_keys=True),
            },
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "item_boardgame_classification",
                "strict": True,
                "schema": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "classification": {
                            "type": "string",
                            "enum": sorted(ALLOWED_CLASSIFICATIONS),
                        },
                        "confidence": {
                            "type": "number",
                            "minimum": 0,
                            "maximum": 100,
                        },
                        "reasoning": {
                            "type": "string",
                        },
                    },
                    "required": ["classification", "confidence", "reasoning"],
                },
            },
        },
    }


def _normalize_classification(classification: object) -> object:
    if not isinstance(classification, str):
        return classification
    return CLASSIFICATION_ALIASES.get(classification.strip().upper(), classification)


def _record_payload(record: DiscoveryItemCandidateRecord) -> dict[str, object]:
    return {
        "store_id": record.store_id,
        "source_url": record.source_url,
        "source_listing_url": record.source_listing_url,
        "title": record.title,
        "publisher": record.publisher,
        "description": record.description,
        "item_type": record.item_type,
        "min_players": record.min_players,
        "max_players": record.max_players,
        "min_minutes": record.min_minutes,
        "max_minutes": record.max_minutes,
        "min_age": record.min_age,
        "language": record.language,
        "image_url": record.image_url,
        "raw_price": record.raw_price,
        "price": record.price,
        "currency": record.currency,
        "availability": record.availability,
        "store_sku": record.store_sku,
        "raw_payload": record.raw_payload,
    }


def _parse_classification_payload(response_payload: dict[str, object]) -> dict[str, object]:
    output_text = response_payload.get("output_text")
    if isinstance(output_text, str):
        try:
            parsed = json.loads(output_text)
        except json.JSONDecodeError as exc:
            raise RuntimeError("AI item classifier returned invalid classification JSON") from exc
        if isinstance(parsed, dict):
            return parsed
        raise RuntimeError("AI item classifier returned non-object classification JSON")

    extracted = _extract_output_text(response_payload)
    if extracted:
        try:
            parsed = json.loads(extracted)
        except json.JSONDecodeError as exc:
            raise RuntimeError("AI item classifier returned invalid classification JSON") from exc
        if isinstance(parsed, dict):
            return parsed

    raise RuntimeError("AI item classifier response did not include output_text")


def _extract_output_text(response_payload: dict[str, object]) -> str:
    output = response_payload.get("output")
    if not isinstance(output, list):
        return ""

    for item in output:
        if not isinstance(item, dict):
            continue
        content = item.get("content")
        if not isinstance(content, list):
            continue
        for content_item in content:
            if not isinstance(content_item, dict):
                continue
            text = content_item.get("text")
            if isinstance(text, str) and text.strip():
                return text
    return ""


def _read_http_error_body(exc: HTTPError) -> tuple[str, bool]:
    try:
        with exc:
            return exc.read().decode("utf-8").strip(), False
    except TimeoutError:
        return "", True
    except (OSError, HTTPException, UnicodeDecodeError):
        return "", False


def _is_codex_timeout(body: str) -> bool:
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return False
    error = payload.get("error") if isinstance(payload, dict) else None
    return isinstance(error, dict) and error.get("code") == "codex_timeout"
