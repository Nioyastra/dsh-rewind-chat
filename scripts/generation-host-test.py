"""Test real DSH execution and worker isolation with an experimental host owner, in a disposable profile."""
from pathlib import Path
import runpy
import shutil
import tempfile
import uuid

repo = Path(__file__).resolve().parents[1]
tools = runpy.run_path(str(repo / "scripts/live-test.py"))
contains, wait, check_context = (tools[key] for key in ["contains", "wait", "check_context"])


def install_lab(host, *, expose_editor=False):
    root = host.plugin.parent.resolve()
    assert root.is_relative_to(host.root.resolve()), "install fixture only into this test's private profile"
    shutil.copytree(repo / "host", root / "host")
    (root / "scripts").mkdir(exist_ok=True)
    shutil.copy2(repo / "scripts/generation-fixture.mjs", root / "scripts")
    if expose_editor:
        # Only the integrated patched-host browser test opts into public UI.
        adapter = root / "scripts/generation-fixture.mjs"
        adapter.write_text(adapter.read_text().replace(
            "  for (const [name, action]", "  ctx.provide('chatRewindOwner', local.get())\n  for (const [name, action]"))
    path = root / "lib/index.js"
    source = path.read_text().replace("export const inject = ['connection']", """export const inject = [
      'connection', 'sessionPersistence', 'sessions', 'agents', 'sessionQuery', 'agentDefaultModel', 'agentPresets',
    ]""").replace("export function apply(ctx) {", "export function apply(ctx) {\n  mountExperiment(ctx)")
    assert "mountExperiment(ctx)" in source
    path.write_text("import { mountExperiment } from '../scripts/generation-fixture.mjs'\n" + source)


def latest(host, sid):
    return host.post("rewind-lab/latest", {"sessionId": sid})["point"]


def edit(host, sid, text):
    point = latest(host, sid)
    request = {"sessionId": sid, "turnId": point["turnId"], "revision": point["revision"],
               "text": text, "requestId": str(uuid.uuid4())}
    assert point["editable"], point
    receipt = host.post("rewind-lab/commit", request)
    assert receipt == {"sessionId": sid, "requestId": request["requestId"]}
    assert host.post("rewind-lab/commit", request) == receipt
    return request, host.post("rewind-lab/resolve", {"sessionId": sid})["executionSessionId"]


def main():
    model = tools["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-generation-host-") as directory, model.serve() as url:
        host = tools["Harness"](Path(directory), url)
        host.prepare()
        install_lab(host)
        with host.run():
            root = host.create()
            keep, answer = model.add("kept")
            old_job, late = model.add("old-job", hold=True)
            old, _ = model.add("old-turn", ("subagent_fork", {
                "name": "old-worker", "description": "Held until after correction", "prompt": old_job}))
            replacement, _ = model.add("edited")
            host.send(root, keep)
            host.finished(root, keep)
            host.send(root, old)
            host.finished(root, old)
            wait(lambda: any(s != root and contains(body["messages"][-1], old_job) for s, body in model.calls),
                 "first worker reaching the provider")
            req, execution = edit(host, root, replacement)
            host.finished(execution, replacement)
            model.gates[old_job].set()
            wait(lambda: contains(host.events(root), late), "late result returning to its original execution")
            assert all(not contains(host.post("rewind-lab/events", {"sessionId": root}), marker)
                       for marker in [old, old_job, late])
            assert len(model.session_calls(execution)) == 1, "Retry enqueued the replacement twice"
            body = model.session_calls(execution)[0]
            assert "dsh_session_log" in body
            check_context(body, [keep, answer, replacement], [old, old_job, late])
            print("PASS live correction, stable public receipt, single model call, old worker reported only to old execution", flush=True)

            child_job, _ = model.add("fresh-job")
            spawn, _ = model.add("fresh-fork", ("subagent_fork", {
                "name": "fresh-worker", "description": "Check inherited context", "prompt": child_job}))
            host.send(execution, spawn)
            host.finished(execution, spawn)
            new_child = wait(lambda: next((body for s, body in model.calls
                             if s != execution and contains(body["messages"][-1], child_job)), None), "new child")
            check_context(new_child, [keep, answer, replacement, child_job], [old, old_job, late])
            print("PASS new native fork inherited A and corrected B only", flush=True)

            streaming = host.create()
            first, first_result = model.add("stream-keep")
            wrong, late_answer = model.add("streaming-original", hold=True)
            correct, _ = model.add("streaming-correction")
            host.send(streaming, first)
            host.finished(streaming, first)
            host.send(streaming, wrong)
            wait(lambda: len(model.session_calls(streaming)) == 2, "original answer in flight")
            assert latest(host, streaming)["phase"] == "running"
            try:
                _, replacement_id = edit(host, streaming, correct)
                host.finished(replacement_id, correct)
            finally:
                model.gates[wrong].set()
            host.finished(streaming, wrong)
            check_context(model.session_calls(replacement_id)[0], [first, first_result, correct], [wrong, late_answer])
            assert not contains(host.post("rewind-lab/events", {"sessionId": streaming}), late_answer)
            print("PASS submitting during the original model request fences its late main-agent answer", flush=True)
        with host.run():
            assert host.post("rewind-lab/resolve", {"sessionId": root})["executionSessionId"] == execution
            assert host.post("rewind-lab/commit", req)["sessionId"] == root
            follow, _ = model.add("after-restart")
            host.send(execution, follow)
            host.finished(execution, follow)
            check_context(model.session_calls(execution)[-1], [keep, replacement, follow], [old, old_job, late])
            assert not model.errors, model.errors
            print("PASS persistent receipt and active execution after real host restart", flush=True)


if __name__ == "__main__":
    main()
