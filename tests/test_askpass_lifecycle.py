"""Credential socket ownership ends with the request, without polling delays."""
import contextlib
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from linux_manager import transport


class AskpassLifecycleTests(unittest.TestCase):
    def test_close_interrupts_a_blocked_accept_without_waiting_for_its_timeout(self):
        real_socket = socket.socket
        accepting = threading.Event()

        class Listener:
            def __init__(self, *args):
                self.socket = real_socket(*args)

            def __getattr__(self, name):
                return getattr(self.socket, name)

            def settimeout(self, _seconds):
                self.socket.settimeout(20)

            def accept(self):
                accepting.set()
                return self.socket.accept()

        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-not-a-real-password")
            try:
                with mock.patch.object(transport.socket, "socket", Listener):
                    instance.__enter__()
                self.assertTrue(accepting.wait(2))
                time.sleep(0.02)
                instance.__exit__()
                self.assertFalse(instance.thread.is_alive())
                self.assertEqual(len(instance.secret), 0)
                self.assertFalse(Path(instance.socket_directory.name).exists())
            finally:
                with contextlib.suppress(OSError):
                    instance.server.shutdown(socket.SHUT_RDWR)
                instance.thread.join(timeout=2)
                instance.__exit__()

    def test_close_interrupts_a_credential_send_to_a_nonreading_client(self):
        real_socket = socket.socket

        class Listener:
            def __init__(self, *args):
                self.socket = real_socket(*args)

            def __getattr__(self, name):
                return getattr(self.socket, name)

            def accept(self):
                client, address = self.socket.accept()
                client.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1024)
                return client, address

        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-" + "x" * 262144)
            with mock.patch.object(transport.socket, "socket", Listener):
                environment = instance.__enter__()
            try:
                with real_socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(2)
                    client.connect(environment["LM_ASKPASS_SOCKET"])
                    self.assertEqual(len(client.recv(1, socket.MSG_PEEK)), 1)
                    instance.__exit__()
                    self.assertFalse(instance.thread.is_alive())
                    self.assertIsNone(instance._client)
                self.assertEqual(len(instance.secret), 0)
                self.assertFalse(Path(instance.socket_directory.name).exists())
            finally:
                instance.__exit__()

    def test_repeated_prompts_preserve_the_private_helper_protocol_and_cleanup(self):
        secret = "fixture-socket-secret-not-real"
        with tempfile.TemporaryDirectory(prefix="lm askpass fixture ") as folder:
            instance = transport.Askpass(Path(folder), secret)
            with instance as environment:
                self.assertNotIn(secret, environment.values())
                endpoint = Path(environment["LM_ASKPASS_SOCKET"])
                self.assertEqual(endpoint.stat().st_mode & 0o777, 0o600)
                self.assertEqual(endpoint.parent.stat().st_mode & 0o777, 0o700)
                for _ in range(3):
                    result = subprocess.run([environment["SSH_ASKPASS"]],
                        env={"PATH": "/usr/bin:/bin", "LM_ASKPASS_SOCKET": str(endpoint)},
                        capture_output=True, timeout=5)
                    self.assertEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, (secret + "\n").encode())
            self.assertFalse(instance.thread.is_alive())
            self.assertEqual(len(instance.secret), 0)
            self.assertFalse(endpoint.parent.exists())
            instance.__exit__()

    def test_request_failure_still_releases_the_thread_and_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-not-real")
            with self.assertRaisesRegex(ValueError, "fixture-request-failed"):
                with instance:
                    raise ValueError("fixture-request-failed")
            self.assertFalse(instance.thread.is_alive())
            self.assertEqual(len(instance.secret), 0)
            self.assertFalse(Path(instance.socket_directory.name).exists())

    def test_cleanup_failure_does_not_replace_the_original_request_error(self):
        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-not-real")
            cleanup = None
            try:
                with self.assertRaisesRegex(ValueError, "fixture-original-request"):
                    with instance:
                        cleanup = instance.socket_directory.cleanup
                        instance.socket_directory.cleanup = mock.Mock(side_effect=OSError("fixture-cleanup"))
                        raise ValueError("fixture-original-request")
                self.assertFalse(instance.thread.is_alive())
                self.assertEqual(len(instance.secret), 0)
            finally:
                if cleanup:
                    cleanup()

    def test_cleanup_failure_does_not_replace_the_original_startup_error(self):
        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-not-real")
            instance.socket_directory = mock.Mock()
            instance.socket_directory.cleanup.side_effect = OSError("fixture-cleanup")
            with mock.patch.object(instance, "_start", side_effect=ValueError("fixture-original-startup")):
                with self.assertRaisesRegex(ValueError, "fixture-original-startup"):
                    instance.__enter__()
            self.assertEqual(len(instance.secret), 0)

    def test_internal_wakeup_never_receives_a_credential_reply(self):
        real_socket = socket.socket
        received = []

        class Wake:
            def __init__(self):
                self.socket = real_socket(socket.AF_UNIX, socket.SOCK_STREAM)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.socket.close()

            def settimeout(self, value):
                self.socket.settimeout(value)

            def connect(self, endpoint):
                self.socket.connect(endpoint)
                received.append(self.socket.recv(64))

        with tempfile.TemporaryDirectory() as folder:
            instance = transport.Askpass(Path(folder), "fixture-not-real")
            listener = real_socket(socket.AF_UNIX, socket.SOCK_STREAM)
            wake = Wake()
            sockets = iter((listener, wake))

            def create_socket(*args, **kwargs):
                if "fileno" in kwargs:
                    return real_socket(*args, **kwargs)
                return next(sockets)

            try:
                with mock.patch.object(transport.socket, "socket", side_effect=create_socket):
                    instance.__enter__()
                    time.sleep(0.02)
                    instance.__exit__()
                self.assertEqual(received, [b""])
                self.assertFalse(instance.thread.is_alive())
            finally:
                listener.close()
                wake.socket.close()
                instance.__exit__()


if __name__ == "__main__":
    unittest.main()
