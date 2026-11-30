#!/usr/bin/env python3
"""Check ownership of a worker created before the selected rewind point."""
from pathlib import Path
import runpy
import tempfile
import uuid

live = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
Harness, Model = live["Harness"], live["Model"]
wait, contains, check_context = live["wait"], live["contains"], live["check_context"]


def send_result(requests, message):
    """Match the native tool result to this send_message invocation by its tool-use ID."""
    for body in requests:
        call_ids = set()
        for message_row in body["messages"]:
            for block in message_row["content"]:
                if block["type"] == "tool_use" and block["name"] == "send_message":
                    if block["input"].get("message") == message:
                        call_ids.add(block["id"])
                elif block["type"] == "tool_result" and block["tool_use_id"] in call_ids:
                    return block
    raise AssertionError("Missing send_message result for " + message)


def retained_worker_case(host, model):
    worker = "reviewer"
    initial_job, first_report = model.add("historical-worker-report")
    a, _ = model.add("spawn", ("subagent_fork", {
        "name": worker, "description": "Review the conversation", "prompt": initial_job}))
    second_job, late_report = model.add("second-worker-report", hold=True)
    b, _ = model.add("reuse", ("send_message", {"agent": worker, "message": second_job}))
    new_message, _ = model.add("different-tree-worker")
    edited, _ = model.add("edited", ("send_message", {"agent": worker, "message": new_message}))

    source = host.create()
    host.send(source, a)
    host.finished(source, a)
    worker_id = wait(lambda: next((sid for sid, req in model.calls if sid != source
                                  and contains(req["messages"][-1], initial_job)), None),
                     "A's worker to start")
    host.finished(source, first_report)

    host.send(source, b)
    wait(lambda: any(contains(req["messages"][-1], second_job) for req in model.session_calls(worker_id)),
         "B to wake the same worker by name")
    host.finished(source, b)
    delivered = send_result(model.session_calls(source), second_job)
    assert not delivered.get("is_error") and contains(delivered, "delivered to agent " + worker), delivered
    check_context(model.session_calls(worker_id)[-1], [initial_job, first_report, second_job], [new_message])

    branch = host.branch(source, b)
    assert not model.session_calls(branch), "Rewinding alone made a model request"
    host.send(branch, edited)
    host.finished(branch, edited)
    rejected = send_result(model.session_calls(branch), new_message)
    assert rejected.get("is_error") is True, rejected
    assert any(f'subagent "{worker}" is unavailable' in block.get("text", "")
               for block in rejected["content"]), rejected

    # The root turn has finished, but its old worker is still active.
    method = "workspace/archiveSession"
    response = host.post(method, {"type": "client-request", "rpcId": str(uuid.uuid4()),
                         "method": method, "payload": {"args": {"request": {"sessionId": source}}}})["result"]
    assert not response["ok"] and response["error"]["code"] == "workspace/session-active", response
    assert any(activity["kind"] == "subagent" for activity in response["error"]["details"]["activity"])
    model.gates[second_job].set()
    host.finished(source, late_report)
    follow, _ = model.add("after-worker-completion")
    host.send(branch, follow)
    host.finished(branch, follow)

    assert contains(host.events(source), late_report), "The original parent missed its worker's reply"
    assert not contains(host.events(branch), late_report), "The reply was delivered into the new tree"
    assert all(not contains(req, new_message) for req in model.session_calls(worker_id)), (
        "The branch's send_message reached the original worker")
    assert any(contains(req["messages"], late_report) for req in model.session_calls(source)), (
        "The late worker reply never reached the source model")
    for req in model.session_calls(branch):
        check_context(req, [a, first_report, edited], [b, second_job, late_report])
        assert "dsh_session_log" in req, "Missing provider session-log metadata"
    check_context(model.session_calls(branch)[-1], [follow], [b, second_job, late_report])
    archived = host.remote("workspace/archiveSession", {"request": {"sessionId": source}})["archivedSessionIds"]
    assert source in archived and branch not in archived
    assert {source, branch} <= set(host.workspace()["sessionIds"]), "Archive detached a workspace member"
    assert contains(host.events(source), b), "Archive removed the source history"
    return source, branch, [a, first_report, edited, follow], [b, second_job, late_report]


def main():
    with tempfile.TemporaryDirectory(prefix="dsh-retained-worker-") as directory:
        model = Model()
        with model.serve() as url:
            host = Harness(Path(directory), url)
            host.prepare(branch_baseline=True)
            with host.run():
                source, branch, retained, withdrawn = retained_worker_case(host, model)
            with host.run():
                # Restoring the already-unarchived branch is a no-op returning the native archive set.
                archive_set = host.remote("workspace/unarchiveSession", {"request": {"sessionId": branch}})
                assert source in archive_set["archivedSessionIds"] and branch not in archive_set["archivedSessionIds"]
                cold, _ = model.add("after-archive-restart")
                host.send(branch, cold)
                host.finished(branch, cold)
                check_context(model.session_calls(branch)[-1], [*retained, cold], withdrawn)
                archive_set = host.remote("workspace/unarchiveSession", {"request": {"sessionId": source}})
                assert source not in archive_set["archivedSessionIds"]
                restored, _ = model.add("source-restored")
                host.send(source, restored)
                host.finished(source, restored)
                check_context(model.session_calls(source)[-1], [restored, *withdrawn], [cold])
            assert not model.errors, model.errors
    print("PASS retained worker ownership and late delivery")
    print("PASS active worker blocks archive, idle archive survives restart, source can be restored")


if __name__ == "__main__":
    main()
