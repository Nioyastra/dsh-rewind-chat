"""Verify interruption and the next provider request in an isolated rc.5 profile."""
import argparse
import json
from pathlib import Path
import runpy
import select
import socket
import subprocess
import tempfile
import threading
import time
import uuid

from desktop_host import desktop

child = runpy.run_path(str(Path(__file__).with_name("stock-child-rewind-test.py")))
helpers = child["helpers"]
contains, wait, check_context = [helpers[key] for key in ("contains", "wait", "check_context")]


class InterruptModel(helpers["Model"]):
    """Hold only the first selected request until the provider sees its peer disconnect."""
    def __init__(self, root):
        super().__init__()
        self.root = root
        self.hold_once = set()
        self.notify = set()
        self.hold_parent_step = {}
        self.lock = threading.Lock()
        self.closed = threading.Event()

    def hold_request(self, marker, connection, session_id):
        (self.root / (marker + ".running")).write_text(session_id)
        while not self.closed.is_set():
            if select.select([connection], [], [], 0.1)[0]:
                try:
                    if connection.recv(1, socket.MSG_PEEK):
                        raise AssertionError("Unexpected request data while model was working")
                except ConnectionResetError:
                    pass
                break
        (self.root / (marker + ".stopped")).write_text(str(time.time_ns() / 1_000_000))

    def respond(self, body, connection, session_id):
        # Desktop can append system tool definitions and a workspace notice.
        for message in reversed(body["messages"]):
            if message["role"] == "system":
                continue
            if message["role"] != "user":
                break
            if any(b["type"] == "tool_result" for b in message["content"]):
                with self.lock:
                    parent_marker = self.hold_parent_step.pop(session_id, None)
                if parent_marker:
                    return self.hold_request(parent_marker, connection, session_id)
                break
            for marker, reply in list(self.replies.items()):
                if not contains(message["content"], marker):
                    continue
                if marker in self.notify:
                    (self.root / (marker + ".received")).touch()
                with self.lock:
                    hold = marker in self.hold_once
                    self.hold_once.discard(marker)
                if hold:
                    return self.hold_request(marker, connection, session_id)
                return reply
        return self.answer(body)


def measure_abort_signals(host):
    # Observe rc.5's turn AbortSignal in the disposable installed copy. Record the
    # time before scheduling I/O, without wrapping cancel or changing its result.
    entry = host.plugin.parent / "lib/index.js"
    assert entry.resolve().is_relative_to(host.root.resolve())
    log_path = json.dumps(str(host.root / "abort.ndjson"))
    observer = """
  const seen = new WeakSet()
  ctx.on('agent/request', ({agent, signal}, next) => {
    if (!seen.has(signal)) {
      seen.add(signal)
      signal.addEventListener('abort', () => {
        const line = JSON.stringify([agent.id, performance.timeOrigin + performance.now()])
        void appendFile(LOG_PATH, line + '\\n').catch(() => {})
      }, { once: true })
    }
    return next()
  }, { global: true })
""".replace("LOG_PATH", log_path)
    original = entry.read_text()
    assert "export function apply(ctx) {" in original
    # Time completion of the real begin operation, including stop settlement and
    # its final locked-history preview. This decorator exists only in the fixture.
    hook = "const stock = createStockOwner(ctx)"
    assert hook in original
    completed = """
  if (stock) {
    const begin = stock.begin
    stock.begin = async function (params) {
      const result = await begin.call(this, params)
      const row = JSON.stringify([params.sessionId, performance.timeOrigin + performance.now()])
      void appendFile(READY_PATH, row + '\\n').catch(() => {})
      return result
    }
  }
""".replace("READY_PATH", json.dumps(str(host.root / "ready.ndjson")))
    original = original.replace(hook, hook + completed, 1)
    stage = entry.with_suffix(".timing")
    stage.write_text("import { appendFile } from 'node:fs/promises'\n" +
                     original.replace("export function apply(ctx) {", "export function apply(ctx) {" + observer, 1))
    stage.replace(entry)


