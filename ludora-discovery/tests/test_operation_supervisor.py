import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

from ludora import operation_supervisor as supervisor
from ludora.owned_child import terminate_and_reap_tree


class OperationSupervisorTests(unittest.TestCase):
    def test_enable_subreaper_checks_prctl_error(self):
        libc = Mock()
        libc.prctl.return_value = -1
        with patch.object(supervisor.ctypes, 'CDLL', return_value=libc), patch.object(supervisor.ctypes, 'get_errno', return_value=1):
            with self.assertRaises(PermissionError):
                supervisor._enable_subreaper()
        self.assertEqual(libc.prctl.call_args.args[:2], (36, 1))

    def test_process_identity_parser_handles_spaces_and_parentheses_in_command(self):
        fields = ['S', '17'] + ['0'] * 17 + ['12345']
        with patch.object(supervisor.Path, 'read_text', return_value='20 (a strange ) name) ' + ' '.join(fields)):
            self.assertEqual(supervisor._identity(20), supervisor.ProcessIdentity(20, 17, '12345', 'S'))

    def test_signaling_rejects_a_reused_pid(self):
        original = supervisor.ProcessIdentity(20, 17, 'old', 'S')
        with patch.object(supervisor, '_identity', return_value=supervisor.ProcessIdentity(20, 1, 'new', 'S')), patch.object(supervisor.os, 'kill') as kill:
            supervisor._signal_owned(original, signal.SIGTERM)
        kill.assert_not_called()

    def test_wait_status_propagates_worker_exit_and_signal(self):
        self.assertEqual(supervisor._exit_code(0), 0)
        self.assertEqual(supervisor._exit_code(7), 7)
        self.assertEqual(supervisor._exit_code(-9), 137)

    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux owned supervisor exit')
    def test_standalone_verified_exit_is_not_overridden_by_late_stop_signals(self):
        with tempfile.TemporaryDirectory() as directory:
            fixtures = Path(directory)
            exiting = fixtures / 'exiting'
            release = fixtures / 'release'
            (fixtures / 'sitecustomize.py').write_text(
                "import atexit, sys, time\n"
                "from pathlib import Path\n"
                "if 'ludora.operation_supervisor' in sys.orig_argv:\n"
                "    @atexit.register\n"
                "    def pause_exit():\n"
                f"        Path({str(exiting)!r}).touch()\n"
                f"        while not Path({str(release)!r}).exists():\n"
                "            time.sleep(0.01)\n",
                encoding='utf-8',
            )
            source = Path(supervisor.__file__).resolve().parents[1]
            env = {**os.environ, 'PYTHONPATH': os.pathsep.join([directory, str(source)])}
            process = subprocess.Popen([
                sys.executable, '-m', 'ludora.operation_supervisor', '--owned-child', 'store',
                sys.executable, '-c', 'pass',
            ], env=env)
            try:
                deadline = time.monotonic() + 5
                while not exiting.exists():
                    self.assertIsNone(process.poll())
                    self.assertLess(time.monotonic(), deadline, 'supervisor did not reach interpreter exit')
                    time.sleep(0.01)
                process.send_signal(signal.SIGUSR1)
                process.send_signal(signal.SIGTERM)
                release.touch()
                self.assertEqual(process.wait(timeout=3), 0)
            finally:
                release.touch()
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=3)

    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux signal masks')
    def test_direct_call_restores_caller_signal_state(self):
        signal_to_check = signal.SIGUSR1
        previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, [signal_to_check])
        previous_handler = signal.getsignal(signal_to_check)
        try:
            with patch.object(supervisor, '_enable_subreaper'):
                self.assertEqual(supervisor.main(['--owned-child', 'store', sys.executable, '-c', 'pass']), 0)
            self.assertIn(signal_to_check, signal.pthread_sigmask(signal.SIG_BLOCK, []))
            self.assertEqual(signal.getsignal(signal_to_check), previous_handler)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)

    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux supervisor signals')
    def test_owned_tree_reports_unverified_cleanup_after_two_requests(self):
        process = Mock(pid=1024, returncode=None)
        process.poll.return_value = None
        process.wait.side_effect = subprocess.TimeoutExpired('owned worker', 3.5)

        with self.assertRaisesRegex(RuntimeError, 'did not reap its child tree'):
            terminate_and_reap_tree(process)

        self.assertEqual(process.send_signal.call_args_list, [call(signal.SIGUSR1)] * 2)
        self.assertEqual(process.wait.call_count, 2)

    @unittest.skipUnless(sys.platform == 'linux', 'requires Linux supervisor signals')
    def test_owned_tree_rejects_unverified_exit_after_cleanup_retry(self):
        process = Mock(pid=1024, returncode=-9)
        process.poll.return_value = None
        process.wait.side_effect = [subprocess.TimeoutExpired('owned worker', 3.5), -9]

        with self.assertRaisesRegex(RuntimeError, 'exited without verified cleanup'):
            terminate_and_reap_tree(process)
