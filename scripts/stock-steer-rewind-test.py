"""Rewind a promoted prompt inside a real rc.5 turn, including after a cold reopen."""
from pathlib import Path
import runpy
import tempfile
import threading
import uuid

active = runpy.run_path(str(Path(__file__).with_name("active-rewind-test.py")))
helpers = active["helpers"]
contains, wait, check_context = [helpers[key] for key in ("contains", "wait", "check_context")]


class SteerModel(active["InterruptModel"]):
    def __init__(self, root):
        super().__init__(root)
        self.release_first = threading.Event()
        self.first, _ = self.add("keep-instruction", ("read", {"file_path": "reference.txt"}))

    def respond(self, body, connection, session_id):
        # DSH may group the preceding tool result with the newly delivered
        # steer in one provider message. Dispatch its actual user text.
        for block in body["messages"][-1]["content"]:
            text = block.get("text")
            if text not in self.replies:
                continue
            if text == self.first:
                assert self.release_first.wait(15), "driver never promoted the follow-up"
            if text in self.hold_once:
                self.hold_once.remove(text)
                return self.hold_request(text, connection, session_id)
            return self.replies[text]
        return super().respond(body, connection, session_id)


def exercise(root, running, prepare=None):
    model = SteerModel(root)
    old, old_reply = model.add("withdraw-steer")
    corrected, answer = model.add("corrected-steer")
    if running:
        model.hold_once.add(old)
    with model.serve() as url:
        try:
            host = helpers["Harness"](root, url)
            if prepare is None:
                host.prepare()
            else:
                prepare(host)
            tool_result = "keep-tool-result-" + uuid.uuid4().hex
            (host.work / "reference.txt").write_text(tool_result)
            with host.run():
                sid = host.create()
                host.send(sid, model.first)
                wait(lambda: model.session_calls(sid), "first model step")
                host.send(sid, old)
                item = next(msg for e in host.events(sid) if e["type"] == "agent/inbox/spliced"
                            for msg in e["data"]["inserted"] if contains(msg, old))
                host.rpc("updateQueue", {"sessionId": sid, "itemId": item["id"], "action": {"kind": "steer"}})
                model.release_first.set()
                if running:
                    wait((root / (old + ".running")).exists, "running follow-up")
                    edit(host, model, sid, old, old_reply, corrected, answer, tool_result, True)
                else:
                    host.finished(sid, old)
            with host.run():
                if not running:
                    edit(host, model, sid, old, old_reply, corrected, answer, tool_result, False)
                follow, _ = model.add("follow")
                host.send(sid, follow)
                host.finished(sid, follow)
                check_context(model.session_calls(sid)[-1], [model.first, tool_result, corrected, answer, follow], [old, old_reply])
        finally:
            model.release_first.set()
            model.closed.set()
        assert not model.errors, model.errors


def edit(host, model, sid, old, old_reply, corrected, answer, tool_result, running):
    point = host.post("rewind/latest", {"sessionId": sid})["point"]
    assert point["text"] == old and (point["canInterrupt"] if running else point["editable"]), point
    log = host.events(sid)
    assert sum(e["type"] == "turn/start" for e in log) == 1
    request = dict(sessionId=sid, turnId=point["turnId"], revision=point["revision"], requestId=str(uuid.uuid4()))
    preview = host.post("rewind/begin", request)
    assert preview["interrupted"] == running
    replacement = dict(**request, impactRevision=preview["impactRevision"], text=corrected)
    for _ in range(2):
        host.post("rewind/commit", replacement)
    host.finished(sid, corrected)
    log = host.events(sid)
    assert sum(e["type"] == "user/message" and contains(e["data"], corrected) for e in log) == 1
    assert not contains(log, old) and not contains(log, old_reply)
    assert sum(e["type"] == "tool/call" and e["data"]["name"] == "read" for e in log) == 1
    calls = model.session_calls(sid)
    assert sum(any(part.get("text") == corrected for msg in req["messages"][-2:] if msg["role"] == "user"
                   for part in msg["content"]) for req in calls) == 1
    check_context(calls[-1], [model.first, tool_result, corrected], [old, old_reply])
    print("PASS", "running" if running else "cold completed", "steer, retained tool result and duplicate commit", flush=True)


if __name__ == "__main__":
    for running in (False, True):
        with tempfile.TemporaryDirectory(prefix="dsh-steer-rewind-") as path:
            exercise(Path(path), running)
