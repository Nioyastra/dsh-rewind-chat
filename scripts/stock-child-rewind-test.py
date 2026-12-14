"""Check rewind through real rc.5 delegation, saved references, search and cold recovery."""
import argparse
from base64 import urlsafe_b64encode
import json
from pathlib import Path
import runpy
import subprocess
import tempfile

stock = runpy.run_path(str(Path(__file__).with_name("stock-host-test.py")))
helpers = stock["helpers"]
contains, wait, check_context = (helpers[key] for key in ("contains", "wait", "check_context"))


def worker_id(model, parent, task):
    return wait(lambda: next((sid for sid, req in model.calls if sid != parent
                              and contains(req["messages"][-1], task)), None), "worker accepted its task")


def child_events(host, parent, child):
    page = host.rpc("events", {"address": {"kind": "subagent", "mode": "continuable",
                    "childSessionId": child, "parentSessionId": parent}, "maxMessages": 100})
    return [row["event"] for row in page["records"] if row["type"] == "event"]


def search(host, text):
    return {item["sessionId"] for item in host.rpc("search", {"query": text})["items"]}


def searchable_history(host, parent, child, prompt, child_task):
    # In 0.3 session/search only returns sidebar rows. Exercise the parent's
    # search index there and verify the child's history through its own address.
    version = subprocess.check_output([host.dsh, "--version"], env=host.env, cwd=host.work, text=True).strip()
    return (child, child_task) if version.startswith("0.2.2-") else (parent, prompt)


def spawn(model, task, tool="subagent_fork"):
    return model.add("spawn", (tool, {"name": "reviewer", "description": "Read a synthetic task",
                                      "prompt": task}))[0]


def tell(model, task):
    return model.add("send-to-reviewer", ("send_message", {"agent": "reviewer", "message": task}))[0]


def run(case, tool="subagent_fork"):
    model = helpers["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-tree-rewind-") as directory, model.serve() as url:
        host = helpers["Harness"](Path(directory), url)
        host.prepare()
        with host.overlay.open("a") as file:
            file.write("- id: session-query-sqlite\n  config:\n    path: " + str(host.root / "query.sqlite") + "\n    openAt: first-search\n")
        with host.run():
            parent = host.create()
            a_task, a_report = model.add("keep-child-A")
            a = model.add("keep-parent-A")[0] if case == "born" else spawn(model, a_task, tool)
            host.send(parent, a)
            host.finished(parent, a)
            if case != "born":
                child = worker_id(model, parent, a_task)
                host.finished(parent, a_report)
            b_task, b_report = model.add("withdraw-child-B", hold=case != "untouched")
            b = {"born": lambda: spawn(model, b_task, tool), "reused": lambda: tell(model, b_task),
                 "untouched": lambda: model.add("withdraw-parent-B")[0]}[case]()
            host.send(parent, b)
            host.finished(parent, b)
            if case != "untouched":
                try:
                    affected = worker_id(model, parent, b_task)
                    if case == "born":
                        child = affected
                    else:
                        assert affected == child
                    assert not host.post("rewind/latest", {"sessionId": parent})["point"]["editable"]
                finally:
                    model.gates[b_task].set()
                host.finished(parent, b_report)
                assert contains(child_events(host, parent, child), b_task)
                indexed, query = searchable_history(host, parent, child, b, b_task)
                wait(lambda: indexed in search(host, query), "warm search finds the original task")
            else:
                assert all(not contains(req, b) for req in model.session_calls(child))

            corrected, _ = model.add("replacement")
            request = stock["edit_request"](host, parent, corrected)
            stock["commit"](host, request)
            host.finished(parent, corrected)
            stock["commit"](host, request)
            assert sum(contains(body["messages"][-1], corrected) for body in model.session_calls(parent)) == 1
            check_context(model.session_calls(parent)[-1], [a, corrected], [b, b_task, b_report])
            for term in (b, b_task, b_report):
                wait(lambda: not search(host, term).intersection({parent, child}), "search drops withdrawn content")
            # Unload the plugin before reopening to check that the corrected history is native.
            host.remote("pluginManager/removeBundle", {"name": host.package_name})

        with host.run():
            check = host.events(parent)
            assert contains(check, corrected) and not any(contains(check, term) for term in (b, b_task, b_report))
            encoded = urlsafe_b64encode(json.dumps(child).encode()).decode().rstrip("=")
            other = host.create()
            probe, _ = model.add("saved-child-reference")
            host.send(other, probe + " @[reviewer](dsh-session:" + encoded + ")")
            wait(lambda: any(e["type"] == "turn/end" for e in host.events(other)), "saved reference resolved or declined")
            for req in model.session_calls(other):
                assert not any(contains(req, term) for term in (b, b_task, b_report))
            if case != "born":
                fresh_task, fresh_report = model.add("request-A-worker-again")
                prompt = tell(model, fresh_task)
                host.send(parent, prompt)
                host.finished(parent, prompt)
                host.finished(parent, fresh_report)
                actual = next(req for req in model.session_calls(child) if contains(req["messages"][-1], fresh_task))
                check_context(actual, [a_task, a_report, fresh_task], [b, b_task, b_report])
            else:
                assert not any(e["type"] == "subagent/catalog" and e["data"]["childId"] == child for e in check)
            assert not model.errors, model.errors
        print("PASS", tool, case, "native model requests, warmed search, retry, saved child reference after uninstall and restart", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=("untouched", "born", "reused"))
    parser.add_argument("--tool", choices=("subagent", "subagent_fork"))
    args = parser.parse_args()
    for tool in ([args.tool] if args.tool else ["subagent", "subagent_fork"]):
        for case in ([args.case] if args.case else ["untouched", "born", "reused"]):
            run(case, tool)
