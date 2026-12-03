"""Migrate a v0.7.0 DSH profile and rewind a conversation with an existing subagent."""
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
from urllib.request import urlopen

tree = runpy.run_path(str(Path(__file__).with_name("stock-child-rewind-test.py")))
stock, helpers = tree["stock"], tree["helpers"]
old_name = "dsh-plugin-chat-rewind"


def main():
    model = helpers["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-package-migration-") as directory, model.serve() as url:
        root = Path(directory)
        old_package = root / (old_name + "-0.7.0.tgz")
        with urlopen(f"https://registry.npmjs.org/{old_name}/-/{old_package.name}", timeout=30) as response:
            contents = response.read()
        assert hashlib.sha256(contents).hexdigest() == "60e57d94108c19ad15666973b5aeb20a93810e5927680e37b7dfa1a05547f62a"
        old_package.write_bytes(contents)
        host = helpers["Harness"](root, url)
        host.install(old_package)
        assert host.package_name == old_name
        with host.run():
            parent = host.create()
            keep, kept_reply = model.add("keep-child")
            first = tree["spawn"](model, keep)
            host.send(parent, first)
            host.finished(parent, first)
            child = tree["worker_id"](model, parent, keep)
            host.finished(parent, kept_reply)
            drop, dropped_reply = model.add("drop-child")
            second = tree["tell"](model, drop)
            host.send(parent, second)
            host.finished(parent, second)
            host.finished(parent, dropped_reply)
            host.remote("pluginManager/removeBundle", {"name": old_name})

        host.prepare()
        assert host.package_name == helpers["PACKAGE"] == "dsh-rewind-chat"
        profile = json.loads((root / "data/profiles/web/package.json").read_text())
        bundles = profile["dsh"]["profile"]["bundles"]
        assert old_name not in profile["dependencies"] and old_name not in bundles
        assert host.package_name in bundles
        with host.run():
            corrected, _ = model.add("corrected")
            request = stock["edit_request"](host, parent, corrected)
            stock["commit"](host, request)
            host.finished(parent, corrected)
        with host.run():
            parent_log = host.events(parent)
            child_log = tree["child_events"](host, parent, child)
            for log, retained, removed in ((parent_log, (first, corrected), (second, drop, dropped_reply)),
                                           (child_log, (keep, kept_reply), (drop, dropped_reply))):
                assert all(helpers["contains"](log, value) for value in retained)
                assert all(not helpers["contains"](log, value) for value in removed)
        assert not model.errors, model.errors
        print("PASS renamed package rewinds the original parent and child after restart")


if __name__ == "__main__":
    main()
