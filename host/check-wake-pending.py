"""Restart the real rc.5 host between durable admission and wake; check one provider turn."""
from pathlib import Path
import os
import signal
import runpy
import shlex
import tempfile
import uuid

repo = Path(__file__).resolve().parents[1]
tools = runpy.run_path(str(repo / 'scripts/live-test.py'))

probe = '''
import { installModelSelection } from '@deepseek-ai/dsh-agent'
export const inject = ['connection','agents','agentDefaultModel','agentPresets','sessionPersistence']
export function apply(ctx) {
  ctx.connection.fetch.register({path:'/api/wake-test', methods:['POST'],requestBody:'buffered', async fetch(req) {
    try {
      const {id,message,action} = await req.json()
      let agent = ctx.agents.get(id)
      if (!agent) {
        const preset = await ctx.agentPresets.resolve((await ctx.sessionPersistence.stat(id)).header.agentPreset)
        const handle = await ctx.agents.resume({resumeSessionId:id,agentOptions:ctx.agentDefaultModel.currentSelection(),
          setup: async agentCtx => { installModelSelection(agentCtx); await ctx.agentPresets.mount(agentCtx,preset.id) }})
        agent = handle.agent
      }
      if (action === 'park') {
        agent.send(message,'next-turn',false)
        await ctx.sessionPersistence.flush()
      }
      const pending = agent.inbox.nextTurn.map(m => m.id)
      const woke = action === 'wake' && agent.wakePending(message.id)
      return Response.json({pending,woke, ...(action === 'park' && {pid:process.pid})})
    } catch(error) {return Response.json({error:error.message}, {status:500})}
  }})
}
'''


def main():
    model = tools['Model']()
    with tempfile.TemporaryDirectory(prefix='dsh-pending-wake-') as directory, model.serve() as url:
        host = tools['Harness'](Path(directory), url)
        host.prepare()
        resources = Path(host.dsh).resolve().parents[3]
        electron = resources.parent / 'MacOS' / 'DeepSeek Harness'
        cli = resources / 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
        if not electron.is_file() or not (resources / 'app.asar').is_file():
            raise RuntimeError('This test requires the packaged macOS DSH rc.5 executable')
        wrapper = host.root / 'dsh-wake-probe'
        argv = [str(electron), '--expose-internals', '--import', str(repo / 'host/register-wake-rc5.mjs'), str(cli)]
        wrapper.write_text('#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ' + shlex.join(argv) + ' "$@"\n')
        wrapper.chmod(0o700)
        host.dsh = str(wrapper)
        (host.plugin.parent / 'lib/index.js').write_text(probe)
        prompt, _ = model.add('wake-after-restart')
        message = {'role':'user', 'id':str(uuid.uuid4()), 'content':[{'type':'text', 'text':prompt}],
                   'source':{'kind':'user', 'rpcId':str(uuid.uuid4())}}
        with host.run():
            sid = host.create()
            params = {'id':sid, 'message':message}
            parked = host.post('wake-test', {**params, 'action':'park'})
            assert parked['pending'] == [message['id']] and not parked['woke']
            assert not model.session_calls(sid)
            # Only the disposable host serving our authenticated probe is stopped.
            os.kill(parked['pid'], signal.SIGKILL)
        with host.run():
            resumed = host.post('wake-test', {**params, 'action':'observe'})
            assert resumed == {'pending':[message['id']], 'woke':False}, resumed
            assert host.post('wake-test', {**params, 'action':'wake'})['woke']
            host.finished(sid, prompt)
            assert host.post('wake-test', {**params, 'action':'wake'}) == {'pending':[], 'woke':False}
            events = host.events(sid)
            admissions = [m for e in events if e['type']=='agent/inbox/spliced' for m in e['data']['inserted']]
            assert [m['id'] for m in admissions].count(message['id']) == 1
            assert len(model.session_calls(sid)) == 1
            assert not model.errors, model.errors
            print('PASS durable native admission, restart, targeted wake, one queue insertion and exactly one provider turn')


if __name__ == '__main__':
    main()
