#!/usr/bin/env python3
"""Run the web UI checks in a fresh DSH profile with the local model used by live-test.py."""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

helpers = runpy.run_path(str(Path(__file__).with_name("live-test.py")))
model = helpers["Model"]()
with tempfile.TemporaryDirectory(prefix="dsh-rewind-browser-") as directory, model.serve() as url:
    host = helpers["Harness"](Path(directory), url)
    host.prepare()
    with host.run():
        source = host.create()
        first, answer = model.add("first")
        original, _ = model.add("old")
        replacement, _ = model.add("replacement")
        for message in (first, original):
            host.send(source, message)
            host.finished(source, message)
        active = host.create()
        started, _ = model.add("active-first")
        held, _ = model.add("active-held", hold=True)
        host.send(active, started)
        host.finished(active, started)
        host.send(active, held)
        helpers["wait"](lambda: len(model.session_calls(active)) == 2, "held provider request")
        log = (host.root / "host.log").read_text()
        entry = re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", log)[0]
        fixture = dict(entry=entry, source=source, active=active, first=first, original=original, replacement=replacement)
        driver = Path(__file__).with_name("browser-driver.mjs")
        result = subprocess.run(["node", str(driver)], input=json.dumps(fixture), text=True,
                                capture_output=True, env=os.environ)
        if result.returncode:
            raise RuntimeError(result.stderr.replace(entry, host.base))
        model.gates[held].set()
        host.finished(active, held)
        edited = json.loads(result.stdout)["branch"]
        host.finished(edited, replacement)
        required, excluded = [first, answer, replacement], [original]
        helpers["check_context"](model.session_calls(edited)[-1], required, excluded)
        assert len(model.session_calls(source)) == 2, "The original chat received a third message"
        print("PASS edit/send, retry, source draft preservation, recoverable archive, and uninterrupted active work")
