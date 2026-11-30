#!/usr/bin/env python3
"""Check the cut at the instant B is queued during a native, still-unsettled /compact."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import runpy
import tempfile
import threading
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
contains = helpers["contains"]
check_context = helpers["check_context"]


class PausedSummary(helpers["Model"]):
    def __init__(self):
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()

    def answer(self, body):
        if self.checkpoint and contains(body["messages"][-1], "acting as a compaction engine"):
            self.started.set()
            if not self.release.wait(15):
                raise AssertionError("The test never released the native compaction request")
        return super().answer(body)


def main():
    model = PausedSummary()
    with tempfile.TemporaryDirectory(prefix="dsh-queue-during-compaction-") as root, model.serve() as url:
        host = helpers["Harness"](Path(root), url)
        host.prepare(branch_baseline=True)
        with host.run():
            source = host.create()
            a, answer_a = model.add("long-history", reply="Example itinerary for testing. " * 1200)
            host.send(source, a)
            host.finished(source, a)
            b, reply_b = model.add("queued")
            summary = "summary-of-a-" + uuid.uuid4().hex
            model.checkpoint = summary
            with ThreadPoolExecutor(max_workers=1) as executor:
                compact = executor.submit(host.remote, "commands/execute",
                    {"agentId": source, "line": "/compact", "submittedAttachments": []})
                try:
                    assert model.started.wait(15), "The DSH compactor never requested a summary"
                    host.send(source, b)
                finally:
                    model.release.set()
                compact.result()
            host.finished(source, b)
            events = host.events(source)
            begin = next(e["seq"] for e in events if e["type"] == "compaction/start")
            arrival = next(e["seq"] for e in events if e["type"] == "agent/inbox/spliced" and contains(e["data"], b))
            end = next(e["seq"] for e in events if e["type"] == "compaction/end")
            assert begin < arrival < end, "The test did not enqueue B during compaction"
            child = host.branch(source, b)
            seed = host.events(child)
            markers = [e["type"] for e in seed if e["type"].startswith(("command/", "compaction/"))]
            assert not markers, f"Expected the state before the unsettled /compact, found {markers}"
            assert not contains(seed, b)
            edited, _ = model.add("edited-after-compaction")
            host.send(child, edited)
            host.finished(child, edited)
            check_context(model.session_calls(child)[-1], [a, answer_a, edited], [b, reply_b, summary])
        with host.run():
            follow, _ = model.add("cold")
            host.send(child, follow)
            host.finished(child, follow)
            check_context(model.session_calls(child)[-1], [a, answer_a, edited, follow], [b, reply_b, summary])
            fresh_summary = "new-branch-checkpoint-" + uuid.uuid4().hex
            model.checkpoint = fresh_summary
            host.remote("commands/execute", {"agentId": child, "line": "/compact", "submittedAttachments": []})
            assert any(e["type"] == "compaction/summary" and contains(e["data"], fresh_summary)
                       for e in host.events(child)), "Branch could not run a fresh /compact"
        assert not model.errors, model.errors
    print("PASS prompt enqueued during native compaction: pre-command state retained, B excluded, fresh compression succeeds after restart")


if __name__ == "__main__":
    main()
