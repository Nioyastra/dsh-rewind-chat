"""Read one saved native @ mention through two revisions and a complete DSH restart."""
from pathlib import Path
import json
import base64
import runpy
import shlex
import tempfile
import uuid

repo = Path(__file__).resolve().parents[2]
views = runpy.run_path(str(repo / 'host/views/live-test.py'))
fixture, tools = views['fixture'], views['tools']
model = tools['Model']()


def candidates(host, target, query=''):
    return host.remote('sessionReferenceResolver/candidates', {'agentId': target, 'query': query})


def snapshot(host, target, mention, required, excluded):
    marker = 'reference-probe-' + uuid.uuid4().hex
    host.send(target, marker + ' ' + mention)
    host.finished(target, marker)
    wire = model.session_calls(target)[-1]
    tools['check_context'](wire, required, excluded)
    extracts = [block['text'] for message in wire['messages'] for block in message['content']
                if block.get('type') == 'text' and '<referenced-sessions>' in block.get('text', '')]
    assert extracts and all(any(v in text for text in extracts) for v in required)
    return next(json.loads(t.split('<referenced-sessions>\n', 1)[1].split('\n</referenced-sessions>', 1)[0]) for t in extracts)


def main():
    with tempfile.TemporaryDirectory(prefix='dsh-rewind-references-') as directory, model.serve() as url:
        host = tools['Harness'](Path(directory), url)
        host.prepare()
        fixture['install_lab'](host)
        views['patched_host'](host)
        keep, keep_reply = model.add('keep')
        old, old_reply = model.add('obsolete')
        first, first_reply = model.add('first-correction')
        final, final_reply = model.add('second-correction')
        wrapper = Path(host.dsh)
        original_cli = wrapper.read_text()
        adapted_cli = original_cli.replace('--expose-internals', '--expose-internals --import ' +
                                            shlex.quote(str(repo / 'host/references/register-rc5.mjs')))
        with host.run():
            source, before = host.create(), host.create()
            for text in [keep, old]:
                host.send(source, text)
                host.finished(source, text)
            mention = next(row['mention'] for row in candidates(host, before) if row['sessionId'] == source)
            snapshot(host, before, mention, [keep, old, old_reply], [first, final])
            _, first_id = fixture['edit'](host, source, first)
            host.finished(source, first)
            # Baseline: routing the UI and native history alone leaves @ reading the old physical journal.
            control = host.create()
            snapshot(host, control, mention, [keep, old, old_reply], [first, first_reply])
            print('CONTROL the unadapted reference resolver read the old B using the pre-edit mention', flush=True)
        wrapper.write_text(adapted_cli)
        with host.run():
            probe = host.create()
            result = snapshot(host, probe, mention, [keep, first, first_reply], [old, old_reply, final, first_id])
            assert result[0]['sessionId'] == source
            _, final_id = fixture['edit'](host, source, final)
            host.finished(source, final)
            target = host.create()
            result = snapshot(host, target, mention, [keep_reply, final, final_reply], [old, old_reply, first, first_reply, final_id])
            assert result[0]['sessionId'] == source
            rows = candidates(host, target)
            ids = [r['sessionId'] for r in rows]
            assert ids.count(source) == 1 and first_id not in ids and final_id not in ids
            assert next(r['mention'] for r in rows if r['sessionId'] == source) == mention
            # Route a native canonical mention explicitly naming a hidden run.
            # It must be refused during reference preparation, before the first model call.
            refused = host.create()
            payload = base64.urlsafe_b64encode(json.dumps(final_id).encode()).decode().rstrip('=')
            host.send(refused, '@[private](dsh-session:' + payload + ')')
            end = tools['wait'](lambda: next((e for e in host.events(refused) if e['type'] == 'turn/end'), None),
                                'refusal of hidden execution reference')
            assert end['data']['reason']['kind'] != 'completed' and not model.session_calls(refused)
            print('PASS both edits used the saved mention; autocomplete hid private IDs and an explicit private ID was refused')
        with host.run():
            result = snapshot(host, host.create(), mention, [keep, final, final_reply], [old, old_reply, first, first_reply, final_id])
            assert result[0]['sessionId'] == source
            # An excerpt accepted into a different chat before either edit stays that chat's historical evidence.
            assert tools['contains'](host.events(before), old_reply)
            assert not tools['contains'](host.events(before), final_reply)
            print('PASS stock native @ transport on adapted host: same ID and mention after restart, existing recipient snapshot preserved')
        assert not model.errors, model.errors


if __name__ == '__main__':
    main()
