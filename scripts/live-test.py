#!/usr/bin/env python3
"""Exercise an npm-packed plugin in the installed DSH Web host with a local model."""
import contextlib
from datetime import datetime, timezone
from email import policy
from email.parser import BytesParser
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid


REPO = Path(__file__).resolve().parents[1]
PACKAGE = json.loads((REPO / "package.json").read_text())["name"]
TIMEOUT = 20
# Two distinct 4×4 PNG fixtures for upload and history tests.
TEST_IMAGES = [
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGOYyBoKRwzEcQCB4w6xk4GXUAAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGOQqdoLRwzEcQAdIhUxF2vJxQAAAABJRU5ErkJggg==",
]


def wait(check, description):
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.08)
    raise AssertionError(f"Timed out waiting for {description}")


def contains(value, marker):
    return marker in json.dumps(value, ensure_ascii=False)


def frames(model, reply):
    tool = isinstance(reply, tuple)
    block = ({"type": "tool_use", "name": reply[0], "id": uuid.uuid4().hex, "input": {}}
             if tool else {"type": "text", "text": ""})
    delta = ({"type": "input_json_delta", "partial_json": json.dumps(reply[1])}
             if tool else {"type": "text_delta", "text": reply})
    events = [
        {"type": "message_start", "message": {"type": "message", "role": "assistant",
         "id": uuid.uuid4().hex, "model": model, "content": [],
         "usage": {"input_tokens": 100, "output_tokens": 0}}},
        {"type": "content_block_start", "index": 0, "content_block": block},
        {"type": "content_block_delta", "index": 0, "delta": delta},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use" if tool else "end_turn",
         "stop_sequence": None}, "usage": {"output_tokens": 6}},
        {"type": "message_stop"},
    ]
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


class Model:
    def __init__(self):
        self.replies = {}
        self.gates = {}
        self.calls = []
        self.errors = []
        self.uploads = []
        self.checkpoint = None

    def add(self, name, reply=None, hold=False):
        marker = f"test-{name}-{uuid.uuid4().hex}"
        result = reply if reply is not None else f"answer-{uuid.uuid4().hex}"
        self.replies[marker] = result
        if hold:
            self.gates[marker] = threading.Event()
        return marker, result

    def session_calls(self, sid):
        return [body for session, body in self.calls if session == sid]

    def answer(self, body):
        # A tool result is its own last user message. Don't accidentally dispatch
        # the historical spawn prompt a second time after the tool has returned.
        latest = body["messages"][-1]["content"]
        if self.checkpoint and any(contains(latest, instruction) for instruction in
                                   ("acting as a compaction engine", "You are performing a CONTEXT CHECKPOINT COMPACTION")):
            return self.checkpoint
        if any(block.get("type") == "tool_result" for block in latest):
            return "Tool request completed."
        for marker, result in self.replies.items():
            if contains(latest, marker):
                if marker in self.gates and not self.gates[marker].wait(TIMEOUT * 2):
                    raise AssertionError(f"Timed out waiting to release {marker}")
                return result
        return "Acknowledged."

    def respond(self, body, connection, session_id):
        return self.answer(body)

    @contextlib.contextmanager
    def serve(self):
        model = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                try:
                    raw = self.rfile.read(int(self.headers["Content-Length"]))
                    if self.path.endswith("/v1/files"):
                        mime = "Content-Type: " + self.headers["Content-Type"] + "\r\n\r\n"
                        form = BytesParser(policy=policy.default).parsebytes(mime.encode() + raw)
                        file = next(p for p in form.iter_parts() if p.get_param("name", header="content-disposition") == "file")
                        value = {"type": "file", "id": "file-" + uuid.uuid4().hex,
                                 "filename": file.get_filename(), "mime_type": file.get_content_type(),
                                 "size_bytes": len(file.get_payload(decode=True)),
                                 "created_at": datetime.now(timezone.utc).isoformat()}
                        model.uploads.append(value["id"])
                        body = json.dumps(value).encode()
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    data = json.loads(raw)
                    session_id = self.headers["x-deepseek-harness-session-id"]
                    model.calls.append((session_id, data))
                    reply = model.respond(data, self.connection, session_id)
                    if reply is None:  # The test provider observed the client abort this request.
                        return
                    payload = frames(data["model"], reply)
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except Exception as exc:
                    model.errors.append(str(exc))
                    self.send_error(500)

            def log_message(self, *args):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{server.server_port}/anthropic"
            finally:
                for gate in model.gates.values():
                    gate.set()
                server.shutdown()
                thread.join()


