#!/usr/bin/env python3
"""Inspect real DSH compaction checkpoints across independent edits and cold starts."""
from pathlib import Path
import runpy
import tempfile
import threading
import uuid

live = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
Harness, Model = live["Harness"], live["Model"]
contains, check_context, wait = live["contains"], live["check_context"], live["wait"]


def marker(name):
    return name + "-" + uuid.uuid4().hex


def send(host, sid, text):
    host.send(sid, text)
    host.finished(sid, text)


def checkpoints(events):
    # DSH logs the summary and then a user/message replacing a sequence range.
    # The audit row itself is not the model-visible replacement.
    found = []
    for index, row in enumerate(events):
        if row["type"] != "compaction/summary":
            continue
        replacement = events[index + 1]
        assert replacement["type"] == "user/message"
        span = row["data"]["shadowedRange"]
        assert replacement["surfaceOp"] == {"op": "replace", "startSeq": span["start"], "endSeq": span["end"]}
        assert row["seq"] + 1 == replacement["seq"]
        found.append((row, replacement))
    return found


def manual_checkpoint(host, model, sid, expected_input):
    before = len(model.session_calls(sid))
    value = marker("checkpoint")
    model.checkpoint = value
    response = host.remote("commands/execute", {"agentId": sid, "line": "/compact", "submittedAttachments": []})
    assert response["result"]["kind"] == "success", response
    calls = model.session_calls(sid)[before:]
    assert len(calls) == 1 and contains(calls[0]["messages"][-1], "acting as a compaction engine")
    assert contains(calls[0]["messages"], expected_input), "Summarizer omitted expected history"
    row, replacement = checkpoints(host.events(sid))[-1]
    assert row["data"]["sourceCommandId"] == response["commandId"]
    assert contains(row["data"]["summary"], value) and contains(replacement["data"], value)
    return value


def manual_cases(host, model):
    a0, _ = model.add("oldest", reply=marker("first-reply") * 240)
    a1, _ = model.add("kept", reply=marker("second-reply") * 240)
    b, _ = model.add("withdrawn", reply=marker("withdrawn-reply") * 240)
    source = host.create()
    send(host, source, a0)
    first = manual_checkpoint(host, model, source, a0)
    send(host, source, a1)
    assert contains(model.session_calls(source)[-1]["messages"], first)
    second = manual_checkpoint(host, model, source, first)
    send(host, source, b)
    source_request = model.session_calls(source)[-1]
    assert contains(source_request["messages"], second)
    assert not contains(source_request["messages"], first), "Superseded checkpoint remained model-visible"
    after_b = manual_checkpoint(host, model, source, b)
    original = checkpoints(host.events(source))
    assert len(original) == 3
    branch = host.branch(source, b)
    inherited = checkpoints(host.events(branch))
    assert inherited == original[:2], "Rewind moved or changed earlier checkpoints and their sequence references"
    assert not contains(host.events(branch), after_b)
    edited, answer = model.add("first-edit")
    send(host, branch, edited)
    request = model.session_calls(branch)[-1]
    check_context(request, [second, edited], [b, after_b])
    assert not contains(request["messages"], first)
    assert contains(request["dsh_session_log"], first), "Expected the first valid historical checkpoint in the audit log"
    return branch, first, second, [b, after_b], edited, answer, inherited


def nested_after_restart(host, model, branch, first, second, forbidden, edited, answer, inherited):
    nested = host.branch(branch, edited)
    assert checkpoints(host.events(nested)) == inherited
    updated, updated_reply = model.add("second-edit")
    send(host, nested, updated)
    check_context(model.session_calls(nested)[0], [second, updated], [*forbidden, edited, answer])
    return nested, updated, updated_reply


def worker_after_restart(host, model, nested, first, second, forbidden, updated, updated_reply):
    task, _ = model.add("forked-worker")
    spawn, _ = model.add("spawn", ("subagent_fork", {
        "name": "checkpoint-reader", "description": "Read the checkpoint", "prompt": task}))
    send(host, nested, spawn)
    worker_id, request = wait(lambda: next(((sid, b) for sid, b in model.calls
                               if sid != nested and contains(b["messages"][-1], task)), None),
                              "new forked worker request")
    check_context(request, [second, updated, updated_reply, task], forbidden)
    assert not contains(request["messages"], first), "Worker saw the superseded checkpoint as active context"
    assert request["dsh_session_log"]["session"]["id"] == worker_id
    assert request["dsh_session_log"]["session"]["parentSession"] == nested
    for body in model.session_calls(nested):
        check_context(body, [second], forbidden)


class PressureModel(Model):
    def __init__(self):
        super().__init__()
        self.pause_summary = False
        self.entered_summary = threading.Event()
        self.release_summary = threading.Event()

    def answer(self, body):
        if self.pause_summary and contains(body["messages"][-1], "acting as a compaction engine"):
            self.entered_summary.set()
            if not self.release_summary.wait(30):
                raise AssertionError("The queued-input test did not release the summarizer")
        return super().answer(body)


def long_prompts(model):
    values = [(marker("A") + " ") * 2200 for _ in range(2)]
    for text in values:
        model.replies[text] = marker("retained-answer")
    return values


