// Installed only as a Node preload within a disposable native-host test process.
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const helper = new URL('./native-follow.mjs', import.meta.url).href
registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith('/@deepseek-ai/dsh-api-session-controller/lib/index.js')) return result
    const version = JSON.parse(readFileSync(new URL('../package.json', url), 'utf8')).version
    if (version !== '0.2.2-rc.5') throw new Error('The follow fixture requires rc.5')
    const old = 'return this.webController.follow(request, signal);'
    const js = Buffer.from(result.source).toString('utf8')
    if (js.split(old).length !== 2) throw new Error('Unrecognized DSH follow method')
    const body = 'return nativeFollow(this.ctx, request, signal, p => this.webController.follow(p, signal));'
    return { ...result, source: `import { nativeFollow } from ${JSON.stringify(helper)};\n${js.replace(old, body)}` }
  },
})
