"""Check mixed attachments in the stock Host, including an interrupted reply and a cold edit."""
from base64 import b64decode
import json
from pathlib import Path
import runpy
import tempfile
from urllib.parse import urlencode
from urllib.request import Request
import uuid

active = runpy.run_path(str(Path(__file__).with_name("active-rewind-test.py")))
tools = active["helpers"]
wait, check_context = tools["wait"], tools["check_context"]


def upload(host, sid, name, data, media_type=None):
    params = {"sessionId": sid, "name": name}
    if media_type:
        params["mediaType"] = media_type
    request = Request(host.base + "/api/session/uploadFileBinary?" + urlencode(params), data=data,
                      headers={"Content-Type": "application/octet-stream", "Origin": host.base})
    with host.http.open(request, timeout=20) as response:
        result = json.load(response)
    assert result["ok"], result
    return {"receiptId": result["value"]["receiptId"]}


def begin(host, sid, interrupted):
    point = host.post("rewind/latest", {"sessionId": sid})["point"]
    assert point["editable"] or point["canInterrupt"], point
    target = dict(sessionId=sid, turnId=point["turnId"], revision=point["revision"], requestId=str(uuid.uuid4()))
    preview = host.post("rewind/begin", target)
    assert preview["interrupted"] == interrupted
    return dict(target, impactRevision=preview["impactRevision"])


def reject(host, request, code):
    try:
        host.post("rewind/commit", request)
    except RuntimeError as error:
        assert "HTTP 409" in str(error) and code in str(error), error
        return
    raise AssertionError("Unexpectedly accepted " + code)


def exercise(host, model):
    with host.run():
        sid = host.create()
        keep, keep_reply = model.add("keep")
        host.send(sid, keep)
        host.finished(sid, keep)
        old, _ = model.add("running")
        model.hold_once.add(old)
        doc = upload(host, sid, "original.txt", b"old file")
        image = upload(host, sid, "original.png", b64decode(tools["TEST_IMAGES"][0]), "image/png")
        host.rpc("prompt", dict(sessionId=sid, requestId=str(uuid.uuid4()), mode="queue",
                                content=[dict(type="file", **doc), dict(type="file", **image),
                                         {"type": "text", "text": old}]))
        wait(lambda: (host.root / (old + ".running")).exists(), "mixed prompt in flight")
        edit, _ = model.add("edit")
        original = [{"original": 0}, {"original": 1}]
        request = dict(begin(host, sid, True), text=edit, attachments=original)
        host.post("rewind/commit", request)
        host.finished(sid, edit)
        check_context(model.session_calls(sid)[-1], [keep, keep_reply, edit, "original.txt", "original.png"], [old])
        print("PASS stopped a running prompt and kept its document and image", flush=True)

    with host.run():
        target = begin(host, sid, False)
        replacement, _ = model.add("replace")
        changed = upload(host, sid, "replacement.csv", b"one,two")
        extra = upload(host, sid, "extra.png", b64decode(tools["TEST_IMAGES"][1]), "image/png")
        foreign = upload(host, host.create(), "foreign.txt", b"unrelated")
        before = host.events(sid)
        reject(host, dict(target, text=replacement, attachments=[foreign]), "upload-expired")
        reject(host, dict(target, text=replacement, attachments=[{"original": 2}]), "attachment-changed")
        # Simulate a missing file only in the disposable profile. Removing
        # that item from the draft must allow a retry with a replacement.
        stored = next((host.root / "data/attachments").rglob("original.txt"))
        stored.rename(host.root / "missing.txt")
        reject(host, dict(target, text=replacement, attachments=original), "attachment-missing")
        assert host.events(sid) == before
        request = dict(target, text=replacement, attachments=[changed, extra])
        host.post("rewind/commit", request)
        host.finished(sid, replacement)
        host.post("rewind/commit", request)
        reject(host, dict(request, attachments=[extra, changed]), "request-id-conflict")
        check_context(model.session_calls(sid)[-1], [keep, keep_reply, replacement, "replacement.csv", "extra.png"],
                      [old, edit, "original.txt", "original.png", "foreign.txt"])
        assert len(model.session_calls(sid)) == 4
        print("PASS cold replacement, new upload, foreign receipts, retry and order conflict", flush=True)

    with host.run():
        host.post("rewind/commit", request)
        point = host.post("rewind/latest", {"sessionId": sid})["point"]
        assert [part["attachment"]["name"] for part in point["attachments"]] == ["replacement.csv", "extra.png"]
        assert len(model.session_calls(sid)) == 4
        print("PASS restart kept only the revised attachments and did not replay a duplicate", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dsh-attachment-rewind-") as folder:
        root = Path(folder)
        model = active["InterruptModel"](root)
        with model.serve() as url:
            try:
                host = tools["Harness"](root, url)
                host.prepare()
                exercise(host, model)
            finally:
                model.closed.set()
        assert not model.errors, model.errors
