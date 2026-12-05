from __future__ import annotations

import json
import sys
import time
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator


_job_context: ContextVar[dict[str, int | str] | None] = ContextVar("api_error_job_context", default=None)


@contextmanager
def api_error_job_context(*, run_id: str, job_id: int, store_item_id: int) -> Iterator[None]:
    token = _job_context.set({"runId": run_id, "jobId": job_id, "storeItemId": store_item_id})
    try:
        yield
    finally:
        _job_context.reset(token)


def emit_api_failure(
    event: str,
    *,
    attempt: int,
    will_retry: bool,
    started_at: float,
    kind: str,
    status: int | None = None,
    provider_request_id: str | None = None,
) -> None:
    frame = {
        **(_job_context.get() or {}),
        "event": event,
        "attempt": attempt,
        "willRetry": will_retry,
        "kind": kind,
        "durationMs": round((time.monotonic() - started_at) * 1000),
    }
    if status is not None:
        frame["status"] = status
    if provider_request_id is not None:
        frame["providerRequestId"] = provider_request_id
    try:
        print("@@LUDORA_API_EVENT@@" + json.dumps(frame, separators=(",", ":")), file=sys.stderr, flush=True)
    except OSError:
        # Observability must not change the result or retry behavior of the HTTP call.
        pass
