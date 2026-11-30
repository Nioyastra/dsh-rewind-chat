"""Exercise rewind with the same native child transcript already visible in another window."""
import argparse
import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

from desktop_host import desktop

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--desktop', action='store_true', help='Drive the installed macOS DSH application in an isolated profile.')
args = parser.parse_args()


def drive(payload):
    result = subprocess.run(['node', str(Path(__file__).with_name('stock-child-ui.mjs'))],
                            input=json.dumps(payload), text=True, capture_output=True)
    if result.returncode:
        diagnostic = result.stdout + result.stderr
        if 'entry' in payload:
            diagnostic = diagnostic.replace(payload['entry'], '<disposable host>')
        raise RuntimeError(diagnostic)
    print(result.stdout, end='', flush=True)


child = runpy.run_path(str(Path(__file__).with_name('stock-child-rewind-test.py')))
helpers = child['helpers']
class DesktopModel(helpers['Model']):
    def answer(self, body):
        # Electron can append a workspace notice after the edited prompt. Only
        # the post-edit question needs that override; native tool results keep
        # using the fixture's normal acknowledgement.
        if getattr(self, 'amendments', None):
            for msg in reversed(body['messages']):
                for part in msg['content']:
                    if msg['role'] == 'user' and part.get('type') == 'text' and part['text'] in self.amendments:
                        return self.replies[part['text']]
                if msg['role'] == 'assistant':
                    break
        return super().answer(body)


model = DesktopModel() if args.desktop else helpers['Model']()

with tempfile.TemporaryDirectory(prefix='dsh-rewind-open-child-ui-') as directory, model.serve() as url:
    host = helpers['Harness'](Path(directory), url)
    host.prepare()
    with host.run():
        cases = []
        scenarios = [('reused', False)] if args.desktop else [
            ('reused', False), ('born', False), ('reused', True), ('born', True)]
        for case, isolated_profiles in scenarios:
            parent = host.create()
            a_task, a_report = model.add('prior-task')
            a = child['spawn'](model, a_task) if case == 'reused' else model.add('prior-question')[0]
            host.send(parent, a)
            host.finished(parent, a)
            if case == 'reused':
                host.finished(parent, a_report)
            b_task, b_report = model.add('withdrawn-task')
            b = child['tell'](model, b_task) if case == 'reused' else child['spawn'](model, b_task)
            host.send(parent, b)
            host.finished(parent, b)
            host.finished(parent, b_report)
            worker = child['worker_id'](model, parent, b_task)
            amended, answer = model.add('corrected')
            cases.append(dict(case=case, isolatedProfiles=isolated_profiles, parent=parent, worker=worker, aReport=a_report,
                              bTask=b_task, bReport=b_report, amended=amended, answer=answer))
        entry = re.search(r'http://127\.0\.0\.1:\d+/\?token=[\w-]+', (host.root / 'host.log').read_text())[0]
        if not args.desktop:
            drive(dict(entry=entry, cases=cases))
    if args.desktop:
        model.amendments = {case['amended'] for case in cases}
        with desktop(host) as native:
            drive(dict(desktopPort=native['port'], cases=cases))
    assert not model.errors, model.errors
