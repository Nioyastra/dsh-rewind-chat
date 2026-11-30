// Isolated verification against the released compiled controller; never edits the app bundle.
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const helper = new URL('./generation-command.mjs', import.meta.url).href
registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (!url.endsWith('/@deepseek-ai/dsh-api-session-controller/lib/index.js')) return result
    if (JSON.parse(readFileSync(new URL('../package.json', url), 'utf8')).version !== '0.2.2-rc.5') {
      throw new Error('Unexpected DSH session-controller version')
    }
    let source = Buffer.from(result.source).toString()
    for (const name of ['prompt', 'updateQueue', 'cancel', 'selectModel', 'rename', 'fork']) {
      const extra = name === 'prompt' ? ', source' : ''
      const original = 'return this.commands.' + name + '(request' + extra + ');'
      if (source.split(original).length !== 2) throw new Error('Unexpected DSH command: ' + name)
      source = source.replace(original, 'return generationCommand(this.ctx, request, physical => this.commands.' +
        name + '(physical' + extra + '));')
    }
    return { ...result, source: 'import { generationCommand } from ' + JSON.stringify(helper) + ';\n' + source }
  },
})
