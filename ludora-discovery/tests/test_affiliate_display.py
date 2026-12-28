import io
import os
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ludora import affiliate_display as display
from ludora.cancellation import OperationCancelled


class AffiliateDisplayTests(unittest.TestCase):
    def setUp(self):
        self.platform = SimpleNamespace(platform="linux")
        self.patched(display, "sys", self.platform)
        self.server = Mock(stdout=io.BufferedReader(io.BytesIO(b"42\n")))
        self.server.poll.return_value = None
        self.popen = self.patched(display.subprocess, "Popen", Mock(return_value=self.server))
        self.select = self.patched(display.select, "select", Mock(return_value=([self.server.stdout], [], [])))
        self.authority = io.BytesIO()
        self.authority.fileno = lambda: 37
        self.temp = self.patched(display.tempfile, "TemporaryFile", Mock(return_value=self.authority))

    def patched(self, obj, name, replacement):
        patcher = patch.object(obj, name, replacement)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_worker_uses_private_authentication_and_browser_only_environment(self):
        with (
            patch.dict(os.environ, {"DISPLAY": ":1", "XAUTHORITY": "original", "WAYLAND_DISPLAY": "wayland-0"}),
            patch.object(display.secrets, "token_bytes", return_value=b"x" * 16) as random,
            display.affiliate_display() as env,
        ):
            path = f"/proc/{os.getpid()}/fd/37"
            self.assertEqual(env["DISPLAY"], ":42")
            self.assertEqual(env["XAUTHORITY"], path)
            self.assertNotIn("WAYLAND_DISPLAY", env)
            self.assertEqual(os.environ["DISPLAY"], ":1")
            self.assertEqual(os.environ["XAUTHORITY"], "original")
            self.assertEqual(os.environ["WAYLAND_DISPLAY"], "wayland-0")
            random.assert_called_once_with(16)
            self.assertEqual(self.authority.getvalue(),
                             b"\xff\xff\x00\x00\x00\x00\x00\x12MIT-MAGIC-COOKIE-1\x00\x10" + b"x" * 16)
            args = self.popen.call_args.args[0]
            self.assertEqual(args[0], "Xvfb")
            self.assertEqual(args[args.index("-displayfd") + 1], "1")
            self.assertEqual(args[args.index("-nolisten") + 1], "tcp")
            self.assertEqual(args[args.index("-auth") + 1], path)
            self.assertNotIn("-ac", args)
            self.assertEqual(self.popen.call_args.kwargs["stdout"], subprocess.PIPE)
            self.assertEqual(self.popen.call_args.kwargs["stdin"], subprocess.DEVNULL)
            self.server.terminate.assert_not_called()
        self.server.terminate.assert_called_once()
        self.server.wait.assert_called_once_with(timeout=display._STOP_SECONDS)
        self.assertTrue(self.authority.closed)
        self.assertTrue(self.server.stdout.closed)

    def test_missing_xvfb_reports_dependency_and_closes_authority(self):
        self.popen.side_effect = FileNotFoundError()
        with self.assertRaisesRegex(RuntimeError, "requires Xvfb"):
            with display.affiliate_display():
                self.fail("No X server available")
        self.assertTrue(self.authority.closed)

    def test_readiness_timeout_terminates_server_and_closes_authority(self):
        self.select.return_value = ([], [], [])
        with self.assertRaisesRegex(RuntimeError, "Timed out"):
            with display.affiliate_display():
                self.fail("Not ready")
        self.assertEqual(self.select.call_args.args[3], display._START_SECONDS)
        self.server.terminate.assert_called_once()
        self.assertTrue(self.authority.closed)

    def test_bad_display_number_fails_closed(self):
        self.server.stdout = io.BufferedReader(io.BytesIO(b"invalid\n"))
        with self.assertRaisesRegex(RuntimeError, "announce a display"):
            with display.affiliate_display():
                self.fail("Invalid display")
        self.server.terminate.assert_called_once()

    def test_cancelled_launch_kills_unresponsive_server_and_reraises(self):
        self.server.wait.side_effect = [subprocess.TimeoutExpired("Xvfb", display._STOP_SECONDS), 0]
        with self.assertRaises(OperationCancelled):
            with display.affiliate_display():
                raise OperationCancelled("stop")
        self.server.terminate.assert_called_once()
        self.server.kill.assert_called_once()
        self.assertEqual(self.server.wait.call_args_list, [call(timeout=display._STOP_SECONDS)] * 2)
        self.assertTrue(self.authority.closed)

    def test_native_display_on_non_linux_hosts(self):
        self.platform.platform = "win32"
        with display.affiliate_display() as env:
            self.assertIsNone(env)
        self.temp.assert_not_called()
        self.popen.assert_not_called()
