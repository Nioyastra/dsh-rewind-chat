"""Confirm the packaged work-in-progress cannot perform a partial rewind on stock DSH."""
from pathlib import Path
import runpy
import tempfile
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
model = helpers["Model"]()
with tempfile.TemporaryDirectory(prefix="dsh-same-chat-stock-") as directory, model.serve() as url:
    host = helpers["Harness"](Path(directory), url)
    host.prepare()
    with host.run():
        sid = host.create()
        old, answer = model.add("original")
        host.send(sid, old)
        host.finished(sid, old)
        before = {row["sessionId"] for row in host.remote("session/list", {"_request": {}})["items"]}
        assert host.post("rewind/latest", {"sessionId": sid}) == {"supported": False, "point": None}
        try:
            host.post("rewind/commit", {"sessionId": sid, "turnId": "synthetic", "revision": 0,
                      "text": "revised", "requestId": str(uuid.uuid4())})
        except RuntimeError as exc:
            assert "HTTP 409" in str(exc) and "host-unsupported" in str(exc), exc
        else:
            raise AssertionError("The stock host accepted an unsupported rewind")
        assert before == {row["sessionId"] for row in host.remote("session/list", {"_request": {}})["items"]}
        assert not helpers["contains"](host.events(sid), "revised")
    with host.run():
        marker, _ = model.add("ordinary")
        host.send(sid, marker)
        host.finished(sid, marker)
        helpers["check_context"](model.session_calls(sid)[-1], [old, answer, marker], ["revised"])
    assert not model.errors, model.errors
print("PASS stock DSH declined same-chat commit, created no chat and resumed the original normally after restart")
