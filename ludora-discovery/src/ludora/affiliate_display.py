"""Worker-owned display for the headed Mercado Libre browser."""
from __future__ import annotations

import os
import re
import secrets
import select
import struct
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from io import BufferedReader
from time import monotonic

_START_SECONDS = 8
_STOP_SECONDS = 2


def _authority_record() -> bytes:
    # Xauthority records use network byte order and length-prefixed fields.
    # FamilyWild with an empty address and number works before -displayfd
    # assigns the display. This random cookie is usable only on this server.
    protocol = b"MIT-MAGIC-COOKIE-1"
    cookie = secrets.token_bytes(16)
    return (struct.pack("!HHHH", 0xFFFF, 0, 0, len(protocol)) + protocol
            + struct.pack("!H", len(cookie)) + cookie)


def _stop_server(server: subprocess.Popen) -> None:
    if server.poll() is not None:
        return
    server.terminate()
    try:
        server.wait(timeout=_STOP_SECONDS)
    except subprocess.TimeoutExpired:
        server.kill()
        try:
            server.wait(timeout=_STOP_SECONDS)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("Affiliate browser Xvfb did not exit after being killed") from exc


def _read_display_number(pipe: BufferedReader) -> int:
    # Xvfb can write the number and newline separately. Keep the pipe open
    # through the terminator, with one deadline for the entire announcement.
    deadline = monotonic() + _START_SECONDS
    announced = b""
    while len(announced) < 6:
        remaining = deadline - monotonic()
        if remaining <= 0 or not select.select([pipe], [], [], remaining)[0]:
            raise RuntimeError("Timed out waiting for affiliate browser Xvfb")
        chunk = pipe.read1(32 - len(announced))
        if not chunk:
            break
        announced += chunk
        if not announced.isdigit():
            break
    if not re.fullmatch(rb"[0-9]{1,5}\n", announced):
        raise RuntimeError("Affiliate browser Xvfb failed to announce a display")
    return int(announced)


@contextmanager
def affiliate_display() -> Iterator[dict[str, str] | None]:
    """Yield browser-only launch environment, inheriting native displays outside Linux."""
    if sys.platform != "linux":
        yield None
        return

    # An unnamed mode-0600 file survives for exactly this worker's lifetime,
    # even if the supervisor has to kill its entire process tree.
    with tempfile.TemporaryFile() as authority:
        authority.write(_authority_record())
        authority.flush()
        path = f"/proc/{os.getpid()}/fd/{authority.fileno()}"
        try:
            # Xvfb is a direct child in the supervised browser tree. Its display
            # readiness pipe is unrelated to the worker's JSON-lines stdout.
            server = subprocess.Popen(
                ["Xvfb", "-displayfd", "1", "-nolisten", "tcp", "-auth", path,
                 "-screen", "0", "1365x900x24", "-noreset"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            )
        except FileNotFoundError as exc:
            raise RuntimeError("The headed affiliate browser requires Xvfb on Linux") from exc
        try:
            assert server.stdout is not None
            with server.stdout as pipe:
                number = _read_display_number(pipe)
                if server.poll() is not None:
                    raise RuntimeError("Affiliate browser Xvfb failed to announce a display")
            env = dict(os.environ, DISPLAY=f":{number}", XAUTHORITY=path)
            env.pop("WAYLAND_DISPLAY", None)
            yield env
        finally:
            _stop_server(server)
