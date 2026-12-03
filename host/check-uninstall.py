"""Check native list/history after removing the generation owner from a disposable rc.5 profile."""
from pathlib import Path
import runpy
import tempfile

repo = Path(__file__).resolve().parents[1]
fixture = runpy.run_path(str(repo / 'scripts/generation-host-test.py'))
views = runpy.run_path(str(repo / 'host/views/live-test.py'))
tools = fixture['tools']


def main():
    model = tools['Model']()
    with tempfile.TemporaryDirectory(prefix='dsh-generation-remove-') as root, model.serve() as url:
        host = tools['Harness'](Path(root), url)
        host.prepare()
        fixture['install_lab'](host)
        stock_cli = host.dsh
        views['patched_host'](host)
        with host.run():
            public = host.create()
            kept, _ = model.add('kept')
            removed, _ = model.add('original')
            corrected, _ = model.add('corrected')
            host.send(public, kept)
            host.finished(public, kept)
            host.send(public, removed)
            host.finished(public, removed)
            _, physical = fixture['edit'](host, public, corrected)
            tools['wait'](lambda: any(tools['contains'](request, corrected) for request in model.session_calls(physical)),
                          'corrected prompt reaching native provider')
            listed = [row['sessionId'] for row in host.remote('session/list', {'_request': {}})['items']]
            assert listed.count(public) == 1 and physical not in listed
            shown = host.events(public)
            assert tools['contains'](shown, corrected) and not tools['contains'](shown, removed)
            removal = host.remote('pluginManager/removeBundle', {'name': host.package_name})
            assert 'fail' not in str(removal).lower(), removal
        host.dsh = stock_cli
        with host.run():
            ids = [row['sessionId'] for row in host.remote('session/list', {'_request': {}})['items']]
            assert ids.count(public) == 1 and ids.count(physical) == 1, ids
            before, after = host.events(public), host.events(physical)
            assert tools['contains'](before, removed) and not tools['contains'](before, corrected)
            assert tools['contains'](after, corrected) and not tools['contains'](after, removed)
            try:
                host.post('rewind-lab/resolve', {'sessionId': public})
            except RuntimeError as error:
                assert 'HTTP 404' in str(error), error
            else:
                raise AssertionError('The removed host fixture was still active')
            print('PASS unmodified DSH after uninstall has two native rows: original ID resolves original history; second ID resolves corrected history')


if __name__ == '__main__':
    main()
