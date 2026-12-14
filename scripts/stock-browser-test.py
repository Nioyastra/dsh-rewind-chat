"""Exercise two stock DSH windows and their normal cold recovery, without a host or client adapter."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
from urllib.parse import urlsplit

from desktop_host import desktop

parser = argparse.ArgumentParser()
parser.add_argument("--desktop", action="store_true", help="Drive the official Electron desktop application.")
parser.add_argument("--capture", help="Save a cropped screenshot of the synthetic latest user message and its native action row.")
parser.add_argument("--capture-editor", help="Save the adjacent edit form and native composer while editing the synthetic message.")
args = parser.parse_args()
repo = Path(__file__).resolve().parents[1]
tools = runpy.run_path(str(repo / "scripts/live-test.py"))
class ConversationModel(tools["Model"]):
    def answer(self, body):
        # Desktop can append a separate user-role notice about workspace state
        # after the submitted message. Match an exact synthetic prompt block.
        for message in reversed(body["messages"]):
            if message["role"] != "user":
                continue
            for part in message["content"]:
                if part.get("type") == "text":
                    answer = self.replies.get(part["text"])
                    if answer is not None:
                        return answer
        return super().answer(body)


model = ConversationModel()


def drive(host, payload):
    entry = '' if payload.get('desktopPort') else re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", (host.root / "host.log").read_text())[0]
    result = subprocess.run(["node", str(repo / "host/follow/browser.mjs")],
        input=json.dumps(dict(stock=True, entry=entry, **payload)), text=True, capture_output=True, env=os.environ)
    if result.returncode:
        traces = []
        for file in (host.root / "data/sessions").rglob("*.zstd"):
            output = subprocess.run(["zstd", "-dc", str(file)], capture_output=True)
            for line in output.stdout.splitlines():
                event = json.loads(line)
                if event["type"] == "assistant/message":
                    text = [part.get("text", "")[:65] for part in event["data"]["message"]["content"] if part.get("type") == "text"]
                    traces.append(("assistant", text))
                if event["type"] == "request/header":
                    selection = event["data"]["header"]["config"]
                    traces.append((selection.get("provider"), selection.get("model")))
                if event["type"] in ("turn/error", "turn/end"):
                    traces.append((event["type"], str(event["data"])[:220]))
        raise RuntimeError(result.stdout + (result.stderr.replace(entry, host.base) if entry else result.stderr)
                           + " Disposable host diagnostics: " + str((traces, len(model.calls), model.errors)))
    print(result.stdout, end="", flush=True)


with tempfile.TemporaryDirectory(prefix="dsh-stock-rewind-ui-") as directory, model.serve() as url:
    host = tools["Harness"](Path(directory), url)
    host.prepare()
    with host.run():
        sid = host.create()
        keep, keep_answer = model.add("keep")
        old, old_answer = model.add("withdrawn")
        if args.capture or args.capture_editor:
            old = "这周末想去公园散步，帮我规划一条 3-5 公里的路线。"
            model.replies[old] = old_answer
        edited, answer = model.add("edited")
        final_text, final_answer = model.add("final")
        for message in [keep, old]:
            host.send(sid, message)
            host.finished(sid, message)
        next_turns = [dict(zip(("text", "answer"), model.add("ordinary-followup"))) for _ in range(2)]
        payload = dict(capture=args.capture, captureEditor=args.capture_editor, nextTurns=next_turns, public=sid, keep=keep, old=old, oldAnswer=old_answer, new=edited, answer=answer,
                       finalText=final_text, finalAnswer=final_answer, profile=str(host.root / "browser"))
        if not args.capture and not args.capture_editor:
            payload["imageFixture"] = tools["TEST_IMAGES"][0]
        port = urlsplit(host.base).port
        if not args.desktop:
            drive(host, payload)
    if args.desktop:
        with desktop(host, install_from_ui=True) as native:
            drive(host, {**payload, "desktopPort": native["port"]})
        with desktop(host, install_from_ui=True) as native:
            drive(host, {**payload, "desktopPort": native["port"], "cold": True})
    else:
        with host.run(port=port):
            drive(host, {**payload, "cold": True})
    calls = model.session_calls(sid)
    tools["check_context"](calls[-1], [keep, keep_answer, final_text], [old, old_answer, edited, answer])
    if "imageFixture" in payload:
        first_edit = next(call for call in calls if tools["contains"](call["messages"], edited))
        tools["check_context"](first_edit, ["notes.txt", "example.png"], ["corrected.csv"])
        tools["check_context"](calls[-1], ["corrected.csv"], ["notes.txt", "example.png"])
        print("PASS the model received only the selected attachments after each edit")
    assert not model.errors, model.errors
