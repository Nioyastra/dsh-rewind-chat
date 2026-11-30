#!/usr/bin/env python3
"""Exercise the actual DSH UI in a disposable profile. Only the capability adapter is mocked."""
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
        active = host.create()
        first, _ = model.add("first")
        original, answer = model.add("original")
        for message in (first, original):
            host.send(source, message)
            host.finished(source, message)
        prior, _ = model.add("prior")
        held, _ = model.add("held", hold=True)
        host.send(active, prior)
        host.finished(active, prior)
        host.send(active, held)
        helpers["wait"](lambda: len(model.session_calls(active)) == 2, "held provider request")
        log = (host.root / "host.log").read_text()
        entry = re.search(r"http://127\.0\.0\.1:\d+/\?token=[\w-]+", log)[0]
        fixture = dict(entry=entry, source=source, active=active, first=first, original=original,
                       answer=answer, held=held)
        try:
            result = subprocess.run(["node", str(Path(__file__).with_name("browser-driver.mjs"))],
                                    input=json.dumps(fixture), text=True, capture_output=True, env=os.environ)
            if result.returncode:
                raise RuntimeError(result.stderr.replace(entry, host.base))
            print(result.stdout, end="")
        finally:
            model.gates[held].set()
        assert len(model.session_calls(source)) == 2, "The fixture sent the edit to the real composer"
