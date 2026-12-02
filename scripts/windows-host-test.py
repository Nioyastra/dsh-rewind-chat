"""Check the released plugin and a single-log prototype in disposable native DSH profiles."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import urllib.request

steer = runpy.run_path(str(Path(__file__).with_name("stock-steer-rewind-test.py")))
helpers = steer["helpers"]
PACKAGE = helpers["PACKAGE"]
ARCHIVE = PACKAGE + "-0.6.0.tgz"
SHA256 = "7586f00197b95de4068c4ba8cadf0aa89868287f9fe89e1af091d6e2f59bd7de"


def trial_copy(host, tarball, koffi):
    host.install(tarball)
    lib = host.plugin.resolve().parent / "lib"
    assert lib.is_relative_to(host.root.resolve())

    def modify(name, changes):
        target = lib / name
        source = target.read_text(encoding="utf-8")
        for original, replacement in changes:
            assert source.count(original) == 1, original
            source = source.replace(original, replacement)
        # Package managers may have hard-linked these files into a store.
        staged = target.with_suffix(".trial")
        staged.write_text(source, encoding="utf-8")
        staged.replace(target)

    binding = """
import { createRequire } from 'node:module'
import { toNamespacedPath } from 'node:path'
const ffi = createRequire(import.meta.url)(KOFFI_PATH)
const kernel = ffi.load('kernel32.dll')
const move = kernel.func('__stdcall', 'MoveFileExW', 'int', ['str16', 'str16', 'uint'])
const lastError = kernel.func('__stdcall', 'GetLastError', 'uint', [])
""".replace("KOFFI_PATH", json.dumps(koffi))
    modify("stock-storage.js", [
        ("export const conflict", binding + "\nexport const conflict"),
        ("process.platform !== 'win32' && ", ""),
        ("  const directory = await open(parent, 'r')", ""),
        ("await rename(temp, path)", "if (!move(toNamespacedPath(temp), toNamespacedPath(path), 9)) throw Error('MoveFileExW: ' + lastError())"),
        ("    await directory.sync()", ""),
        ("    try {\n      if (staged) await unlink(temp)\n    } finally { await directory.close() }", "    if (staged) await unlink(temp)"),
    ])
    modify("stock-owner.js", [
        ("if (changed.length) await publishNativeTree(storage, lease, next, changed)",
         "if (changed.length) throw conflict('storage-unsupported', 'Single-chat experiment only.')"),
    ])


def run():
    if sys.platform != "win32":
        raise SystemExit("This experiment requires native Windows.")
    with tempfile.TemporaryDirectory(prefix="dsh-win-host-") as tmp:
        root = Path(tmp)
        archive = root / ARCHIVE
        with urllib.request.urlopen("https://github.com/Yestardays/dsh-plugin-chat-rewind/releases/download/v0.6.0/" + ARCHIVE,
                                    timeout=60) as response:
            archive.write_bytes(response.read())
        assert hashlib.sha256(archive.read_bytes()).hexdigest() == SHA256
        model = helpers["Model"]()
        with model.serve() as url:
            baseline = root / "baseline"
            baseline.mkdir()
            host = helpers["Harness"](baseline, url)
            host.install(archive)
            with host.run():
                sid = host.create()
                prompt, answer = model.add("windows-baseline")
                host.send(sid, prompt)
                host.finished(sid, prompt)
                assert helpers["contains"](host.events(sid), answer)
                assert host.post("rewind/latest", {"sessionId": sid}) == {"supported": False, "point": None}
            assert not model.errors, model.errors
        print("PASS official release installed, normal chat completed, Windows rewind disabled", flush=True)
        # Resolve the same native FFI package used by the official DSH JSONL provider.
        koffi = subprocess.check_output(["node", "-p",
            "require.resolve('koffi', {paths: [require.resolve('@deepseek-ai/dsh-session-persistence-jsonl')]})"],
            cwd=os.environ["DSH_TEST_TOOLS"], text=True).strip()
        for running in (False, True):
            profile = root / ("running" if running else "cold")
            profile.mkdir()
            steer["exercise"](profile, running, prepare=lambda host: trial_copy(host, archive, koffi))


if __name__ == "__main__":
    run()
