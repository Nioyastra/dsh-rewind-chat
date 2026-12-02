"""Kill the real rc.5 host at the two publication boundaries in a disposable profile."""
from pathlib import Path
import http.client
import os
import runpy
import socket
import tempfile
import urllib.error
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
contains = helpers["contains"]


def replace_test_copy(path, text):
    # Package managers can hard-link a shared content store. Replace the local
    # directory entry with our test file; never write through a package inode.
    stage = path.with_suffix(".test-stage")
    stage.write_text(text)
    os.replace(stage, path)


def test_crash(before_publish):
    model = helpers["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-stock-crash-") as root, model.serve() as url:
        host = helpers["Harness"](Path(root), url)
        host.prepare()
        helper = host.plugin.parent / "lib" / "stock-storage.js"
        original = helper.read_text()
        site = "    if (windows) replaceWindowsFile(temp, path)" if before_publish else "    await directory?.sync()"
        assert original.count(site) == 1
        kill = '    process.kill(process.pid, "SIGKILL")'
        replace_test_copy(helper, original.replace(site, kill + "\n" + site if before_publish else site + "\n" + kill))
        with host.run():
            sid = host.create()
            a, a_reply = model.add("retained")
            b, b_reply = model.add("withdrawn")
            edited, _ = model.add("corrected")
            for marker in (a, b):
                host.send(sid, marker)
                host.finished(sid, marker)
            point = host.post("rewind/latest", {"sessionId": sid})["point"]
            request = {"sessionId": sid, "text": edited, "requestId": str(uuid.uuid4()),
                       "turnId": point["turnId"], "revision": point["revision"]}
            try:
                host.post("rewind/commit", request)
            except (http.client.RemoteDisconnected, ConnectionResetError, urllib.error.URLError, socket.timeout):
                pass
            else:
                raise AssertionError("The synthetic crash did not interrupt the HTTP commitment")
        replace_test_copy(helper, original)
        with host.run():
            raw = host.events(sid)
            assert contains(raw, a) and contains(raw, a_reply)
            assert contains(raw, b) == before_publish
            assert contains(raw, b_reply) == before_publish
            assert contains(raw, edited) != before_publish
            if before_publish:
                host.post("rewind/commit", request)
            else:
                # Reopen by reading the original chat. The persisted native
                # inbox must recover with no second user submission.
                host.post("rewind/latest", {"sessionId": sid})
            host.finished(sid, edited)
            host.post("rewind/commit", request)
            calls = [call for call in model.session_calls(sid) if contains(call, edited)]
            assert len(calls) == 1
            helpers["check_context"](calls[0], [a, a_reply, edited], [b, b_reply])
            assert not list((host.root / "data" / "sessions").rglob(".dsh-plugin-chat-rewind-v1.pending"))
            assert not model.errors, model.errors


if __name__ == "__main__":
    for before in (True, False):
        test_crash(before)
        print("PASS same-chat SIGKILL " + ("before rename recovered original, retry committed" if before
              else "after publication recovered correction by reopening") + ", one corrected model request", flush=True)