class Harness:
    def __init__(self, root, base_url):
        self.root = root
        self.branch_requests = {}
        self.work = root / "work"
        self.work.mkdir()
        home = root / "home"
        home.mkdir()
        self.dsh = shutil.which("dsh")
        if not self.dsh:
            raise RuntimeError("Install DSH and make its dsh command available on PATH")
        self.env = {
            "HOME": str(home), "DSH_HOME": str(root / "data"), "TMPDIR": str(root),
            "PATH": os.environ["PATH"], "LANG": "C", "SHELL": "/bin/sh",
            "DEEPSEEK_API_KEY": "synthetic-loopback-only", "DEEPSEEK_BASE_URL": base_url,
            "DSH_SESSION_LOG_ALLOW_CUSTOM_ENDPOINTS": "127.0.0.1",
            "DSH_TELEMETRY_MODE": "DISABLED", "NO_PROXY": "127.0.0.1,localhost",
        }
        if os.name == "nt":
            self.env.update({key: os.environ[key] for key in ("SystemRoot", "ComSpec", "PATHEXT")})
            self.env.update(USERPROFILE=str(home), TEMP=str(root), TMP=str(root),
                            LOCALAPPDATA=str(home / "AppData/Local"), APPDATA=str(home / "AppData/Roaming"))
            self.env.pop("SHELL")
        self.overlay = root / "model.yml"
        self.overlay.write_text(
            f"- id: llm-deepseek\n  config:\n    baseURL: {base_url}\n"
            "- id: session-title-llm\n  disabled: true\n"
        )

    def prepare(self, *, branch_baseline=False):
        if not branch_baseline and os.environ.get("DSH_TEST_TARBALL"):
            self.install(Path(os.environ["DSH_TEST_TARBALL"]).resolve(strict=True))
            return
        package_dir = REPO
        if branch_baseline:
            # Historical controls exercise the published branch protocol, which
            # is deliberately absent from the same-chat plugin.
            package_dir = self.root / "branch-preview"
            package_dir.mkdir()
            archive = self.root / "branch-preview.tar"
            subprocess.run(["git", "archive", "--output", str(archive),
                            "2002729eae8811a86da5b7c665047bd1bbfded2d"], cwd=REPO, check=True)
            subprocess.run(["tar", "-xf", str(archive), "-C", str(package_dir)], check=True)
        packed = subprocess.check_output(
            [shutil.which("npm"), "pack", "--json", "--silent", "--ignore-scripts", "--pack-destination", str(self.root)],
            cwd=package_dir, env=self.env, text=True)
        tarball = self.root / json.loads(packed)[0]["filename"]
        self.install(tarball)

    def install(self, tarball):
        self.tarball = tarball
        with tarfile.open(tarball) as archive:
            self.package_name = json.load(archive.extractfile("package/package.json"))["name"]
        subprocess.run([self.dsh, "web", "--dump-config"], cwd=self.work, env=self.env,
                       stdout=subprocess.DEVNULL, check=True)
        subprocess.run([self.dsh, "plugin", "--profile", "web", "add", str(tarball),
                        "--ignore-scripts", "--offline"], cwd=self.work, env=self.env,
                       stdout=subprocess.DEVNULL, check=True)
        profile = self.root / "data" / "profiles" / "web"
        assert self.package_name in json.loads((profile / "package.json").read_text())["dsh"]["profile"]["bundles"]
        self.plugin = profile / "node_modules" / self.package_name / "cordis.patch.yml"
        assert self.plugin.is_file(), "The installed tarball must contain its bundle overlay"

    @contextlib.contextmanager
    def run(self, *, port=0):
        self.cookies = http.cookiejar.CookieJar()
        self.http = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.cookies))
        args = [self.dsh, "web", "--patch", str(self.overlay),
                "--no-open", "--host", "127.0.0.1", "--port", str(port)]
        if shutil.which("sandbox-exec"):
            policy = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
            args = ["sandbox-exec", "-p", policy, *args]
        log_path = self.root / "host.log"
        with log_path.open("w") as log:
            proc = subprocess.Popen(args, cwd=self.work, env=self.env, stdout=log, stderr=log)
            try:
                def startup():
                    contents = log_path.read_text(encoding="utf-8", errors="replace")
                    if proc.poll() is not None:
                        raise RuntimeError(re.sub(r"token=[\w-]+", "token=...", contents[-2500:]))
                    return re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", contents)
                entry = wait(startup, "DSH Web startup")[0]
                self.base = entry.split("/?")[0]
                self.http.open(entry, timeout=TIMEOUT).close()
                yield
            finally:
                if os.name == "nt" and proc.poll() is None:
                    # The npm .cmd launcher owns the DSH process tree.
                    subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL)
                else:
                    proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

    def post(self, op, data):
        req = urllib.request.Request(f"{self.base}/api/{op}", data=json.dumps(data).encode(),
                                     headers={"Content-Type": "application/json", "Origin": self.base})
        try:
            with self.http.open(req, timeout=TIMEOUT) as response:
                return json.load(response)
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"{op}: HTTP {exc.code} {exc.read(500).decode(errors='replace')}") from exc

    def remote(self, method, args):
        data = self.post(method, {"type": "client-request", "rpcId": str(uuid.uuid4()),
                         "method": method, "payload": {"args": args}})["result"]
        if not data["ok"]:
            raise RuntimeError(f"{method}: {data}")
        return data["value"]

    def rpc(self, op, request):
        return self.remote("session/" + op, {"request": request})

    @property
    def version(self):
        if not hasattr(self, "_version"):
            self._version = subprocess.check_output([self.dsh, "--version"], env=self.env, cwd=self.work, text=True).strip()
        return self._version

    def search(self, text):
        if self.version.startswith(("0.2.", "0.3.")):
            return {item["sessionId"] for item in self.rpc("search", {"query": text})["items"]}
        # 0.4 replaced session/search with a streaming full-text search.
        # Never accept a partial or unavailable index as proof of removal.
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            result = self._search_stream(text)
            if result is not None:
                return result
            time.sleep(0.1)
        raise AssertionError("Timed out waiting for the full-text index")

    def _search_stream(self, text):
        from websockets.sync.client import connect
        request = urllib.request.Request(self.base + "/api/remote.mux")
        self.cookies.add_cookie_header(request)
        with connect(request.full_url.replace("http:", "ws:"), origin=self.base,
                     additional_headers=request.header_items(), proxy=None) as socket:
            socket.send(json.dumps({"type": "open", "streamId": "1", "endpoint": "session/searchStream",
                                    "payload": {"args": {"request": {"query": text}}}}))
            ids = set()
            while True:
                message = json.loads(socket.recv(timeout=TIMEOUT))
                assert message["type"] == "item", message
                frame = message["value"]
                if frame["type"] == "done":
                    assert frame["available"] and not frame["hasMore"], frame
                    return ids if frame["complete"] else None
                assert frame["type"] == "matches", frame
                ids.update(item["sessionId"] for item in frame["items"])

    def workspace(self):
        return self.remote("workspace/create", {"request": {"path": str(self.work)}})["workspace"]

    def create(self):
        return self.rpc("create", {"workspaceId": self.workspace()["workspaceId"],
                                   "agentPreset": "standard"})["sessionId"]

    def send(self, sid, text):
        self.rpc("prompt", {"sessionId": sid, "requestId": str(uuid.uuid4()), "mode": "queue",
                            "content": [{"type": "text", "text": text}]})

    def events(self, sid, *, max_messages=100):
        page = self.rpc("events", {"address": {"kind": "session", "sessionId": sid}, "maxMessages": max_messages})
        return [row["event"] for row in page["records"] if row["type"] == "event"]

    def finished(self, sid, prompt, *, max_messages=100):
        def completed():
            turn_started = False
            for event in self.events(sid, max_messages=max_messages):
                if event["type"] == "user/message" and contains(event["data"], prompt):
                    turn_started = True
                if turn_started and event["type"] == "turn/end":
                    assert event["data"]["reason"]["kind"] == "completed", event["data"]
                    return event["seq"]
            return None
        return wait(completed, f"turn completion ({prompt.split('-')[1]})")

    def branch(self, source, prompt):
        matches = [p for p in self.post("rewind/list", {"sessionId": source})["points"] if p["text"] == prompt]
        assert len(matches) == 1, "Expected one selectable message matching B"
        point = matches[0]
        assert point["editable"], point
        params = {"sessionId": source, "turnId": point["turnId"], "requestId": str(uuid.uuid4())}
        child = self.post("rewind/branch", params)["sessionId"]
        assert child == self.post("rewind/branch", params)["sessionId"], "A retried request created two branches"
        self.branch_requests[child] = params
        assert child != source
        assert {source, child} <= set(self.workspace()["sessionIds"]), "Branch not attached to source workspace"
        return child


