#!/usr/bin/env python3
"""Sample actual renderer frames in an isolated DSH Web or macOS Desktop installation."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

from desktop_host import desktop

parser = argparse.ArgumentParser()
parser.add_argument("--desktop", action="store_true", help="Use the installed macOS Electron application.")
parser.add_argument("--scheme", choices=["dark", "light"], default="dark")
parser.add_argument("--measure", action="store_true", help="Report measurements without enforcing the rewind regression checks.")
args = parser.parse_args()
helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))


def drive(fixture):
    completed = subprocess.run(["node", str(Path(__file__).with_name("theme-frames.mjs"))],
                                input=json.dumps(fixture), text=True, capture_output=True)
    print(completed.stdout, end="", flush=True)
    if completed.returncode:
        raise RuntimeError(completed.stderr.replace(fixture.get("entry", "unused-secret"), "<test-entry>"))


with tempfile.TemporaryDirectory(prefix="dsh-theme-test-") as directory, helpers["Model"]().serve() as url:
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
        cfg = dict(source=sources[0], other=sources[1], scheme=args.scheme, measure=args.measure,
                   events={sid: host.events(sid) for sid in sources})
        if not args.desktop:
            entry = re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", (host.root / "host.log").read_text())[0]
            drive({**cfg, "entry": entry})
    if args.desktop:
        with desktop(host) as address:
            drive({**cfg, **address})
