// Isolated test preload for the installed, compiled rc.5 controller.
// Mirrors session-controller.patch in memory. No installed files are written.
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const pkg = '/@deepseek-ai/dsh-api-session-controller/lib/index.js'
const helper = new URL('./generation-reads.mjs', import.meta.url).href

function once(source, matcher, replacement) {
  if ([...source.matchAll(new RegExp(matcher.source, 'g'))].length !== 1) {
    throw new Error('Unexpected DSH rc.5 output while applying generation view: ' + matcher)
  }
  return source.replace(matcher, replacement)
}

registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith(pkg)) return result
    const version = JSON.parse(readFileSync(new URL('../package.json', url), 'utf8')).version
    if (version !== '0.2.2-rc.5') throw new Error('The isolated controller preload expects DSH 0.2.2-rc.5')
    let js = Buffer.from(result.source).toString('utf8')
    js = once(js, /async list\(_request, signal\) \{[\s\S]*?\n\t\t\}/,
      'async list(_request, signal) { return nativeList(this.ctx, () => this.listState.list(signal)); }')
    js = once(js, /async search\(request, signal\) \{[\s\S]*?\n\t\t\}/,
      'async search(request, signal) { return nativeSearch(this.ctx, visible => this.listState.search(request.query, signal, visible)); }')
    js = once(js, /async search\(query, signal\) \{/, 'async search(query, signal, filterRecords = records => records) {')
    js = once(js, /const visible = await provider\.listSessions\(signal\);/, 'const visible = filterRecords(await provider.listSessions(signal));')
    const old = 'return this.historyController.events(request, signal);'
    if (js.split(old).length !== 3) throw new Error('Unexpected DSH rc.5 history entrypoints')
    js = js.replaceAll(old, 'return nativeEvents(this.ctx, request, physical => this.historyController.events(physical, signal), signal);')
    return { ...result, source: `import { nativeList, nativeSearch, nativeEvents } from ${JSON.stringify(helper)};\n${js}` }
  },
})