def check_context(payload, required, forbidden):
    for marker in required:
        assert contains(payload["messages"], marker), f"Missing model context: {marker}"
    for marker in forbidden:
        assert not contains(payload, marker), f"Stale content in provider request: {marker}"


def edit_case(host, model, queued):
    a, answer_a = model.add("keep", hold=queued)
    b, answer_b = model.add("old")
    discarded = [b, answer_b]
    edited, answer_edited = model.add("edited")
    control, _ = model.add("control")
    source = host.create()
    host.send(source, a)
    if queued:
        wait(lambda: model.session_calls(source), "A to reach the local model")
        draft, _ = model.add("queued-before-edit")
        host.send(source, draft)
        log = host.events(source)
        pending = next(message for e in log if e["type"] == "agent/inbox/spliced"
                       for message in e["data"]["inserted"] if contains(message, draft))
        assert not any(e["type"] == "turn/end" for e in log)
        # DSH keeps the item's ID while replacing its content in a second splice.
        host.rpc("updateQueue", {"sessionId": source, "itemId": pending["id"],
                 "action": {"kind": "edit", "content": [{"type": "text", "text": b}]}})
        discarded.append(draft)
        model.gates[a].set()
    boundary = host.finished(source, a)
    if not queued:
        host.send(source, b)
    host.finished(source, b)
    branch = host.branch(source, b)
    assert not any(contains(host.events(branch), marker) for marker in discarded), "The branch retained B"
    host.send(branch, edited)
    host.finished(branch, edited)
    sent = model.session_calls(branch)
    assert len(sent) == 1, "B was replayed before the edited prompt"
    check_context(sent[0], [a, answer_a, edited], discarded)
    assert "dsh_session_log" in sent[0], "Expected official provider session-log metadata in capture"
    host.send(source, control)
    host.finished(source, control)
    check_context(model.session_calls(source)[-1], [a, answer_a, b, answer_b, control], [edited, answer_edited])
    if queued:
        # Positive control: the shipped fork copies B's early queue insertion.
        # Its first wake runs the inherited B before the new prompt. Distinct
        # replies distinguish regenerated B from the original response.
        replay = "native-replayed-" + uuid.uuid4().hex
        model.replies[b] = replay
        native = host.rpc("fork", {"sessionId": source, "atSeq": boundary})["sessionId"]
        native_prompt, _ = model.add("native-control")
        host.send(native, native_prompt)
        host.finished(native, native_prompt)
        old_turn, next_turn = model.session_calls(native)
        assert contains(old_turn["messages"][-1], b)
        assert all(contains(old_turn["dsh_session_log"]["events"], marker) for marker in [draft, b])
        check_context(next_turn, [b, replay, native_prompt], [answer_b])
        # Rewinding an already rewound branch carries an earlier seed boundary.
        nested = host.branch(branch, edited)
        again, _ = model.add("second-edit")
        host.send(nested, again)
        host.finished(nested, again)
        check_context(model.session_calls(nested)[-1], [a, answer_a, again],
                      [*discarded, edited, answer_edited])
    return branch, [a, answer_a, edited, answer_edited], discarded


