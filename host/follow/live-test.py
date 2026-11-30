"""Re-open two native DSH tabs on a shorter execution with one stable public session ID."""
from pathlib import Path
import json
import os
import re
import runpy
import shlex
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

repo = Path(__file__).resolve().parents[2]
base = runpy.run_path(str(repo / "host/views/live-test.py"))
fixture = base["fixture"]
tools = base["tools"]


class SlowReplacement(tools["Model"]):
    def answer(self, body):
        if "test-corrected-" in json.dumps(body["messages"][-1]):
            # Leave a live, shorter opening cut before the new native follow streams attach.
            time.sleep(2)
        return super().answer(body)


def configure_lab(host):
    fixture["install_lab"](host, expose_editor=True)
    root = host.plugin.parent.resolve()
    assert root.is_relative_to(host.root.resolve())
    entry = root / "lib/client.js"
    contents = entry.read_text()
    assert contents.count("apply(ctx) {") == 1
    probe = (repo / "host/follow/lab-client.js").read_text()
    entry.write_text(probe + "\n" + contents.replace("apply(ctx) {", "apply(ctx) {\n        installControllerProbe(ctx, React)"))
    base["patched_host"](host)
    wrapper = Path(host.dsh)
    script = wrapper.read_text()
    target = shlex.quote(str(repo / "host/views/register-rc5.mjs"))
    assert script.count(target) == 1
    wrapper.write_text(script.replace(target, target + " --import " + shlex.quote(str(repo / "host/follow/register-rc5.mjs"))))


def drive(host, fixture):
    entry = re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", (host.root / "host.log").read_text())[0]
    result = subprocess.run(["node", str(repo / "host/follow/browser.mjs")],
        input=json.dumps(dict(entry=entry, **fixture)), text=True, capture_output=True, env=os.environ)
    if result.returncode:
        raise RuntimeError(result.stderr.replace(entry, host.base))
    return result.stdout


def main():
    model = SlowReplacement()
    with tempfile.TemporaryDirectory(prefix="dsh-follow-probe-") as directory, model.serve() as url:
        host = tools["Harness"](Path(directory), url)
        host.prepare()
        configure_lab(host)
        with host.run():
            public = host.create()
            keep, _ = model.add("keep")
            old, old_answer = model.add("withdrawn")
            new, answer = model.add("corrected")
            for message in [keep, old]:
                host.send(public, message)
                host.finished(public, message)
            final_text, final_answer = model.add("final-correction")
            fixture = dict(public=public, keep=keep, old=old, oldAnswer=old_answer, new=new, answer=answer,
                           finalText=final_text, finalAnswer=final_answer, profile=str(host.root / "browser"))
            print(drive(host, fixture), end="")
            port = urlsplit(host.base).port
        # Preserve the real browser origin and its selected chat across both restarts.
        with host.run(port=port):
            print(drive(host, {**fixture, "cold": True}), end="")
        assert not model.errors, model.errors


if __name__ == "__main__":
    main()
