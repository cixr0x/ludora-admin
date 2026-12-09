from __future__ import annotations

import json
from http.client import HTTPException
from typing import Protocol
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urljoin
from urllib.request import Request, urlopen
from uuid import uuid4

from ludora.cancellation import CancellationToken, raise_if_cancelled
from ludora.models import DiscoveryItemCandidateRecord
from ludora.product_discovery_throttle import wait_for_discovery_delay
from ludora.trace import NullTraceLogger, TraceLogger


MAX_ADMIN_MATCH_RETRIES = 3
ADMIN_MATCH_RETRY_DELAY_SECONDS = 2.5


class ProcessingErrorRepository(Protocol):
    def mark_item_candidate_processing_error(
        self, candidate_id: int, error: str, *, expected_processed_at: str | None = ...
    ) -> bool | None:
        ...

    def get_newer_completed_item_candidate_classification(
        self, candidate_id: int, *, previous_processed_at: str | None
    ) -> tuple[bool, bool] | None:
        ...


class AdminItemMatcher:
    def __init__(
        self,
        admin_api_url: str,
        repository: ProcessingErrorRepository,
        *,
        internal_api_token: str = "",
        timeout_seconds: float = 180,
        trace_logger: TraceLogger | None = None,
        retry_transient_failures: bool = False,
        cancellation_token: CancellationToken | None = None,
    ) -> None:
        self.admin_api_url = admin_api_url.rstrip("/")
        self.internal_api_token = internal_api_token.strip()
        self.repository = repository
        self.timeout_seconds = timeout_seconds
        self.trace_logger = trace_logger or NullTraceLogger()
        self.retry_transient_failures = retry_transient_failures
        self.cancellation_token = cancellation_token

    def process_candidate(self, candidate_id: int, record: DiscoveryItemCandidateRecord) -> None:
        if not record.is_boardgame:
            self.trace_logger.log(
                "admin_matcher.skipped_non_boardgame",
                candidate_id=candidate_id,
                source_url=record.source_url,
                title=record.title,
            )
            return

        expected_processed_at = record.processed_at
        if not self.admin_api_url:
            message = "Admin item matcher is not configured"
            self._write_candidate_error(candidate_id, message, expected_processed_at)
            raise RuntimeError(message)

        url = urljoin(f"{self.admin_api_url}/", f"discovery/listings/{quote(str(candidate_id))}/confirm-boardgame")
        headers = _admin_headers(self.internal_api_token, self.trace_logger)
        if self.retry_transient_failures:
            headers["X-Ludora-Match-Request-Id"] = str(uuid4())
        request = Request(
            url,
            data=json.dumps({"confirmation_source": "automated"}).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        self.trace_logger.log(
            "admin_matcher.request.start",
            candidate_id=candidate_id,
            has_internal_token=bool(self.internal_api_token),
            source_url=record.source_url,
            timeout_seconds=self.timeout_seconds,
            title=record.title,
            url=url,
        )
        retries_remaining = MAX_ADMIN_MATCH_RETRIES if self.retry_transient_failures else 0
        while True:
            raise_if_cancelled(self.cancellation_token)
            status_fields: dict[str, int] = {}
            try:
                with urlopen(request, timeout=self.timeout_seconds) as response:
                    response_body = response.read()
                _apply_response_classification(record, response_body)
                self.trace_logger.log(
                    "admin_matcher.request.completed", candidate_id=candidate_id, source_url=record.source_url
                )
                return
            except HTTPError as exc:
                message, retryable = _http_failure(exc)
                error = message
                status_fields["status_code"] = exc.code
            except (OSError, ValueError) as exc:
                error = str(exc)
                message = f"Admin item matcher failed: {error}"
                retryable = isinstance(exc.reason if isinstance(exc, URLError) else exc, TimeoutError)

            raise_if_cancelled(self.cancellation_token)
            failure_fields = dict(
                candidate_id=candidate_id, error=error, source_url=record.source_url,
                **status_fields,
            )
            if retries_remaining > 0 and retryable:
                self.trace_logger.log("admin_matcher.request.retrying", **failure_fields)
                retries_remaining -= 1
                wait_for_discovery_delay(ADMIN_MATCH_RETRY_DELAY_SECONDS, self.cancellation_token)
                continue

            recover_completion = self.retry_transient_failures and retryable
            if not recover_completion:
                self.trace_logger.log("admin_matcher.request.failed", **failure_fields)

            classification = None
            try:
                updated = self._write_candidate_error(candidate_id, message, expected_processed_at)
                if recover_completion and updated is False:
                    classification = self.repository.get_newer_completed_item_candidate_classification(
                        candidate_id, previous_processed_at=expected_processed_at
                    )
            except Exception as persistence_error:
                if self.retry_transient_failures:
                    raise RuntimeError(message) from persistence_error
                raise
            finally:
                if recover_completion:
                    self.trace_logger.log(
                        "admin_matcher.request.recovered" if classification is not None else "admin_matcher.request.failed",
                        **failure_fields,
                    )
            if classification is not None:
                record.is_boardgame, record.is_boardgame_confirmed = classification
                return
            raise RuntimeError(message)

    def _write_candidate_error(self, candidate_id: int, message: str, expected_processed_at: str | None) -> bool | None:
        if self.retry_transient_failures:
            return self.repository.mark_item_candidate_processing_error(
                candidate_id, message, expected_processed_at=expected_processed_at
            )
        self.repository.mark_item_candidate_processing_error(candidate_id, message)
        return None


def _admin_headers(internal_api_token: str, trace_logger: TraceLogger | None = None) -> dict[str, str]:
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    if internal_api_token:
        headers["X-Ludora-Internal-Token"] = internal_api_token
    headers.update(_trace_headers(trace_logger))
    return headers


def _trace_headers(trace_logger: TraceLogger | None) -> dict[str, str]:
    if trace_logger is None:
        return {}

    run_id = getattr(trace_logger, "run_id", "")
    headers: dict[str, str] = {}

    if isinstance(run_id, str) and run_id.strip():
        headers["X-Ludora-Trace-Run-Id"] = run_id.strip()
    return headers


def _http_failure(error: HTTPError) -> tuple[str, bool]:
    try:
        with error:
            body = error.read().decode("utf-8", errors="replace")
    except (OSError, HTTPException):
        body = ""
    detail = _json_error_message(body)
    retryable = error.code == 503 and detail == "Database temporarily unavailable"
    return f"Admin item matcher failed with {error.code}: {detail or body or error.reason}", retryable


def _json_error_message(body: str) -> str:
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return ""
    if not isinstance(payload, dict):
        return ""
    error = payload.get("error")
    if not isinstance(error, dict):
        return ""
    message = error.get("message")
    return str(message) if message else ""


def _apply_response_classification(record: DiscoveryItemCandidateRecord, response_body: bytes) -> None:
    try:
        payload = json.loads(response_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), dict):
        return

    data = payload["data"]
    is_boardgame = data.get("is_boardgame")
    is_boardgame_confirmed = data.get("is_boardgame_confirmed")
    if isinstance(is_boardgame, bool):
        record.is_boardgame = is_boardgame
    if isinstance(is_boardgame_confirmed, bool):
        record.is_boardgame_confirmed = is_boardgame_confirmed