def retained_queue_revision_case(host, model):
    earlier, earlier_reply = model.add("earlier", hold=True)
    old, _ = model.add("superseded")
    retained, retained_reply = model.add("delivered-revision")
    b, old_reply = model.add("discard")
    replacement, _ = model.add("new")
    source = host.create()
    host.send(source, earlier)
    wait(lambda: model.session_calls(source), "the earlier turn to enter the model")
    host.send(source, old)
    pending = next(message for e in host.events(source) if e["type"] == "agent/inbox/spliced"
                   for message in e["data"]["inserted"] if contains(message, old))
    host.rpc("updateQueue", {"sessionId": source, "itemId": pending["id"],
             "action": {"kind": "edit", "content": [{"type": "text", "text": retained}]}})
    model.gates[earlier].set()
    host.finished(source, retained)
    host.send(source, b)
    host.finished(source, b)
    assert contains(host.events(source), old), "Original audit log must contain the superseded queue revision"

    branch = host.branch(source, b)
    host.send(branch, replacement)
    host.finished(branch, replacement)
    request = model.session_calls(branch)[0]
    assert contains(request["dsh_session_log"]["events"], retained), "Expected the delivered revision in the wire log"
    check_context(request, [earlier, earlier_reply, retained, retained_reply, replacement], [old, b, old_reply])
    assert not contains(host.events(branch), old), "The branch retained an unconsumed queue revision"


