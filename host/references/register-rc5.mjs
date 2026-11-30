// Isolated preload mirroring session-reference.patch against the pinned installed runtime.
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const adapter = new URL('./generation-references.mjs', import.meta.url).href
function once(source, pattern, replacement) {
  if ([...source.matchAll(new RegExp(pattern.source, 'g'))].length !== 1) {
    throw new Error('Unexpected layout of the DSH rc.5 reference resolver')
  }
  return source.replace(pattern, replacement)
}
registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith('/@deepseek-ai/dsh-session-reference/lib/index.js')) return result
    if (JSON.parse(readFileSync(new URL('../package.json', url))).version !== '0.2.2-rc.5') {
      throw new Error('Reference adapter expects DSH 0.2.2-rc.5')
    }
    let source = Buffer.from(result.source).toString()
    source = once(source, /const records = \(await settleWithCancellation\(this.ctx.sessionQuery.listSessions\(signal\).*?\n[\s\S]*?return this.projectedLabels\(records\).filter\(/,
      'const labelled = await referenceCandidates(this.ctx, agent.id, () => settleWithCancellation(this.ctx.sessionQuery.listSessions(signal), signal), records => this.projectedLabels(records));\nreturn labelled.filter(')
    source = once(source, /Promise\.all\(inputs.map\(async \(input\) => \(\{\s*input,\s*snapshot: await this.ctx.sessionQuery.readSurface\(input.sessionId\)\s*\}\)\)\)/,
      'referenceSnapshots(this.ctx, agent.id, inputs, signal)')
    return { ...result, source: 'import { referenceCandidates, referenceSnapshots } from ' + JSON.stringify(adapter) + ';\n' + source }
  },
})
