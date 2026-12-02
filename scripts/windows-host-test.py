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
delegation = runpy.run_path(str(Path(__file__).with_name("stock-child-rewind-test.py")))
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


def check_tree_refusal(host, model, reused):
    """A rejected multi-log edit must survive a restart without changing either history."""
    with host.run():
        parent = host.create()
        if reused:
            first_task, first_report = model.add("first-task")
            first_prompt = delegation["spawn"](model, first_task)
            host.send(parent, first_prompt)
            host.finished(parent, first_report)
            original_worker = delegation["worker_id"](model, parent, first_task)
        task, report = model.add("last-task")
        send_task = delegation["tell"] if reused else delegation["spawn"]
        prompt = send_task(model, task)
        host.send(parent, prompt)
        host.finished(parent, report)
        worker = delegation["worker_id"](model, parent, task)
        if reused:
            assert worker == original_worker

        def histories():
            return host.events(parent), delegation["child_events"](host, parent, worker)

        corrected, _ = model.add("declined-correction")
        request = delegation["stock"]["edit_request"](host, parent, corrected)
        preview = host.post("rewind/begin", request)
        actions = {item["id"]: item["action"] for item in preview["impact"]}
        assert actions == {worker: "rewind" if reused else "remove"}, preview
        before = histories()
        assert helpers["contains"](before[0], prompt) and helpers["contains"](before[1], report)
        try:
            host.post("rewind/commit", {**request, "impactRevision": preview["impactRevision"]})
        except RuntimeError as error:
            assert "HTTP 409" in str(error) and "Single-chat experiment only." in str(error), error
        else:
            raise AssertionError("Single-chat prototype accepted a multi-log change")
        assert histories() == before, "A refused edit changed the visible history"

    with host.run():
        assert histories() == before, "A refused edit changed the persisted history"
        assert not any(helpers["contains"](call, corrected) for _, call in model.calls)
    assert not model.errors, model.errors
    print("PASS refused edit preserved parent and", "reused" if reused else "new",
          "subagent immediately and after restart", flush=True)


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
        for reused in (False, True):
            profile = root / ("reused-child" if reused else "new-child")
            profile.mkdir()
            model = helpers["Model"]()
            with model.serve() as url:
                host = helpers["Harness"](profile, url)
                trial_copy(host, archive, koffi)
                check_tree_refusal(host, model, reused)


if __name__ == "__main__":
    run()