def first_turn_case(host, model):
    original, reply = model.add("first")
    edited, _ = model.add("replacement")
    source = host.create()
    host.send(source, original)
    host.finished(source, original)
    branch = host.branch(source, original)
    assert not contains(host.events(branch), original)
    assert not model.session_calls(branch), "Rewinding without submitting caused a model call"
    host.send(branch, edited)
    host.finished(branch, edited)
    check_context(model.session_calls(branch)[-1], [edited], [original, reply])


def image_case(host, model):
    source = host.create()
    assert host.post("rewind/list", {"sessionId": source}) == {"points": []}
    images = TEST_IMAGES
    first, first_answer = model.add("image-a")
    second, second_answer = model.add("image-b")
    for i, prompt in enumerate([first, second]):
        host.rpc("prompt", {"sessionId": source, "mode": "queue", "requestId": str(uuid.uuid4()),
                 "content": [{"type": "text", "text": prompt}, {"type": "image", "mediaType": "image/png",
                              "data": images[i], "name": f"example-{i}.png"}]})
        host.finished(source, prompt)
    points = host.post("rewind/list", {"sessionId": source})["points"]
    assert all(p["rewindable"] and not p["editable"] and p["editReasonCode"] == "multipartPrompt" for p in points)
    refs = [part["attachment"] for event in host.events(source) if event["type"] == "user/message"
            for part in event["data"]["content"] if part["type"] == "image"]
    assert len(refs) == len(points) == 2
    child = host.post("rewind/branch", {"sessionId": source, "turnId": points[1]["turnId"],
                      "requestId": str(uuid.uuid4())})["sessionId"]
    assert not model.session_calls(child)
    assert host.rpc("attachment", {"sessionId": child, "attachment": refs[0]})["data"] == images[0]
    edited, _ = model.add("after-image-rewind")
    host.send(child, edited)
    host.finished(child, edited)
    assert len(model.uploads) == 2
    old_image = [second, second_answer, refs[1]["attachmentId"], "example-1.png", images[1], model.uploads[1]]
    check_context(model.session_calls(child)[-1], [first, first_answer, edited, refs[0]["attachmentId"], model.uploads[0]], old_image)
    assert not any(contains(host.events(child), v) for v in old_image)


