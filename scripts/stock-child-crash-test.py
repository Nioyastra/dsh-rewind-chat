"""Kill isolated rc.5 at tree publication, uninstall offline, read all logs with stock DSH."""
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import uuid

cases = runpy.run_path(str(Path(__file__).with_name("stock-child-rewind-test.py")))
stock, harness = cases["stock"], cases["helpers"]
search = cases["search"]
child_events = cases["child_events"]
contains, wait = stock["contains"], stock["wait"]


@contextmanager
def crash_profile():
    folder = Path(tempfile.mkdtemp(prefix="dsh-tree-crash-"))
    try:
        yield folder
    finally:
        # Windows can keep the native addon mapped briefly after taskkill returns.
        deadline = time.monotonic() + 10
        while True:
            try:
                shutil.rmtree(folder)
                break
            except PermissionError as error:
                if getattr(error, "winerror", None) not in (5, 32, 33) or time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)


def stop_at_pointer(plugin, marker, before):
    # A test-only barrier in the isolated installed copy pauses the writer.
    # Replace, never overwrite, a possible package-manager hard link.
    windows = os.name == "nt"
    helper = plugin.parent / "lib" / ("stock-windows-storage.js" if windows else "stock-tree-storage.js")
    lines = helper.read_text().splitlines()
    switch = "    if (!tx.commit(handle)) throw transactionError()" if windows else "    await rename(join(transaction, 'next'), join(transaction, 'active'))"
    assert lines.count(switch) == 1, "transaction publication site has changed"
    index = lines.index(switch)
    after = ["    committed = true"] if windows else ["    switched = true", "    await syncDir(transaction)"]
    assert lines[index + 1:index + 1 + len(after)] == after
    insert_at = index if before else index + 1 + len(after)
    lines[insert_at:insert_at] = [
        f"    writeFileSync({json.dumps(str(marker))}, String(process.pid))",
        "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)" if windows else "    await new Promise(() => {})",
    ]
    lines.insert(0, "import { writeFileSync } from 'node:fs'")
    replacement = "\n".join(lines) + "\n"
    temporary = helper.with_suffix(".test-stage")
    temporary.write_text(replacement)
    os.replace(temporary, helper)


def kill_commit(host, params, marker, child, competing):
    with ThreadPoolExecutor(max_workers=1) as pool:
        operation = pool.submit(host.post, "rewind/commit", params)
        def at_barrier():
            if operation.done():
                raise AssertionError(f"commit returned before crash barrier: {operation.result()}")
            return marker.read_text() if marker.exists() else None
        pid = int(wait(at_barrier, "isolated host reached publication boundary"))
        try:
            # Windows publishes synchronously; its event loop cannot admit
            # another RPC inside the native transaction.
            if os.name != "nt":
                try:
                    host.remote("subagents/prompt", {"request": {"childSessionId": child, "delivery": "queue",
                                "requestId": str(uuid.uuid4()), "content": [{"type": "text", "text": competing}]}})
                except RuntimeError as error:
                    assert "subagent/" in str(error), error
                else:
                    raise AssertionError("DSH admitted a competing child prompt during the tree commit")
        finally:
            if os.name == "nt":
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], check=True, stdout=subprocess.DEVNULL)
            else:
                os.kill(pid, signal.SIGKILL)
        try:
            operation.result()
        except (http.client.RemoteDisconnected, ConnectionResetError, urllib.error.URLError, socket.timeout):
            pass
        else:
            raise AssertionError("the killed request returned a receipt")