def hold_native_cleanup(host):
    # The tool remains live after the real Stop control aborts its signal. No
    # agent state or rewind result is synthesized. Instrument only this install.
    entry = host.plugin.parent / "lib/index.js"
    assert entry.resolve().is_relative_to(host.root.resolve())
    source = entry.read_text()
    gate = """
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'read' || exec.arguments?.file_path !== 'rewind-native-stop-fixture') return next()
    const mark = (name, value) => writeFileSync(join(BASE, name), JSON.stringify(value))
    mark('native-tool.running', exec.agent.id)
    if (!exec.signal.aborted) await new Promise(resolve => exec.signal.addEventListener('abort', resolve, { once: true }))
    mark('native-tool.draining', { status: exec.agent.status, signalAborted: exec.signal.aborted,
      turnSignalAborted: exec.agent.phase?.abort?.signal?.aborted })
    const deadline = Date.now() + 30000
    while (!existsSync(join(BASE, 'release-drain'))) {
      if (Date.now() > deadline) throw Error('Test did not release the native-stop drain')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return next()
  }, { global: true })
""".replace("BASE", json.dumps(str(host.root)))
    probe = """
  if (stock) {
    const begin = stock.begin, send = stock.replaceAndSubmit
    stock.begin = async function (params) {
      writeFileSync(join(BASE, 'begin-during-drain'), JSON.stringify({ status: ctx.agents.get(params.sessionId)?.status,
        released: existsSync(join(BASE, 'release-drain')) }))
      const ready = await begin.call(this, params)
      writeFileSync(join(BASE, 'native-preview'), JSON.stringify(ready))
      return ready
    }
    stock.replaceAndSubmit = function (...args) {
      writeFileSync(join(BASE, 'unexpected-resend'), '')
      return send.apply(this, args)
    }
  }
""".replace("BASE", json.dumps(str(host.root)))
    apply, owner = "export function apply(ctx) {", "const stock = createStockOwner(ctx)"
    assert source.count(apply) == source.count(owner) == 1
    stage = entry.with_suffix(".native-stop")
    stage.write_text("import { existsSync, writeFileSync } from 'node:fs'\nimport { join } from 'node:path'\n" +
                     source.replace(apply, apply + gate, 1).replace(owner, owner + probe, 1))
    stage.replace(entry)


def build_case(host, model, kind, existing=None):
    sid = existing["sessionId"] if existing else host.create()
    if existing:
        previous, previous_reply, prior_worker = existing["previous"], existing["previousReply"], existing["worker"]
    else:
        previous, previous_reply = model.add("previous")
        prior_worker = None
    if not existing and kind == "reused":
        first = child["spawn"](model, previous)
        host.send(sid, first)
        host.finished(sid, previous_reply)
        prior_worker = child["worker_id"](model, sid, previous)
    elif not existing:
        host.send(sid, previous)
        host.finished(sid, previous)
    held_parent = None
    held, original_answer = model.add("interrupt-me")
    model.hold_once.add(held)
    corrected_task = None
    corrected, answer = model.add("corrected")
    if kind == "native-stop":
        original, _ = model.add("native-stop", ("read", {"file_path": "rewind-native-stop-fixture"}))
        held = "native-tool"
    elif kind == "reused":
        original = child["tell"](model, held)
        corrected_task, _ = model.add("corrected-worker-task")
        model.notify.add(corrected_task)
        corrected = child["tell"](model, corrected_task)
    elif kind == "parallel":
        original = child["spawn"](model, held)
        held_parent = "parent-" + uuid.uuid4().hex
        model.hold_parent_step[sid] = held_parent
    elif kind == "nested":
        branch, _ = model.add("create-leaf", ("subagent", {"name": "leaf", "description": "Inspect data", "prompt": held}))
        original = child["spawn"](model, branch, "subagent")
    else:
        original = held
    return dict(sessionId=sid, kind=kind, previous=previous, previousReply=previous_reply, worker=prior_worker,
                held=held, heldParent=held_parent, correctedTask=corrected_task, original=original, originalAnswer=original_answer, corrected=corrected, answer=answer)


def target(host, item):
    point = host.post("rewind/latest", {"sessionId": item["sessionId"]})["point"]
    assert point and point["text"] == item["original"], point
    return dict(sessionId=item["sessionId"], turnId=point["turnId"], revision=point["revision"])


def verify(host, model, item):
    sid = item["sessionId"]
    old, corrected = item["original"], item["corrected"]
    if item["kind"] == "native-stop":
        events = host.events(sid)
        end = next(event for event in reversed(events) if event["type"] == "turn/end")
        assert end["data"]["reason"] == {"kind": "aborted", "reason": {"kind": "user"}}, end
        assert not (host.root / "unexpected-resend").exists(), "Esc issued a replacement"
        assert sum(event["type"] == "user/message" and event["data"]["content"] == [{"type": "text", "text": old}]
                   for event in events) == 1
        assert not contains(events, corrected)
        assert sum(any(part.get("text") == old for message in req["messages"] if message["role"] == "user"
                       for part in message["content"]) for req in model.session_calls(sid)) == 1
        print("PASS native Stop + Rewind + Esc: 0 replacement calls; 1 original prompt in the journal and at the model", flush=True)
        return
    expected = old if item["kind"] == "escape" else corrected
    # Repeated timing samples share a native chat; include the earliest sample
    # when checking the normal cold-open history after the last one.
    budget = max(100, len(model.session_calls(sid)) * 10)
    host.finished(sid, expected, max_messages=budget)
    events = host.events(sid, max_messages=budget)
    assert sum(e["type"] == "user/message" and e["data"]["content"] == [{"type": "text", "text": expected}]
               for e in events) == 1, "expected exactly one retained original/correction"
    if expected == old:
        assert len([req for req in model.session_calls(sid) if contains(req["messages"][-1], old)
                    or any(part.get("text") == old for msg in req["messages"][-2:] for part in msg["content"])]) == 2
        assert not contains(events, corrected)
    else:
        assert not contains(events, old) and not contains(events, item["held"])
        wire = model.session_calls(sid)[-1]
        check_context(wire, [corrected], [old, item["held"]])
    if item["kind"] == "reused":
        task = item["correctedTask"]
        wire = wait(lambda: next((req for req in model.session_calls(item["worker"])
                                  if contains(req["messages"][-1], task) or any(
                                      p.get("text") == task for m in req["messages"][-2:] for p in m["content"])), None),
                    "the same worker received the corrected task")
        check_context(wire, [item["previous"], item["previousReply"], task], [old, item["held"]])
    if item["kind"] in ("nested", "parallel"):
        assert not any(e["type"] == "subagent/catalog" for e in events), "nested worker is still catalogued"