def compaction_case(host, model):
    a, answer_a = model.add("keep")
    # A long response makes the real compact command's shrink check deterministic.
    old_reply = f"discarded-response-{uuid.uuid4().hex} " * 700
    b, _ = model.add("discarded", reply=old_reply)
    summary = "checkpoint-" + uuid.uuid4().hex
    model.checkpoint = summary
    source = host.create()
    for text in (a, b):
        host.send(source, text)
        host.finished(source, text)
    result = host.remote("commands/execute", {"agentId": source, "line": "/compact", "submittedAttachments": []})
    assert any(event["type"] == "compaction/summary" and contains(event["data"], summary)
               for event in host.events(source)), f"Failed to produce a real compaction checkpoint: {result}"
    branch = host.branch(source, b)
    edited, _ = model.add("replace")
    host.send(branch, edited)
    host.finished(branch, edited)
    check_context(model.session_calls(branch)[-1], [a, answer_a, edited], [b, old_reply.split()[0], summary])


def worker_case(host, model):
    a, answer_a = model.add("keep-worker")
    old_task, late = model.add("original-worker", hold=True)
    b, _ = model.add("worker-spawn", ("subagent_fork", {
        "name": "old-worker", "description": "Deliver the old result", "prompt": old_task}))
    source = host.create()
    host.send(source, a)
    host.finished(source, a)
    host.send(source, b)
    wait(lambda: any(sid != source and contains(body["messages"][-1], old_task)
                     for sid, body in model.calls), "the original worker request")
    host.finished(source, b)
    branch = host.branch(source, b)
    edited, _ = model.add("substitute")
    host.send(branch, edited)
    host.finished(branch, edited)
    model.gates[old_task].set()
    wait(lambda: contains(host.events(source), late), "late worker result to reach its original parent")
    fresh_task, _ = model.add("new-worker")
    spawn, _ = model.add("fresh-spawn", ("subagent_fork", {
        "name": "fresh-worker", "description": "Reply on the edited branch", "prompt": fresh_task}))
    host.send(branch, spawn)
    host.finished(branch, spawn)
    worker_sid, body = wait(lambda: next(((sid, body) for sid, body in model.calls
                              if sid != branch and contains(body["messages"][-1], fresh_task)), None),
                              "a newly forked worker request")
    assert worker_sid != source
    check_context(body, [a, answer_a, edited, fresh_task], [b, old_task, late])
    assert not contains(host.events(branch), late), "The old worker delivered into the edited branch"
    for request in model.session_calls(branch):
        check_context(request, [], [b, old_task, late])


def main():
    with tempfile.TemporaryDirectory(prefix="dsh-rewind-test-") as directory:
        model = Model()
        with model.serve() as url:
            host = Harness(Path(directory), url)
            host.prepare(branch_baseline=True)
            with host.run():
                first_turn_case(host, model)
                print("PASS first-message rewind and edit", flush=True)
                image_case(host, model)
                print("PASS empty chat and retained/withdrawn image prompts", flush=True)
                ordinary = edit_case(host, model, False)
                print("PASS ordinary edit and source independence", flush=True)
                queued = edit_case(host, model, True)
                print("PASS B queued while A is running, including native fork replay control", flush=True)
                retained_queue_revision_case(host, model)
                print("PASS only delivered queue revision survives in earlier history", flush=True)
                compaction_case(host, model)
                print("PASS rewind after a real compaction checkpoint", flush=True)
                worker_case(host, model)
                print("PASS late original worker and newly forked worker", flush=True)
            with host.run():
                for branch, required, forbidden in (ordinary, queued):
                    assert host.post("rewind/branch", host.branch_requests[branch])["sessionId"] == branch, "Cold retry created another branch"
                    follow, _ = model.add("cold")
                    host.send(branch, follow)
                    host.finished(branch, follow)
                    check_context(model.session_calls(branch)[-1], [*required, follow], forbidden)
            assert not model.errors, model.errors
            print("PASS cold restart with both branches", flush=True)


if __name__ == "__main__":
    main()