def check_case(before, reused):
    model = harness["Model"]()
    with crash_profile() as folder, model.serve() as url:
        host = harness["Harness"](folder, url)
        host.prepare()
        with host.overlay.open("a") as overlay:
            overlay.write(f"- id: session-query-sqlite\n  config:\n    path: {folder / 'query.sqlite'}\n    openAt: first-search\n")
        marker = folder / "publication.pid"
        stop_at_pointer(host.plugin, marker, before)
        a_task, a_report = model.add("retained-child-task")
        b_task, b_report = model.add("withdrawn-child-task")
        a = cases["spawn"](model, a_task) if reused else model.add("A")[0]
        b = cases["tell"](model, b_task) if reused else cases["spawn"](model, b_task)
        corrected, _ = model.add("replacement")
        with host.run():
            parent = host.create()
            host.send(parent, a)
            host.finished(parent, a)
            if reused:
                host.finished(parent, a_report)
            host.send(parent, b)
            host.finished(parent, b)
            host.finished(parent, b_report)
            child = cases["worker_id"](model, parent, b_task)
            if reused:
                assert contains(child_events(host, parent, child), a_report)
            assert contains(child_events(host, parent, child), b_report)
            indexed, query = cases["searchable_history"](host, parent, child, b, b_task)
            assert indexed in search(host, query), "SQLite search must already index the original task"
            request = stock["edit_request"](host, parent, corrected)
            competing, _ = model.add("competing-child-admission")
            kill_commit(host, request, marker, child, competing)

        # No recovery hook or patched host can select/reconstruct a generation.
        # The stock package manager removes our instrumented copy before boot.
        subprocess.run([host.dsh, "plugin", "--profile", "web", "remove", host.package_name], cwd=host.work,
                       env={**host.env, "npm_config_offline": "true", "npm_config_ignore_scripts": "true"},
                       stdout=subprocess.DEVNULL, check=True)
        assert not host.plugin.exists()
        with host.run():
            root_log = host.events(parent)
            assert contains(root_log, a)
            assert contains(root_log, b) == before
            assert contains(root_log, b_report) == before
            assert contains(root_log, corrected) != before
            assert (indexed in search(host, query)) == before
            if before or reused:
                child_log = child_events(host, parent, child)
                assert contains(child_log, b_task) == before
                assert contains(child_log, b_report) == before
                if reused:
                    assert contains(child_log, a_task) and contains(child_log, a_report)
            else:
                try:
                    child_events(host, parent, child)
                except RuntimeError as error:
                    assert "not-found" in str(error), error
                else:
                    raise AssertionError("a child created in B still has an addressable session")
            # Probe a saved @child link independently of the main chat's catalog.
            encoded = urlsafe_b64encode(json.dumps(child).encode()).decode().rstrip("=")
            mention = f"@[reviewer](dsh-session:{encoded})"
            recipient = host.create()
            question, _ = model.add("fetch-saved-reference")
            host.send(recipient, question + " " + mention)
            wait(lambda: any(row["type"] == "turn/end" for row in host.events(recipient)), "reference resolution")
            referenced = model.session_calls(recipient)
            # The referenced surface includes assistant answers. The 0.3
            # renderer omits delegated prompts, including the initial one.
            assert any(contains(call["messages"], b_report) for call in referenced) == before
            if not before:
                assert not any(contains(call["messages"], b_task) for call in referenced)
            if reused:
                assert any(contains(call["messages"], a_report) for call in referenced)
            # Only now resume the original parent, after independently checking
            # both durable histories. Stock DSH can append to the selected
            # generation even when the plugin died before flattening the links.
            fresh, _ = model.add("ordinary-parent-followup")
            host.send(parent, fresh)
            host.finished(parent, fresh)
            follow = next(call for call in model.session_calls(parent) if contains(call["messages"][-1], fresh))
            assert contains(follow["messages"], b) == before
            if before or reused:
                fresh_child, fresh_result = model.add("ordinary-child-followup")
                host.remote("subagents/prompt", {"request": {"childSessionId": child, "delivery": "queue",
                            "requestId": str(uuid.uuid4()), "content": [{"type": "text", "text": fresh_child}]}})
                host.finished(parent, fresh_result)
                child_wire = next(call for call in model.session_calls(child) if contains(call["messages"][-1], fresh_child))
                assert contains(child_wire["messages"], b_task) == before
                assert contains(child_wire["messages"], b_report) == before
            assert not any(contains(call["messages"], competing) for call in model.session_calls(child))
            assert not model.errors, model.errors
        print("PASS SIGKILL", "before" if before else "after", "tree switch with",
              "reused" if reused else "B-created", "child: consistent native logs, search, saved reference and normal follow-up without plugin", flush=True)


if __name__ == "__main__":
    for before_switch in (True, False):
        for reused_child in (True, False):
            check_case(before_switch, reused_child)
