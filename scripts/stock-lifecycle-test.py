"""Verify independent settings and retry after a pre-publication failure on native rc.5."""
import os
import runpy
import tempfile
from pathlib import Path

stock = runpy.run_path(str(Path(__file__).with_name("stock-host-test.py")))
tools = stock["helpers"]
model = tools["Model"]()
with tempfile.TemporaryDirectory(prefix="dsh-rewind-stock-lifecycle-") as root, model.serve() as url:
    host = tools["Harness"](Path(root), url)
    host.prepare()
    with host.run():
        sid = host.create()
        first, first_answer = model.add("kept")
        removed, removed_answer = model.add("withdrawn")
        corrected, _ = model.add("corrected")
        host.send(sid, first)
        host.finished(sid, first)
        title = "manually chosen title"
        host.rpc("rename", {"sessionId": sid, "title": title})
        point = host.post("rewind/latest", {"sessionId": sid})["point"]
        assert not point["editable"] and point["reasonCode"] == "stock-independent-change"
        host.send(sid, removed)
        host.finished(sid, removed)
        request = stock["edit_request"](host, sid, corrected)

        # The codec refuses an artifact with a second hard link. This forces
        # failure after the original Agent was retired and before publication.
        path = next(path for path in Path(root).rglob("session.v4.jsonl*")
                    if sid in path.parts and path.name in ("session.v4.jsonl", "session.v4.jsonl.zstd"))
        fault = Path(root) / "pre-publish-fault"
        os.link(path, fault)
        try:
            stock["reject"](host, request)
        finally:
            fault.unlink()
        history = host.events(sid)
        assert tools["contains"](history, removed) and not tools["contains"](history, corrected)
        stock["commit"](host, request)
        host.finished(sid, corrected)
        tools["check_context"](model.session_calls(sid)[-1], [first, first_answer, corrected], [removed, removed_answer])
        assert sum(owner == sid and tools["contains"](call["messages"][-1], corrected)
                   for owner, call in model.calls) == 1
        assert tools["contains"](host.events(sid), title)
        host.remote("workspace/archiveSession", {"request": {"sessionId": sid}})
        point = host.post("rewind/latest", {"sessionId": sid})["point"]
        assert not point["editable"] and point["reasonCode"] == "stock-archived"
        print("PASS manual title preserved, earlier conversation survived failed publish, retry applied once, archive guarded")
