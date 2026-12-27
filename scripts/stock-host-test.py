"""Install the tarball into unmodified DSH; verify the native ID before and after removing it."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import runpy
import tempfile
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
contains, check_context, wait = (helpers[name] for name in ("contains", "check_context", "wait"))


def edit_request(host, sid, corrected):
    result = host.post("rewind/latest", {"sessionId": sid})
    assert result["supported"], result
    point = result["point"]
    assert point and point["editable"], point
    return {"sessionId": sid, "requestId": str(uuid.uuid4()), "turnId": point["turnId"],
            "revision": point["revision"], "text": corrected}


def commit(host, payload):
    reply = host.post("rewind/commit", payload)
    assert reply == {"sessionId": payload["sessionId"], "requestId": payload["requestId"], "refreshHistory": True}


def reject(host, payload):
    try:
        host.post("rewind/commit", payload)
    except RuntimeError as error:
        assert "HTTP 409" in str(error), str(error)
        return
    raise AssertionError("unexpectedly committed")


def session_ids(host):
    return {row["sessionId"] for row in host.remote("session/list", {"_request": {}})["items"]}


def check_native(host, sid, retained, forbidden):
    # In 0.4 events is the single paged history endpoint.
    for operation in (("events", "page") if host.version.startswith(("0.2.", "0.3.")) else ("events",)):
        frame = host.rpc(operation, {"address": {"kind": "session", "sessionId": sid}, "maxMessages": 100})
        assert all(contains(frame, marker) for marker in retained), operation
        assert not any(contains(frame, marker) for marker in forbidden), operation
    for marker in forbidden[:1] + retained[:1]:
        should_match = marker in retained
        def correct():
            ids = host.search(marker)
            return (sid in ids) == should_match
        wait(correct, "native search to reflect the corrected history")


def check_submission_boundaries(host, model):
    # A first-ever correction has no earlier user turn to use as a boundary.
    sid = host.create()
    first, answer = model.add("first-ever")
    corrected, _ = model.add("first-ever-corrected")
    host.send(sid, first)
    host.finished(sid, first)
    commit(host, edit_request(host, sid, corrected))
    host.finished(sid, corrected)
    check_context(model.session_calls(sid)[-1], [corrected], [first, answer])

    # B enters the persisted inbox before the end of A. A raw prefix splice would replay B.
    sid = host.create()
    a, a_answer = model.add("pending-before-B", hold=True)
    b, b_answer = model.add("queued-B")
    edited, _ = model.add("queued-correction")
    try:
        host.send(sid, a)
        wait(lambda: model.session_calls(sid), "A reached the model")
        host.send(sid, b)
    finally:
        model.gates[a].set()
    host.finished(sid, b)
    commit(host, edit_request(host, sid, edited))
    host.finished(sid, edited)
    check_context(model.session_calls(sid)[-1], [a, a_answer, edited], [b, b_answer])
    print("PASS edit first-ever message, and edit B queued while A was generating", flush=True)


def run():
    model = helpers["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-rewind-stock-") as directory, model.serve() as url:
        host = helpers["Harness"](Path(directory), url)
        host.prepare()
        with host.overlay.open("a") as overlay:
            overlay.write("- id: session-query-sqlite\n  config:\n    path: " + str(host.root / "query.sqlite") + "\n    openAt: first-search\n")
        with host.run():
            sid = host.create()
            keep, keep_reply = model.add("keep")
            old, old_reply = model.add("old")
            edited, edited_reply = model.add("corrected")
            for message in (keep, old):
                host.send(sid, message)
                host.finished(sid, message)
            baseline = session_ids(host)
            # Warm native readers and search before the revision, to catch stale caches.
            check_native(host, sid, [old, old_reply], [edited])
            request = edit_request(host, sid, edited)
            with ThreadPoolExecutor(max_workers=2) as pool:
                for future in [pool.submit(commit, host, request) for _ in range(2)]:
                    future.result()
            host.finished(sid, edited)
            assert session_ids(host) == baseline
            assert len(model.session_calls(sid)) == 3, "retry admitted the same correction twice"
            check_context(model.session_calls(sid)[-1], [keep, keep_reply, edited], [old, old_reply])
            assert "dsh_session_log" in model.session_calls(sid)[-1]
            check_native(host, sid, [edited, edited_reply, keep], [old, old_reply])
            reject(host, dict(request, requestId=str(uuid.uuid4())))
            print("PASS unchanged native ID, model wire, paged history, warmed search, concurrent retry and stale edit", flush=True)

            summary = "summary-of-withdrawn-" + uuid.uuid4().hex
            model.checkpoint = summary
            host.remote("commands/execute", {"agentId": sid, "line": "/compact", "submittedAttachments": []})
            assert contains(host.events(sid), summary)
            revised, revised_reply = model.add("after-compact")
            commit(host, edit_request(host, sid, revised))
            host.finished(sid, revised)
            hidden = [old, old_reply, edited, edited_reply, summary]
            check_context(model.session_calls(sid)[-1], [keep, keep_reply, revised], hidden)
            check_native(host, sid, [revised, revised_reply, keep], hidden)
            assert session_ids(host) == baseline
            print("PASS second edit removed B and its compaction from model input", flush=True)

            check_submission_boundaries(host, model)
            worker_chat = host.create()
            late_task, late_answer = model.add("held-child", hold=True)
            spawn, _ = model.add("spawn-old", ("subagent_fork", {
                "name": "held-worker", "description": "held until inspection", "prompt": late_task}))
            try:
                host.send(worker_chat, spawn)
                wait(lambda: any(s != worker_chat and contains(b["messages"][-1], late_task)
                                 for s, b in model.calls), "old child in flight")
                host.finished(worker_chat, spawn)
                point = host.post("rewind/latest", {"sessionId": worker_chat})["point"]
                assert point and not point["editable"], point
                reject(host, dict(sessionId=worker_chat, turnId=point["turnId"], revision=point["revision"],
                                  requestId=str(uuid.uuid4()), text="unexpected-correction"))
            finally:
                model.gates[late_task].set()
            wait(lambda: contains(host.events(worker_chat), late_answer), "original child reply")
            assert not contains(host.events(worker_chat), "unexpected-correction")
            print("PASS active child edit refused; its result still arrives in the unmodified conversation", flush=True)
            saved_mention = next(row["mention"] for row in host.remote("sessionReferenceResolver/candidates",
                {"agentId": worker_chat, "query": ""}) if row["sessionId"] == sid)
        with host.run():
            check_native(host, sid, [revised, revised_reply, keep], hidden)
            assert sid in session_ids(host)
            # Activate the current ordinary agent before hot removal; the plugin
            # must not own the lifetime of the resumed native conversation.
            active, _ = model.add("before-hot-uninstall")
            host.send(sid, active)
            host.finished(sid, active)
            # This profile contains only test data and the locally packed plugin.
            result = host.remote("pluginManager/removeBundle", {"name": host.package_name})
            assert "fail" not in str(result).lower(), result
            assert not host.plugin.exists(), "package manager retained the plugin on disk"
            try:
                host.post("rewind/latest", {"sessionId": sid})
            except RuntimeError as error:
                assert "HTTP 404" in str(error), error
            else:
                raise AssertionError("plugin route was still active after removal")
            follow, _ = model.add("hot-uninstalled")
            host.send(sid, follow)
            host.finished(sid, follow)
            check_context(model.session_calls(sid)[-1], [keep, revised, follow], hidden)
            print("PASS hot uninstall removed routes, open native chat remained writable", flush=True)
        with host.run():
            check_native(host, sid, [revised, revised_reply, keep], hidden)
            follow, _ = model.add("after-uninstall")
            host.send(sid, follow)
            host.finished(sid, follow)
            check_context(model.session_calls(sid)[-1], [keep, keep_reply, revised, follow], hidden)
            recipient = host.create()
            marker = "reference-recheck-" + uuid.uuid4().hex
            host.send(recipient, marker + " " + saved_mention)
            host.finished(recipient, marker)
            check_context(model.session_calls(recipient)[-1], [keep, revised, revised_reply], hidden)
            new_task, _ = model.add("new-child")
            new_spawn, _ = model.add("new-fork", ("subagent_fork", {
                "name": "new-worker", "description": "Check retained history", "prompt": new_task}))
            host.send(sid, new_spawn)
            host.finished(sid, new_spawn)
            wire = wait(lambda: next((b for s, b in model.calls if s != sid and contains(b["messages"][-1], new_task)), None),
                        "new child after uninstall")
            check_context(wire, [keep, revised, new_task], hidden)
            print("PASS restart, uninstall, saved @ reference, ordinary send and new child used only revised history", flush=True)
        assert not model.errors, model.errors


if __name__ == "__main__":
    run()
