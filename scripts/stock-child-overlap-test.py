"""Real rc.5 child steers during an unfinished A, and later steers to a pre-existing grandchild."""
import argparse
import runpy
import tempfile
import time
import uuid
from pathlib import Path

cases = runpy.run_path(str(Path(__file__).with_name("stock-child-rewind-test.py")))
stock, helpers = cases["stock"], cases["helpers"]
contains, wait = cases["contains"], cases["wait"]


def events(host, parent, child):
    page = host.rpc("events", {"address": {"kind": "subagent", "mode": "continuable",
                    "childSessionId": child, "parentSessionId": parent}, "maxMessages": 100})
    return [row["event"] for row in page["records"] if row["type"] == "event"]


def completed(log, marker):
    last = next((e for e in reversed(log) if e["type"] in ("turn/start", "turn/end")), None)
    return contains(log, marker) and last is not None and last["type"] == "turn/end"


def overlap(host, model):
    root = host.create()
    a_task, a_report = model.add("A-child-held", hold=True)
    a = cases["spawn"](model, a_task)
    b_task, b_report = model.add("B-child-steer")
    b = cases["tell"](model, b_task)
    try:
        host.send(root, a)
        host.finished(root, a)
        child = cases["worker_id"](model, root, a_task)
        host.send(root, b)
        host.finished(root, b)
        def admitted_during_a():
            log = events(host, root, child)
            return (any(e["type"] == "agent/inbox/spliced" and contains(e["data"]["inserted"], b_task) for e in log)
                    and not contains(log, a_report))
        wait(admitted_during_a, "B admitted while A model result was still held")
        point = host.post("rewind/latest", {"sessionId": root})["point"]
        assert not point["editable"] and not point["canInterrupt"] and point["canDraft"], point
        try:
            host.post("rewind/begin", {"sessionId": root, "turnId": point["turnId"],
                      "revision": point["revision"], "requestId": str(uuid.uuid4())})
        except RuntimeError as error:
            assert "HTTP 409" in str(error) and '"interrupted":true' not in str(error), str(error)
        else:
            raise AssertionError("A mixed child activation was accepted for interruption")
    finally:
        model.gates[a_task].set()
    wait(lambda: completed(events(host, root, child), b_report), "A and B finished in child")
    host.finished(root, b_report)
    root_before = host.events(root)
    child_before = events(host, root, child)
    assert contains(child_before, a_report) and contains(child_before, b_report)
    point = host.post("rewind/latest", {"sessionId": root})["point"]
    assert not point["editable"] and point["reasonCode"] == "stock-child-history", point
    stock["reject"](host, {"sessionId": root, "turnId": point["turnId"], "revision": point["revision"],
                    "text": "unaccepted replacement", "requestId": str(uuid.uuid4())})
    assert host.events(root) == root_before and events(host, root, child) == child_before
    print("PASS B admitted while child A was running; ambiguous rewind refused after completion, "
          "original A and B results and both event streams preserved", flush=True)


def nested(host, model):
    root = host.create()
    grand_task, grand_answer = model.add("A-grandchild")
    child_task, _ = model.add("A-create-leaf", ("subagent_fork", {"name": "leaf", "description": "Read synthetic input", "prompt": grand_task}))
    a = cases["spawn"](model, child_task)
    host.send(root, a)
    host.finished(root, a)
    child = cases["worker_id"](model, root, child_task)
    grandchild = cases["worker_id"](model, child, grand_task)
    wait(lambda: completed(events(host, child, grandchild), grand_answer), "A completed in grandchild")
    wait(lambda: host.post("rewind/latest", {"sessionId": root})["point"]["editable"], "initial nested tree settled")
    child_before = events(host, root, child)
    grand_before = events(host, child, grandchild)
    # Model latency supplies a quiet window for the asynchronous checkpoint;
    # the nested case cannot pass through the direct-leaf historical fallback.
    b_task, b_answer = model.add("B-grandchild")
    b, _ = model.add("B-reuse-grandchild", ("send_message", {"agent": "reviewer/leaf", "message": b_task}), hold=True)
    try:
        host.send(root, b)
        wait(lambda: any(contains(c["messages"][-1], b) for c in model.session_calls(root)), "B model call")
        time.sleep(0.2)
    finally:
        model.gates[b].set()
    host.finished(root, b)
    wait(lambda: completed(events(host, child, grandchild), b_answer), "B completed in same grandchild")
    corrected, _ = model.add("replace-B")
    request = wait(lambda: eligible(host, root, corrected), "nested tree ready for rewind")
    stock["commit"](host, request)
    host.finished(root, corrected)
    assert events(host, root, child) == child_before
    assert events(host, child, grandchild) == grand_before
    assert contains(grand_before, grand_task) and contains(grand_before, grand_answer)
    ask, answer = model.add("grandchild-after-edit")
    follow, _ = model.add("send-again", ("send_message", {"agent": "reviewer/leaf", "message": ask}))
    host.send(root, follow)
    host.finished(root, follow)
    wait(lambda: completed(events(host, child, grandchild), answer), "grandchild resumed after rewind")
    wire = next(c for c in model.session_calls(grandchild) if contains(c["messages"][-1], ask))
    helpers["check_context"](wire, [grand_task, grand_answer, ask], [b_task, b_answer, b])
    print("PASS settled A worker and grandchild both kept their original native histories; "
          "B's steer of the grandchild was removed and its next actual model request contained only A and new work", flush=True)


def eligible(host, root, text):
    point = host.post("rewind/latest", {"sessionId": root})["point"]
    if point is None or point.get("reasonCode") == "stock-activity":
        return None
    assert point["editable"], point
    return {"sessionId": root, "turnId": point["turnId"], "revision": point["revision"],
            "text": text, "requestId": str(uuid.uuid4())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=["overlap", "nested"])
    selected = parser.parse_args().case
    model = helpers["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-overlap-test-") as directory, model.serve() as url:
        host = helpers["Harness"](Path(directory), url)
        host.prepare()
        with host.overlay.open("a") as overlay:
            overlay.write("- id: subagent\n  config:\n    maxDepth: 2\n")
        with host.run():
            if selected != "nested":
                overlap(host, model)
            if selected != "overlap":
                nested(host, model)
        assert not model.errors, model.errors
