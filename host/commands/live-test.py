"""Use the normal native public chat ID for sends and forks after a live replacement."""
from pathlib import Path
import runpy
import shlex
import tempfile
import uuid

repo = Path(__file__).resolve().parents[2]
fixture = runpy.run_path(str(repo / 'scripts/generation-host-test.py'))
reads = runpy.run_path(str(repo / 'host/views/live-test.py'))
tools = fixture['tools']
contains, check = tools['contains'], tools['check_context']
model = tools['Model']()
with tempfile.TemporaryDirectory(prefix='dsh-generation-commands-') as directory, model.serve() as url:
    host = tools['Harness'](Path(directory), url)
    host.prepare()
    fixture['install_lab'](host)
    reads['patched_host'](host)
    wrapper = Path(host.dsh)
    wrapper.write_text(wrapper.read_text().replace('--expose-internals', '--expose-internals --import ' +
                       shlex.quote(str(repo / 'host/commands/register-rc5.mjs'))))
    with host.run():
        public = host.create()
        keep, answer = model.add('keep', hold=True)
        old, old_answer = model.add('queued')
        revised, revised_answer = model.add('corrected')
        host.send(public, keep)
        tools['wait'](lambda: model.session_calls(public), 'first call held')
        host.send(public, old)
        point = fixture['latest'](host, public)
        assert point['text'] == old and not point['rewindable'] and point['phase'] == 'queued', point
        model.gates[keep].set()
        host.finished(public, old)
        request, execution = fixture['edit'](host, public, revised)
        host.finished(public, revised)
        follow, _ = model.add('normal-send')
        before = len(model.session_calls(public))
        host.send(public, follow)
        host.finished(public, follow)
        assert len(model.session_calls(public)) == before
        check(model.session_calls(execution)[-1], [keep, answer, revised, revised_answer, follow], [old, old_answer])
        child = host.rpc('fork', {'sessionId': public})['sessionId']
        child_text, _ = model.add('native-fork')
        host.send(child, child_text)
        host.finished(child, child_text)
        check(model.session_calls(child)[-1], [keep, answer, revised, follow, child_text], [old, old_answer])
        print('PASS queued B targeted before A finishes, entire A retained, subsequent native prompt and explicit fork use corrected history', flush=True)
        # B' can itself be withdrawn. An old receipt never wakes a superseded execution.
        next_text, _ = model.add('second-correction')
        _, next_execution = fixture['edit'](host, public, next_text)
        host.finished(public, next_text)
        assert host.post('rewind-lab/commit', request)['sessionId'] == public
        assert fixture['latest'](host, public)['text'] == next_text
        assert len(model.session_calls(execution)) == 2
    with host.run():
        cold_text, _ = model.add('regular-send-after-restart')
        host.send(public, cold_text)
        host.finished(public, cold_text)
        check(model.session_calls(next_execution)[-1], [keep, revised, next_text, cold_text], [old, old_answer, follow])
        assert not model.errors, model.errors
        print('PASS two edits keep the public ID, stale receipt cannot resurrect old execution, native public send survives restart', flush=True)
