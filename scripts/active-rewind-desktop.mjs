/** Drive only the disposable official Electron window prepared by active-rewind-test.py. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { port, root, items, measureSignals } = JSON.parse(readFileSync(0, 'utf8'))
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port)

async function waitFor(get, description) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const result = await get()
    if (result) return result
    await delay(25)
  }
  throw Error('Timed out waiting for ' + description)
}

try {
  const page = await waitFor(() => browser.contexts()[0]?.pages().find(p => p.url().startsWith('dsh-app://app/')), 'DSH Desktop')
  page.setDefaultTimeout(12000)
  await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 1500 }).catch(() => {})
  const samples = []
  for (const item of items) {
    const row = page.locator('[data-row-key="session:' + item.sessionId + '"]')
    for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
      if (await row.isVisible()) break
      await group.click()
    }
    await row.click()
    const chat = page.locator('[data-conversation-session="' + item.sessionId + '"]')
    const composer = chat.locator('[contenteditable=true][role=textbox]').last()
    await composer.fill(item.original)
    await composer.press('Enter')
    try {
      await waitFor(() => access(join(root, item.held + '.running')).then(() => true, () => false), 'the held model request')
    } catch (cause) {
      throw Error('The provider did not receive ' + item.kind + ': ' + (await chat.innerText()).slice(-1000), { cause })
    }
    if (item.heldParent) {
      await waitFor(() => access(join(root, item.heldParent + '.running')).then(() => true, () => false),
        'parent working alongside its worker')
    }
    if (item.kind === 'native-stop') {
      const stop = chat.getByRole('button', { name: /^(stop|cancel response|stop generating|stop response|停止|停止生成|中止生成|停止回复)$/i })
      try {
        await stop.click({ timeout: 3000 })
      } catch (cause) {
        const visible = await chat.getByRole('button').evaluateAll(els =>
          els.filter(el => el.getClientRects().length).map(el => el.getAttribute('aria-label') || el.title || el.innerText))
        throw Error('Missing native Stop control: ' + JSON.stringify(visible), { cause })
      }
      const draining = await waitFor(() => readFile(join(root, 'native-tool.draining'), 'utf8').catch(() => null), 'native tool abort')
      assert.deepEqual(JSON.parse(draining), { status: 'running', signalAborted: true, turnSignalAborted: true })
    }
    const action = chat.locator('[data-chat-flow-kind="user"]').filter({ hasText: item.original })
      .getByRole('button', { name: /^(Rewind|回溯)$/ })
    await page.evaluate(() => {
      window.activeRewindTiming = {}
      document.addEventListener('click', () => {
        window.activeRewindTiming.click = performance.now()
        window.activeRewindTiming.wall = performance.timeOrigin + window.activeRewindTiming.click
      }, { capture: true, once: true })
      function observeFocus(event) {
        if (!event.target.matches('.chat-rewind-editor textarea')) return
        window.activeRewindTiming.focus = performance.now()
        document.removeEventListener('focusin', observeFocus, true)
      }
      document.addEventListener('focusin', observeFocus, true)
    })
    try {
      await action.click()
    } catch (cause) {
      const diagnostic = await page.evaluate(async sessionId => {
        const transport = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
        const response = await transport('api/rewind/latest', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) })
        const { point } = await response.json()
        return point && { phase: point.phase, canInterrupt: point.canInterrupt,
          editable: point.editable, reasonCode: point.reasonCode, reason: point.reason }
      }, item.sessionId)
      throw Error('No usable Rewind on ' + item.kind + ': ' + JSON.stringify(diagnostic), { cause })
    }
    const field = chat.locator('.chat-rewind-editor textarea')
    assert.equal(await field.inputValue(), item.original)
    assert.equal(await field.evaluate(el => document.activeElement === el), true)
    const timing = await page.evaluate(() => window.activeRewindTiming)
    assert.ok(Number.isFinite(timing.focus - timing.click))
    await field.fill(item.corrected)
    if (item.kind === 'native-stop') {
      const began = await waitFor(() => readFile(join(root, 'begin-during-drain'), 'utf8').catch(() => null), 'rewind to begin')
      assert.deepEqual(JSON.parse(began), { status: 'running', released: false })
      await field.press('Escape')
      await field.waitFor({ state: 'hidden' })
      await writeFile(join(root, 'release-drain'), '')
      const preview = await waitFor(() => readFile(join(root, 'native-preview'), 'utf8').catch(() => null), 'the stop to drain')
      assert.equal(JSON.parse(preview).interrupted, false)
      // The action disappears while a hidden Esc intent is waiting. Its return
      // proves the renderer has consumed the reply before closing Desktop.
      await action.waitFor({ state: 'visible' })
      samples.push(timing.focus - timing.click)
      console.log('Native Stop aborted the rc.5 turn and tool. Rewind began during cleanup; Esc closed the editor; interrupted=false.')
      continue
    }
    if (item.kind === 'escape') {
      await field.press('Escape')
    } else {
      const editor = chat.locator('.chat-rewind-editor')
      try { await editor.getByRole('button', { name: /^(Send again|重新发送)$/ }).click() }
      catch (cause) {
        throw new Error('Cannot resend ' + item.kind + ': ' + await editor.innerText(), { cause })
      }
    }
    const expected = item.kind === 'escape' ? item.originalAnswer : item.correctedTask ? item.corrected : item.answer
    try {
      await chat.getByText(expected, { exact: true }).first().waitFor()
      if (item.correctedTask) {
        await waitFor(() => access(join(root, item.correctedTask + '.received')).then(() => true, () => false),
          'the original worker to receive the correction')
      }
    } catch (cause) {
      throw new Error('Rewind failed in ' + item.kind + ': ' + (await chat.innerText()).slice(-850), { cause })
    }
    if (item.correctedTask) {
      await waitFor(() => page.evaluate(async ({ sessionId, corrected }) => {
        const transport = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
        const r = await transport('api/rewind/latest', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }) })
        const { point } = await r.json()
        return point?.text === corrected && point.editable
      }, item), 'corrected parent/child work to settle')
    }
    const stopped = Number(await readFile(join(root, item.held + '.stopped'), 'utf8'))
    if (measureSignals) {
      const held = [item.held, item.heldParent].filter(Boolean)
      const ids = await Promise.all(held.map(key => readFile(join(root, key + '.running'), 'utf8')))
      const aborts = (await readFile(join(root, 'abort.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const signals = ids.map(id => aborts.find(([agent, at]) => agent === id && at >= timing.wall - 1)?.[1])
      assert.ok(signals.every(Number.isFinite), 'every held agent received an abort')
      const ready = (await readFile(join(root, 'ready.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      const finished = ready.find(([id, at]) => id === item.sessionId && at >= timing.wall - 1)
      assert.ok(finished, 'the host completed the rewind preview')
      console.log('%s: click to last held turn AbortSignal %s ms; to verified preview %s ms', item.kind,
        (Math.max(...signals) - timing.wall).toFixed(1), (finished[1] - timing.wall).toFixed(1))
    }
    samples.push(timing.focus - timing.click)
    console.log('%s: click to input %s ms; to provider disconnect %s ms', item.kind,
      (timing.focus - timing.click).toFixed(1), (stopped - timing.wall).toFixed(1))
  }
  samples.sort((a, b) => a - b)
  const p95 = samples[Math.ceil(0.95 * samples.length) - 1]
  console.log('desktop click to focused editor: n=%s, p95=%s ms', samples.length, p95.toFixed(1))
  assert.ok(p95 <= 100, 'click to focused editor exceeded 100 ms')
} finally {
  await browser.close()
}