def run_api(host, model, item):
    host.send(item["sessionId"], item["original"])
    wait(lambda: (host.root / (item["held"] + ".running")).exists(), "active provider call")
    if item["heldParent"]:
        wait(lambda: (host.root / (item["heldParent"] + ".running")).exists(), "parent working alongside its worker")
    address = target(host, item)
    start = time.time_ns() / 1_000_000
    request = {**address, "requestId": str(uuid.uuid4())}
    ready = host.post("rewind/begin", request)
    duration = time.time_ns() / 1_000_000 - start
    assert ready["interrupted"], ready
    assert host.post("rewind/begin", request) == ready, "begin retry lost its interrupted result"
    stop = host.root / (item["held"] + ".stopped")
    wait(stop.exists, "old provider request disconnected")
    print(f'{item["kind"]}: begin to provider disconnect {float(stop.read_text())-start:.1f} ms; begin round trip {duration:.1f} ms', flush=True)
    if item["heldParent"]:
        wait(lambda: (host.root / (item["heldParent"] + ".stopped")).exists(), "parent request disconnected too")
    if item["kind"] in ("nested", "reused", "parallel"):
        actions = [row["action"] for row in ready["impact"]]
        expected = {"nested": ["remove", "remove"], "reused": ["rewind"], "parallel": ["remove"]}[item["kind"]]
        assert sorted(actions) == expected, ready
    corrected = item["original"] if item["kind"] == "escape" else item["corrected"]
    command = {**request, "text": corrected, "impactRevision": ready["impactRevision"]}
    child["stock"]["commit"](host, command)
    child["stock"]["commit"](host, command)
    verify(host, model, item)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--case", choices=["reused", "nested", "parallel", "escape", "native-stop"])
    parser.add_argument("--samples", type=int, default=1, help="Number of root rerun cases for timing")
    parser.add_argument("--measure-signals", action="store_true",
                        help="Record cancel delivery to each held agent's actual turn signal in the disposable Desktop profile")
    args = parser.parse_args()
    if args.case == "native-stop" and (not args.desktop or args.samples != 1 or args.measure_signals):
        parser.error("native-stop uses --desktop and one independently gated tool")
    if args.measure_signals and not args.desktop:
        parser.error("--measure-signals uses Desktop click timestamps")
    with tempfile.TemporaryDirectory(prefix="dsh-active-rewind-") as path:
        root = Path(path)
        model = InterruptModel(root)
        with model.serve() as url:
            try:
                host = helpers["Harness"](root, url)
                host.prepare()
                if args.case == "native-stop":
                    hold_native_cleanup(host)
                if args.measure_signals:
                    measure_abort_signals(host)
                with host.overlay.open("a") as config:
                    config.write("- id: subagent\n  config:\n    maxDepth: 2\n")
                with host.run():
                    items = []
                    scenario_roots = {}
                    for kind in ([args.case] * args.samples if args.case else ["reused", "nested", "parallel"] + ["escape"] * args.samples):
                        item = build_case(host, model, kind, scenario_roots.get(kind))
                        items.append(item)
                        scenario_roots[kind] = item
                    if not args.desktop:
                        for item in items:
                            run_api(host, model, item)
                if args.desktop:
                    with desktop(host, install_from_ui=not args.measure_signals and args.case != "native-stop") as native:
                        payload = dict(port=native["port"], root=str(root), items=items, measureSignals=args.measure_signals)
                        subprocess.run(["node", str(Path(__file__).with_name("active-rewind-desktop.mjs"))],
                                       input=json.dumps(payload), text=True, check=True)
                    with host.run():
                        for item in items:
                            verify(host, model, item)
            finally:
                model.closed.set()
            assert not model.errors, model.errors
    if args.case != "native-stop":
        print("PASS active interruption, retained and withdrawn native history, next provider context and original rerun")


if __name__ == "__main__":
    run()
