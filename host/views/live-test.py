"""Read two real generations through DSH rc.5's native HTTP list/search/events/page."""
from pathlib import Path
import runpy
import shlex
import shutil
import tempfile

repo = Path(__file__).resolve().parents[2]
fixture = runpy.run_path(str(repo / "scripts/generation-host-test.py"))
tools = fixture["tools"]


def patched_host(host):
    resources = Path(shutil.which("dsh")).resolve().parents[3]
    electron = resources.parent / "MacOS" / "DeepSeek Harness"
    cli = resources / "app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
    if not electron.is_file() or not (resources / "app.asar").is_file():
        raise RuntimeError("This compiled-host probe expects the packaged macOS DSH 0.2.2-rc.5 CLI")
    argv = [str(electron), "--expose-internals", "--import", str(repo / "host/views/register-rc5.mjs"), str(cli)]
    wrapper = host.root / "view-test-dsh"
    wrapper.write_text('#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ' + shlex.join(argv) + ' "$@"\n')
    wrapper.chmod(0o700)
    host.dsh = str(wrapper)


def visible(host, public, internal, keep, removed, new):
    listing = host.remote("session/list", {"_request": {}})["items"]
    ids = [row["sessionId"] for row in listing]
    assert ids.count(public) == 1 and internal not in ids, ("native list", ids, public, internal)
    for operation in ["events", "page"]:
        frame = host.rpc(operation, {"address": {"kind": "session", "sessionId": public}, "maxMessages": 100})
        assert tools["contains"](frame, keep) and tools["contains"](frame, new)
        assert not tools["contains"](frame, removed)
        try:
            host.rpc(operation, {"address": {"kind": "session", "sessionId": internal}})
        except RuntimeError as error:
            assert "session/not-found" in str(error), error
        else:
            raise AssertionError("Native physical events exposed by " + operation)
    for query, expected in [(removed, []), (new, [public]), (keep, [public])]:
        def search_matches():
            result = host.rpc("search", {"query": query})
            return result if [item["sessionId"] for item in result["items"]] == expected and not result["hasMore"] else None
        tools["wait"](search_matches, "native search visibility for " + query)


def main():
    model = tools["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-membership-view-") as directory, model.serve() as url:
        host = tools["Harness"](Path(directory), url)
        host.prepare()
        fixture["install_lab"](host)
        # Full-text indexing is opt-in in the stock DSH Web configuration.
        with host.overlay.open("a") as overlay:
            overlay.write("- id: session-query-sqlite\n  config:\n    path: ':memory:'\n    openAt: first-search\n")
        patched_host(host)
        with host.run():
            public = host.create()
            keep, _ = model.add("retained")
            removed, _ = model.add("withdrawn")
            new, _ = model.add("corrected")
            for fix in [keep, removed]:
                host.send(public, fix)
                host.finished(public, fix)
            positive = host.rpc("search", {"query": removed})
            assert [hit["sessionId"] for hit in positive["items"]] == [public], positive
            _, internal = fixture["edit"](host, public, new)
            assert internal != public
            def corrected_finished():
                saw_input = False
                for event in host.post("rewind-lab/events", {"sessionId": public}):
                    saw_input |= event["type"] == "user/message" and tools["contains"](event, new)
                    if saw_input and event["type"] == "turn/end":
                        return True
                return False
            tools["wait"](corrected_finished, "corrected turn")
            visible(host, public, internal, keep, removed, new)
            print("PASS native list, search, events and page expose only the corrected public conversation and reject its execution ID", flush=True)
        with host.run():
            visible(host, public, internal, keep, removed, new)
            print("PASS same native reads remain clean after a full host restart", flush=True)


if __name__ == "__main__":
    main()
