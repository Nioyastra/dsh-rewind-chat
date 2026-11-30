import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { entry, public: id, keep, old, oldAnswer, new: edited, answer, finalText, finalAnswer, cold, profile, stock = false, desktopPort, nextTurns = [], capture } = JSON.parse(readFileSync(0, 'utf8'))
const desktop = desktopPort ? await chromium.connectOverCDP('http://127.0.0.1:' + desktopPort) : null
const context = desktop?.contexts()[0] ?? await chromium.launchPersistentContext(profile, {
  locale: 'en-US', channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
})
async function verify() {
  let pages
  if (desktop) {
    let app
    for (let i = 0; i < 150 && !app; i++) {
      app = context.pages().find(page => page.url().startsWith('dsh-app://app/'))
      if (!app) await new Promise(done => setTimeout(done, 100))
    }
    assert.ok(app, 'Missing native Electron app window')
    pages = [app]
  } else pages = [await context.newPage(), await context.newPage()]
  for (const page of pages) page.setDefaultTimeout(10000)
  const row = page => page.locator('[data-row-key="session:' + id + '"]')
  const textInChat = (page, text) => page.getByText(text, { exact: true }).first()
  async function openHome(page) {
    if (!desktop) await page.goto(entry)
    await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 1200 }).catch(() => {})
  }
  async function verifyLatest(page, stage) {
    try { await textInChat(page, finalAnswer).waitFor() }
    catch (cause) {
      const info = await page.evaluate(() => ({
        current: localStorage.getItem('dsh.sessions.current'),
        visible: document.querySelector('[data-conversation-session]')?.innerText.slice(-1200),
        status: [...document.querySelectorAll('[role="alert"],[role="status"]')].map(el => el.innerText.slice(0,100)),
      }))
      throw new Error('Revision not shown during ' + stage + ': ' + JSON.stringify(info), { cause })
    }
    assert.ok(await textInChat(page, finalText).isVisible())
    assert.ok(await textInChat(page, keep).isVisible())
    for (const obsolete of [old, oldAnswer, edited, answer]) {
      assert.equal(await textInChat(page, obsolete).count(), 0)
    }
  }
  if (cold) {
    const page = pages[0]
    await openHome(page)
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.sessions.current')).sessionId), id)
    await verifyLatest(page, 'restart')
    if (stock) for (const turn of nextTurns.slice(0, desktop ? 1 : 2)) await textInChat(page, turn.answer).waitFor()
    console.log('PASS restarting the host restores the unmodified original selection to revision two')
    return
  }
  const errors = []
  const replacements = []
  for (const page of pages) {
    page.on('pageerror', error => errors.push(error.message))
    await openHome(page)
    for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
      if (await row(page).isVisible()) break
      await group.click()
    }
    await row(page).click()
    await textInChat(page, oldAnswer).waitFor()
    if (!stock) await page.waitForFunction(id => window.__rewindNativeProbe?.snapshot(id)?.generation === 0, id)
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) replacements.push(frame.url()) })
  }
  const saved = await pages[0].evaluate(() => localStorage.getItem('dsh.sessions.current'))
  assert.equal(JSON.parse(saved).sessionId, id)
  const draft = pages[0].locator('[contenteditable="true"][role="textbox"]').last()
  await draft.fill('Keep the native unsent draft')
  const primary = pages[0]
  const ownRow = primary.locator('[data-chat-flow-kind="user"]').filter({ hasText: old })
  const rewind = ownRow.locator('[data-clock="start"]').getByRole('button', { name: /^(Rewind|回溯)$/ })
  assert.equal(await primary.locator('[data-clock="end"] .chat-rewind-action').count(), 0)
  if (capture) {
    await rewind.waitFor()
    await ownRow.hover()
    await ownRow.screenshot({ path: capture })
  }
  try { await rewind.click() }
  catch (error) {
    const diagnostic = await primary.evaluate(async sessionId => {
      const call = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
      const response = await call('api/rewind/latest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({sessionId}) })
      const body = await response.json().catch(() => null)
      return {status: response.status, supported: body?.supported, point: body?.point?.reasonCode,
        failure: body?.error, actionNames: [...document.querySelectorAll('[data-clock="start"] button')].map(el => el.innerText || el.getAttribute('aria-label'))}
    }, id)
    throw new Error('The user row did not expose a usable Rewind button: '+JSON.stringify(diagnostic), {cause: error})
  }
  const form = primary.getByRole('form', { name: /^(Edit your last message|编辑最后一条消息)$/ })
  const field = form.getByRole('textbox')
  assert.equal(await field.inputValue(), old)
  await field.fill(edited)
  const committed = desktop ? null : primary.waitForResponse(response => response.url().endsWith('/api/rewind/commit'))
  await form.getByRole('button', { name: /^(Send again|重新发送)$/ }).click()
  if (committed) {
    const response = await committed
    assert.equal(response.status(), 200)
    const request = response.request().postDataJSON()
    assert.equal(request.sessionId, id)
    assert.equal(request.text, edited)
    assert.deepEqual(await response.json(), { sessionId: id, requestId: request.requestId, ...(stock ? { refreshHistory: true } : {}) })
  }
  if (!stock) {
    await Promise.all(pages.map(page => page.waitForFunction(id => window.__rewindNativeProbe.snapshot(id)?.generation === 1, id)))
    for (const page of pages) {
      const result = await page.evaluate(id => window.__rewindNativeProbe.snapshot(id), id)
      assert.ok(result.after < result.before && result.newProjection < result.oldProjection,
        'Expected shorter history and projection watermarks: ' + JSON.stringify(result))
    }
  }
  for (const page of pages) {
    await textInChat(page, edited).waitFor()
    try { await textInChat(page, answer).waitFor() }
    catch (error) {
      const info = await page.evaluate(() => document.querySelector('[data-conversation-content]')?.innerText.slice(0,800))
      throw new Error('Native chat is missing the corrected answer in disposable fixture: '+JSON.stringify(info), {cause: error})
    }
    assert.equal(await textInChat(page, old).count(), 0)
    assert.equal(await textInChat(page, oldAnswer).count(), 0)
    assert.ok(await textInChat(page, keep).isVisible())
    assert.ok(await row(page).isVisible())
    await page.getByRole('button', { name: /^(Rewind|回溯)$/ }).waitFor()
    assert.equal(await page.getByText('Submitted. Waiting for this chat to update.').count(), 0)
  }
  try { await draft.waitFor({ timeout: 5000 }) }
  catch (error) {
    const info = await primary.evaluate(() => ({
      composer: [...document.querySelectorAll('[data-composer-seat]')].map(el => el.innerText.slice(0,300)),
      inputs: [...document.querySelectorAll('[role="textbox"],[contenteditable]')].map(el => [el.getAttribute('role'), el.getAttribute('contenteditable'), el.getAttribute('aria-label')]),
      alerts: [...document.querySelectorAll('[role="alert"]')].map(el => el.innerText.slice(0,200)),
    }))
    throw new Error('Native composer did not return after resync: ' + JSON.stringify(info), { cause: error })
  }
  assert.equal(await draft.innerText(), 'Keep the native unsent draft')
  assert.deepEqual(errors, [])
  assert.deepEqual(replacements, [])
  console.log('PASS replacement, native draft and navigation in %s', desktop ? 'stock Electron' : 'both open windows')
  await primary.getByRole('button', { name: /^(Rewind|回溯)$/ }).click()
  assert.equal(await field.inputValue(), edited)
  await field.fill(finalText)
  await form.getByRole('button', { name: /^(Send again|重新发送)$/ }).click()
  await Promise.all(pages.map(page => verifyLatest(page, 'second edit')))
  await pages.at(-1).reload()
  await verifyLatest(pages.at(-1), 'reload')
  assert.equal(await pages.at(-1).evaluate(() => JSON.parse(localStorage.getItem('dsh.sessions.current')).sessionId), id)
  if (stock) {
    for (const [index, page] of pages.entries()) {
      const incoming = nextTurns[index]
      const input = page.locator('[contenteditable="true"][role="textbox"]').last()
      await input.fill(incoming.text)
      await input.press('Enter')
      for (const visible of pages) await textInChat(visible, incoming.answer).waitFor()
    }
    console.log('PASS ordinary native submission after two edits from each open window')
  }
  assert.deepEqual(errors, [])
  console.log('PASS reloading the saved public chat after two edits opens only its current revision')
}

try {
  await verify()
} finally {
  if (desktop) await desktop.close()
  else await context.close()
}
