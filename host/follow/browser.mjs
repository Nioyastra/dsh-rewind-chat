import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { entry, public: id, keep, old, oldAnswer, new: edited, answer, finalText, finalAnswer, cold, profile } = JSON.parse(readFileSync(0, 'utf8'))
const context = await chromium.launchPersistentContext(profile, {
  locale: 'en-US', channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
})
async function verify() {
  const pages = [await context.newPage(), await context.newPage()]
  const row = page => page.locator('[data-row-key="session:' + id + '"]')
  const textInChat = (page, text) => page.getByText(text, { exact: true }).first()
  async function openHome(page) {
    await page.goto(entry)
    await page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 1200 }).catch(() => {})
  }
  async function verifyLatest(page) {
    await textInChat(page, finalAnswer).waitFor()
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
    await verifyLatest(page)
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
    await page.waitForFunction(id => window.__rewindNativeProbe?.snapshot(id)?.generation === 0, id)
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) replacements.push(frame.url()) })
  }
  const saved = await pages[0].evaluate(() => localStorage.getItem('dsh.sessions.current'))
  assert.equal(JSON.parse(saved).sessionId, id)
  const draft = pages[0].locator('[contenteditable="true"][role="textbox"]').last()
  await draft.fill('Keep the native unsent draft')
  const primary = pages[0]
  await primary.getByRole('button', { name: 'Rewind', exact: true }).click()
  const form = primary.getByRole('form', { name: 'Edit your last message' })
  const field = form.getByRole('textbox')
  assert.equal(await field.inputValue(), old)
  await field.fill(edited)
  const committed = primary.waitForResponse(response => response.url().endsWith('/api/rewind/commit'))
  await form.getByRole('button', { name: 'Send again' }).click()
  const response = await committed
  assert.equal(response.status(), 200)
  const request = response.request().postDataJSON()
  assert.equal(request.sessionId, id)
  assert.equal(request.text, edited)
  assert.deepEqual(await response.json(), { sessionId: id, requestId: request.requestId })
  await Promise.all(pages.map(page => page.waitForFunction(id => window.__rewindNativeProbe.snapshot(id)?.generation === 1, id)))
  const results = await Promise.all(pages.map(page => page.evaluate(id => window.__rewindNativeProbe.snapshot(id), id)))
  for (const [i, page] of pages.entries()) {
    assert.equal(results[i].generation, 1)
    assert.ok(results[i].after < results[i].before, 'Expected a genuinely shorter journal: ' + JSON.stringify(results[i]))
    assert.ok(Number.isInteger(results[i].newProjection) && results[i].newProjection < results[i].oldProjection,
      'Expected a genuinely lower projection watermark: ' + JSON.stringify(results[i]))
    await textInChat(page, edited).waitFor()
    await textInChat(page, answer).waitFor()
    assert.equal(await textInChat(page, old).count(), 0)
    assert.equal(await textInChat(page, oldAnswer).count(), 0)
    assert.ok(await textInChat(page, keep).isVisible())
    assert.ok(await row(page).isVisible())
    await page.getByRole('button', { name: 'Rewind', exact: true }).waitFor()
    assert.equal(await page.getByText('Submitted. Waiting for this chat to update.').count(), 0)
  }
  assert.equal(await draft.innerText(), 'Keep the native unsent draft')
  assert.deepEqual(errors, [])
  assert.deepEqual(replacements, [])
  console.log('PASS two already-open native tabs replaced their shorter windows and followed fresh output:', JSON.stringify(results))
  await primary.getByRole('button', { name: 'Rewind', exact: true }).click()
  assert.equal(await field.inputValue(), edited)
  await field.fill(finalText)
  await form.getByRole('button', { name: 'Send again' }).click()
  await Promise.all(pages.map(verifyLatest))
  await pages[1].reload()
  await verifyLatest(pages[1])
  assert.equal(await pages[1].evaluate(() => JSON.parse(localStorage.getItem('dsh.sessions.current')).sessionId), id)
  assert.deepEqual(errors, [])
  console.log('PASS reloading the saved public chat after two edits opens only its current revision')
}

try {
  await verify()
} finally {
  await context.close()
}
