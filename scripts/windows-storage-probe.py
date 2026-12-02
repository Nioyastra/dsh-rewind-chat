"""Probe Windows file publication in a disposable directory, outside DSH.

Kill a real writer before/after replacing a log. The last case records why
applying the same operation to two session files cannot commit them together.
This checks process termination, not loss of power.
"""
import ctypes
from ctypes import wintypes
import multiprocessing
import os
from pathlib import Path
import sys
import tempfile
import unittest


def writer(root, stop_at, signal):
    move = ctypes.WinDLL("kernel32", use_last_error=True).MoveFileExW
    move.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD]
    move.restype = wintypes.BOOL
    replace_existing = 0x01
    write_through = 0x08

    def checkpoint(name):
        if name == stop_at:
            signal.send(name)
            signal.recv()  # The parent terminates the writer here.

    for name in ("parent", "child"):
        stage = root / (name + ".pending")
        with stage.open("xb") as output:
            output.write(b"new")
            output.flush()
            os.fsync(output.fileno())
        checkpoint("staged " + name)
        if not move(str(stage), str(root / name), replace_existing | write_through):
            raise ctypes.WinError(ctypes.get_last_error())
        checkpoint("replaced " + name)


@unittest.skipUnless(sys.platform == "win32", "requires native Windows")
class WindowsPublication(unittest.TestCase):
    def history_after_termination(self, stop_at):
        ctx = multiprocessing.get_context("spawn")
        with tempfile.TemporaryDirectory(prefix="dsh-rewind-win-") as folder:
            root = Path(folder)
            paths = (root / "parent", root / "child")
            for path in paths:
                path.write_bytes(b"old")
            observer, signal = ctx.Pipe()
            with observer, signal:
                process = ctx.Process(target=writer, args=(root, stop_at, signal))
                process.start()
                try:
                    signal.close()
                    self.assertTrue(observer.poll(30), "writer missed checkpoint")
                    self.assertEqual(observer.recv(), stop_at)
                finally:
                    process.kill()
                    process.join(10)
                    self.assertFalse(process.is_alive())
                    process.close()
            return tuple(path.read_bytes() for path in paths)

    def test_termination_before_replace_retains_originals(self):
        self.assertEqual(self.history_after_termination("staged parent"), (b"old", b"old"))

    def test_separate_replacements_expose_mixed_history(self):
        self.assertEqual(self.history_after_termination("replaced parent"), (b"new", b"old"))

    def test_termination_after_both_replacements_retains_new_files(self):
        self.assertEqual(self.history_after_termination("replaced child"), (b"new", b"new"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
