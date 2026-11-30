// Test-only loader for the released macOS bundle, mirroring agent-wake-pending.patch in memory.
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith('/@deepseek-ai/dsh-agent-loop/lib/index.js')) return result
    const version = JSON.parse(readFileSync(new URL('../package.json', url), 'utf8')).version
    if (version !== '0.2.2-rc.5') throw new Error('The agent wake experiment expects DSH 0.2.2-rc.5')
    const source = Buffer.from(result.source).toString('utf8')
    const anchor = 'followup(input) {\n\t\tthis.send(input, "next-turn", true);'
    if (source.split(anchor).length !== 2) throw new Error('Unrecognized DSH agent driver')
    return { ...result, source: source.replace(anchor, `wakePending(messageId) {
      if (this.lifetimeSignal.aborted || !this.inbox.nextTurn.some(message => message.id === messageId)) return false;
      this.wakeDriver(this.phase.kind !== 'idle' && this.phase.abort.signal.aborted);
      return true;
    }\n\t${anchor}`) }
  },
})
