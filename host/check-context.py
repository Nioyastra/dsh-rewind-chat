"""Exercise native DSH model context across same-chat replacements, late results and cold replay."""
from pathlib import Path
import runpy
import shlex
import tempfile

repo = Path(__file__).resolve().parents[1]
fixture = runpy.run_path(str(repo / "scripts/generation-host-test.py"))
compact = runpy.run_path(str(repo / "scripts/compaction-test.py"))
send_result = runpy.run_path(str(repo / "scripts/retained-worker-test.py"))["send_result"]
views = runpy.run_path(str(repo / "host/views/live-test.py"))
tools = fixture["tools"]
wait, contains = tools["wait"], tools["contains"]


def wire(body, required, excluded):
    assert "dsh_session_log" in body, "Missing native provider log on captured request"
    tools["check_context"](body, required, excluded)


def send(host, public, text):
    host.send(public, text)
    host.finished(public, text)


def replace(host, public, old, text):
    assert fixture["latest"](host, public)["text"] == old
    _, execution = fixture["edit"](host, public, text)
    assert execution != public
    host.finished(public, text)
    return execution


def first_turn(host, model):
    public = host.create()
    original, old_reply = model.add("first-ever")
    fresh, reply = model.add("new-first")
    send(host, public, original)
    execution = replace(host, public, original, fresh)
    calls = model.session_calls(execution)
    assert len(calls) == 1
    wire(calls[0], [fresh], [original, old_reply])
    prompts = [event["data"] for event in host.events(public) if event["type"] == "user/message"
               and event["data"]["source"]["kind"] == "user"]
    assert len(prompts) == 1 and contains(prompts[0], fresh)
    return public, execution, [fresh, reply], [original, old_reply]


def checkpoints(host, model):
    public = host.create()
    a, _ = model.add("compress-A", reply=compact["marker"]("large-first-answer") * 240)
    b_answer = compact["marker"]("discard-answer")
    b, _ = model.add("compress-B", reply=b_answer * 240)
    send(host, public, a)
    prior = compact["manual_checkpoint"](host, model, public, a)
    send(host, public, b)
    post = compact["manual_checkpoint"](host, model, public, b)
    source = compact["checkpoints"](host.events(public))
    assert len(source) == 2 and contains(source[0], prior) and contains(source[1], post)
    fresh, reply = model.add("checkpoint-edit")
    execution = replace(host, public, b, fresh)
    excluded = [b, b_answer, post]
    assert compact["checkpoints"](host.events(public)) == source[:1]
    wire(model.session_calls(execution)[0], [prior, fresh], excluded)
    return public, execution, [prior, fresh, reply], excluded


def worker(host, model):
    public = host.create()
    name = "reviewer"
    original_task, kept_report = model.add("A-owned-worker")
    a, _ = model.add("start-reviewer", ("subagent_fork", {
        "name": name, "description": "Review the conversation", "prompt": original_task}))
    send(host, public, a)
    original_id = wait(lambda: next((sid for sid, req in model.calls if sid != public and
                                contains(req["messages"][-1], original_task)), None), "original child")
    host.finished(public, kept_report)
    old_task, late = model.add("task-from-B", hold=True)
    b, _ = model.add("reschedule-reviewer", ("send_message", {"agent": name, "message": old_task}))
    attempted, _ = model.add("corrected-retask")
    fresh, _ = model.add("new-instruction", ("send_message", {"agent": name, "message": attempted}))
    try:
        send(host, public, b)
        wait(lambda: any(contains(req["messages"][-1], old_task) for req in model.session_calls(original_id)), "same child retasked by B")
        assert not send_result(model.session_calls(public), old_task).get("is_error")
        execution = replace(host, public, b, fresh)
        result = send_result(model.session_calls(execution), attempted)
        assert result.get("is_error") is True and contains(result, "is unavailable")
    finally:
        model.gates[old_task].set()
    wait(lambda: any(contains(req["messages"][-1], late) for req in model.session_calls(public)), "late report reaching original owner")
    assert all(not contains(req["messages"], attempted) for req in model.session_calls(original_id))
    excluded = [b, old_task, late]
    for request in model.session_calls(execution):
        wire(request, [a, kept_report, fresh], excluded)
    assert all(not contains(host.events(public), item) for item in excluded)
    return public, execution, [a, kept_report, fresh], excluded


def fresh_worker(host, model, case, tag):
    public, execution, required, excluded = case
    job, _ = model.add("new-job-" + tag)
    prompt, _ = model.add("new-fork-" + tag, ("subagent_fork", {
        "name": "fresh-" + tag, "description": "Read current conversation", "prompt": job}))
    send(host, public, prompt)
    child, req = wait(lambda: next(((sid, body) for sid, body in model.calls if sid != execution and
                              contains(body["messages"][-1], job)), None), "fresh child provider request")
    assert req["dsh_session_log"]["session"]["parentSession"] == execution
    assert req["dsh_session_log"]["session"]["id"] == child
    wire(req, [*required, job], excluded)


def main():
    model = tools["Model"]()
    with tempfile.TemporaryDirectory(prefix="dsh-same-chat-context-") as directory, model.serve() as url:
        host = tools["Harness"](Path(directory), url)
        host.prepare()
        fixture["install_lab"](host)
        views["patched_host"](host)
        wrapper = Path(host.dsh)
        wrapper.write_text(wrapper.read_text().replace("--expose-internals", "--expose-internals --import " +
                           shlex.quote(str(repo / "host/commands/register-rc5.mjs"))))
        with host.run():
            first = first_turn(host, model)
            print("PASS first replacement made exactly one clean provider request", flush=True)
            compressed = checkpoints(host, model)
            print("PASS actual /compact before and after B retained only the valid checkpoint", flush=True)
            reused = worker(host, model)
            print("PASS A-owned worker accepted B's retask; its late report remained on its previous owner", flush=True)
        with host.run():
            for tag, case in [("first", first), ("compact", compressed), ("worker", reused)]:
                public, execution, required, excluded = case
                assert host.post("rewind-lab/resolve", {"sessionId": public})["executionSessionId"] == execution
                follow, _ = model.add("cold-" + tag)
                send(host, public, follow)
                wire(model.session_calls(execution)[-1], [*required, follow], excluded)
                assert all(not contains(host.events(public), item) for item in excluded)
                fresh_worker(host, model, case, tag)
                print("PASS cold native public-ID prompt and fresh child model context (" + tag + ")", flush=True)
        assert not model.errors, model.errors


if __name__ == "__main__":
    main()