def automatic_case(host, model):
    # Only the isolated model's advertised capacity/output cap are lower.
    # The shipped Standard preset, compaction policy and token meter run as-is.
    # Two actual ~80 KB prompts cross the native pressure threshold.
    a0, a1 = long_prompts(model)
    source = host.create()
    send(host, source, a0)
    model.gates[a1] = threading.Event()
    host.send(source, a1)
    wait(lambda: any(contains(body["messages"][-1], a1) for body in model.session_calls(source)),
         "second long prompt to reach the model")
    b, b_reply = model.add("queued")
    host.send(source, b)
    model.checkpoint = old_checkpoint = marker("old-automatic")
    model.gates[a1].set()
    host.finished(source, b)
    events = host.events(source)
    assert not any(row["type"] == "command/run" for row in events)
    previous_end = max(row["seq"] for row in events if row["type"] == "turn/end" and row["data"]["turn"] == 2)
    arrival = next(row["seq"] for row in events if row["type"] == "agent/inbox/spliced" and contains(row["data"], b))
    start = next(row for row in events if row["type"] == "compaction/start")
    checkpoint, replacement = checkpoints(events)[0]
    b_surface = next(row["seq"] for row in events if row["type"] == "user/message" and contains(row["data"], b))
    assert arrival < previous_end < start["seq"] < replacement["seq"] < b_surface
    assert start["data"]["turn"] == 3 and "sourceCommandId" not in checkpoint["data"]
    assert contains(checkpoint["data"], old_checkpoint)
    check_context(model.session_calls(source)[-1], [old_checkpoint, a1, b], [])
    assert not contains(model.session_calls(source)[-1]["messages"], a0)

    branch = host.branch(source, b)
    assert not checkpoints(host.events(branch)), "The checkpoint produced during B leaked into the previous turn"
    model.checkpoint = fresh = marker("regenerated-automatic")
    edited, edited_reply = model.add("auto-replacement")
    send(host, branch, edited)
    rows = host.events(branch)
    summary, _ = checkpoints(rows)[0]
    assert contains(summary["data"], fresh) and "sourceCommandId" not in summary["data"]
    for req in model.session_calls(branch):
        check_context(req, [], [b, b_reply, old_checkpoint])
    check_context(model.session_calls(branch)[-1], [a1, fresh, edited], [b, b_reply, old_checkpoint])
    next_target, next_reply = model.add("next-target")
    send(host, branch, next_target)
    nested = host.branch(branch, next_target)
    assert checkpoints(host.events(nested)) == checkpoints(rows)
    return nested, [fresh, edited, edited_reply], [old_checkpoint, b, b_reply, next_target, next_reply]


def queue_during_retained_compaction(host, model):
    a0, a1 = long_prompts(model)
    source = host.create()
    send(host, source, a0)
    send(host, source, a1)
    retained, reply = model.add("retained")
    b, discarded_reply = model.add("queued-during-summary")
    model.checkpoint = summary = marker("retained-automatic")
    model.pause_summary = True
    host.send(source, retained)
    try:
        assert model.entered_summary.wait(20), "No automatic summarization in the retained turn"
        host.send(source, b)
    finally:
        model.pause_summary = False
        model.release_summary.set()
    host.finished(source, b)
    events = host.events(source)
    arrival = next(row for row in events if row["type"] == "agent/inbox/spliced" and contains(row["data"], b))
    start = next(row for row in events if row["type"] == "compaction/start")
    checkpoint, _ = checkpoints(events)[0]
    assert start["seq"] < arrival["seq"] < checkpoint["seq"] and start["data"]["turn"] == 3
    assert contains(checkpoint["data"]["summary"], summary) and "sourceCommandId" not in checkpoint["data"]
    retained_request = next(req for req in model.session_calls(source) if contains(req["messages"][-1], retained))
    assert contains(retained_request["dsh_session_log"]["events"], b), "Missing raw queue-splice control on original"
    assert not contains(retained_request["messages"], b)
    branch = host.branch(source, b)
    assert checkpoints(host.events(branch)) == checkpoints(events)
    fresh, _ = model.add("new-after-summary")
    send(host, branch, fresh)
    req = model.session_calls(branch)[-1]
    check_context(req, [summary, retained, reply, fresh], [b, discarded_reply])
    assert contains(req["dsh_session_log"]["events"], summary)


def run_automatic():
    model = PressureModel()
    with tempfile.TemporaryDirectory(prefix="dsh-auto-compaction-") as directory, model.serve() as url:
        host = Harness(Path(directory), url)
        host.prepare(branch_baseline=True)
        host.overlay.write_text(host.overlay.read_text().replace(
            "baseURL: " + url,
            "baseURL: " + url + "\n    maxTokens: 1024\n    models:\n"
            "      - id: deepseek-flash\n        contextWindow: 105000\n        maxTokens: 1024"))
        with host.run():
            branch, required, forbidden = automatic_case(host, model)
            queue_during_retained_compaction(host, model)
        with host.run():
            cold, _ = model.add("auto-cold")
            send(host, branch, cold)
            check_context(model.session_calls(branch)[-1], [*required, cold], forbidden)
            assert not model.errors, model.errors
    print("PASS actual automatic pressure compaction around a queued turn, regeneration and cold replay")


def main():
    model = Model()
    with tempfile.TemporaryDirectory(prefix="dsh-compaction-") as directory, model.serve() as url:
        host = Harness(Path(directory), url)
        host.prepare(branch_baseline=True)
        with host.run():
            branch, first, second, forbidden, edited, answer, inherited = manual_cases(host, model)
        with host.run():
            nested, updated, updated_reply = nested_after_restart(
                host, model, branch, first, second, forbidden, edited, answer, inherited)
        with host.run():
            worker_after_restart(host, model, nested, first, second, [*forbidden, edited, answer], updated, updated_reply)
        assert not model.errors, model.errors
    print("PASS two retained native checkpoints, a discarded later checkpoint, two restarts and a fresh forked worker", flush=True)
    run_automatic()


if __name__ == "__main__":
    main()
