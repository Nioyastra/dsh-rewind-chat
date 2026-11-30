#!/usr/bin/env python3
"""Sample actual renderer frames in an isolated DSH Web or macOS Desktop installation."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser()
parser.add_argument("--desktop", action="store_true", help="Use the installed macOS Electron application.")
parser.add_argument("--scheme", choices=["dark", "light"], default="dark")
parser.add_argument("--measure", action="store_true", help="Report measurements without enforcing the rewind regression checks.")
args = parser.parse_args()
helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))


@contextlib.contextmanager
def desktop(host):
    root = host.root
    desktop_profile = root / "data/profiles/desktop"
    shutil.copytree(root / "data/profiles/web", desktop_profile)
    manifest = desktop_profile / "package.json"
    package = json.loads(manifest.read_text())
    package["name"] = "dsh-profile-desktop"
    manifest.write_text(json.dumps(package))
    (root / "data/cordis.patch.yml").write_text(host.overlay.read_text())
    user_data = root / "electron"
    binary = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
    with (root / "desktop.log").open("w") as log:
        proc = subprocess.Popen([binary, f"--user-data-dir={user_data}", "--remote-debugging-port=0",
                                 "--remote-debugging-address=127.0.0.1",
                                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
                                env={**host.env, "HTTPS_PROXY": "http://127.0.0.1:1"},
                                cwd=host.work, stdout=log, stderr=log)
        try:
            port = user_data / "DevToolsActivePort"
            helpers["wait"](port.exists, "disposable desktop debugging port")
            yield {"port": port.read_text().splitlines()[0]}
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


class Model(helpers["Model"]):
    def answer(self, body):
        if "theme-verification-running" in json.dumps(body["messages"][-1]):
            time.sleep(1.2)
        return super().answer(body)


def drive(fixture):
    completed = subprocess.run(["node", str(Path(__file__).with_name("theme-frames.mjs"))],
                                input=json.dumps(fixture), text=True, capture_output=True)
    print(completed.stdout, end="", flush=True)
    if completed.returncode:
        raise RuntimeError(completed.stderr.replace(fixture.get("entry", "unused-secret"), "<test-entry>"))


with tempfile.TemporaryDirectory(prefix="dsh-theme-test-") as directory, Model().serve() as url:
    host = helpers["Harness"](Path(directory), url)
    host.overlay.write_text(host.overlay.read_text() + f"- id: ui-theme\n  config:\n    preference: {args.scheme}\n")
    host.prepare()
    with host.run():
        sources = []
        for index in range(2):
            source = host.create()
            for msg in [f"theme-{index}-first", f"theme-{index}-second"]:
                host.send(source, msg)
                host.finished(source, msg)
            sources.append(source)
        cfg = dict(source=sources[0], other=sources[1], scheme=args.scheme, measure=args.measure)
        if not args.desktop:
            entry = re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", (host.root / "host.log").read_text())[0]
            drive({**cfg, "entry": entry})
    if args.desktop:
        with desktop(host) as address:
            drive({**cfg, **address})
