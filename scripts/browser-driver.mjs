// Test-only optional dependency. npm install --no-save --package-lock=false playwright
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { entry, source, active, first, original, replacement } = JSON.parse(readFileSync(0, 'utf8'))
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
try {
  const page = await browser.newPage({ locale: 'en-US' })
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.goto(entry)
  const notice = page.getByRole('button', { name: 'Continue', exact: true })
  await notice.click({ timeout: 4000 }).catch(() => {})
  const sidebarRow = page.locator('[data-row-key="session:' + source + '"]')
  for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
    if (await sidebarRow.isVisible()) break
    await group.click()
  }
  await sidebarRow.click()
  const editor = page.locator('[contenteditable="true"][role="textbox"]').last()
  await editor.fill('Unsent text in the original composer')
  const turnButton = page.getByRole('button', { name: 'Rewind before this turn', exact: true })
  await turnButton.nth(0).focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Rewind conversation', exact: true })
  const select = dialog.getByRole('combobox', { name: 'Your message' })
  assert.match(await select.locator('option:checked').innerText(), new RegExp(first))
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.ok(await turnButton.nth(0).evaluate(el => document.activeElement === el))

  const headerAction = page.getByRole('button', { name: 'Rewind conversation', exact: true })
  const listPath = '**/api/rewind/list'
  await page.route(listPath, route => route.fulfill({ json: { points: [{
    turn: 2, turnId: 'attachment', text: '', rewindable: true, editable: false,
    editReasonCode: 'multipartPrompt', editReason: 'Fixture fallback',
  }] } }))
  await headerAction.click()
  await select.waitFor()
  assert.ok(await dialog.getByRole('button', { name: 'Rewind only' }).isEnabled())
  assert.ok(await dialog.getByRole('button', { name: 'Edit', exact: true }).isDisabled())
  assert.ok(await dialog.getByText('This message contains attachments or multiple parts.', { exact: false }).isVisible())
  await page.keyboard.press('Escape')
  await page.unroute(listPath)
  await page.route(listPath, route => route.fulfill({ json: { points: [
    { turn: 1, turnId: 'multiple', text: first, editable: false, rewindable: true, editReasonCode: 'multipleInputs' },
    { turn: 2, turnId: 'unclear', text: original, editable: false, rewindable: false, reasonCode: 'noBoundary' },
    { turn: 3, turnId: 'active', text: 'Pending', editable: false, rewindable: false,
      reasonCode: 'activeTurn', editReasonCode: 'multipleInputs' },
  ] } }))
  await headerAction.click()
  await select.waitFor()
  assert.ok(await dialog.getByText('This turn contains several messages', { exact: false }).isVisible())
  await select.selectOption('unclear')
  assert.ok(await dialog.getByText('DSH could not identify where', { exact: false }).isVisible())
  await select.selectOption('active')
  assert.ok(await dialog.getByText('Wait for this turn to finish.').isVisible())
  assert.ok(await dialog.getByRole('button', { name: 'Rewind only' }).isDisabled())
  await page.keyboard.press('Escape')
  await page.unroute(listPath)

  await page.route(listPath, route => route.fulfill({ status: 503, json: { error: 'Fixture offline' } }), { times: 1 })
  await headerAction.click()
  await dialog.getByRole('alert').waitFor()
  assert.equal(await dialog.getByRole('alert').innerText(), 'Fixture offline')
  await dialog.getByRole('button', { name: 'Retry' }).click()
  assert.match(await select.locator('option:checked').innerText(), new RegExp(original))
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  const archive = dialog.getByRole('checkbox', { name: 'Archive the original chat (recoverable)' })
  assert.ok(await archive.isChecked())
  let committed
  let originalRequestId
  await page.route('**/api/rewind/branch', async route => {
    originalRequestId = route.request().postDataJSON().requestId
    assert.match(originalRequestId, uuidV4)
    const accepted = await route.fetch()
    assert.ok(accepted.ok(), await accepted.text())
    committed = (await accepted.json()).sessionId
    await route.fulfill({ status: 503, json: { error: 'Fixture lost the success response' } })
  }, { times: 1 })
  await dialog.getByRole('button', { name: 'Edit', exact: true }).click()
  await dialog.getByText('Fixture lost the success response').waitFor()
  await archive.uncheck()
  const editResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rewind/branch')
  await dialog.getByRole('button', { name: 'Edit', exact: true }).click()
  const received = await editResponse
  assert.equal(received.request().postDataJSON().requestId, originalRequestId)
  const { sessionId: branch } = await received.json()
  assert.equal(branch, committed)
  assert.ok(branch && source !== branch)
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(text => Array.from(document.querySelectorAll('[contenteditable="true"]'))
    .some(el => el.innerText === text), original)
  await editor.fill(replacement)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await page.getByText(replacement, { exact: true }).first().waitFor()
  const existingDraft = 'My work in the already-created branch'
  await editor.fill(existingDraft)
  await sidebarRow.click()
  await turnButton.nth(1).click()
  await select.waitFor()
  // An idempotent retry can find a child in which the user has already typed.
  let recoveries = 0
  await page.route('**/api/rewind/branch', route => {
    recoveries++
    return route.fulfill({ json: { sessionId: branch } })
  })
  await dialog.getByRole('button', { name: 'Edit', exact: true }).click()
  await dialog.getByRole('alert').waitFor()
  assert.match(await dialog.getByRole('alert').innerText(), /already has a draft/)
  assert.ok(await sidebarRow.isVisible())
  await archive.uncheck()
  await dialog.getByRole('button', { name: 'Open created branch' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(text => document.querySelector('[contenteditable="true"][role="textbox"]')?.innerText === text, existingDraft)
  assert.equal(recoveries, 1)
  await page.unroute('**/api/rewind/branch')


  await sidebarRow.click()
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[contenteditable="true"]'))
    .some(el => el.innerText === 'Unsent text in the original composer'))
  await turnButton.nth(1).click()
  await select.waitFor()
  await page.setViewportSize({ width: 360, height: 640 })
  assert.ok(await archive.isChecked())
  const box = await dialog.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 640)
  await page.evaluate(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true }))
  const rewindResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rewind/branch')
  await dialog.getByRole('button', { name: 'Rewind only' }).click()
  const rewind = await rewindResponse
  assert.match(rewind.request().postDataJSON().requestId, uuidV4)
  assert.notEqual(rewind.request().postDataJSON().requestId, originalRequestId)
  const rewound = await rewind.json()
  assert.ok(rewound.sessionId && rewound.sessionId !== branch && rewound.sessionId !== source)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await editor.innerText()).trim(), '')
  await page.getByText('Original chat archived.', { exact: false }).waitFor()
  await page.setViewportSize({ width: 1280, height: 800 })
  await sidebarRow.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'All conversations (show archived)', exact: true }).click()
  await sidebarRow.waitFor()
  assert.match(await sidebarRow.getAttribute('aria-description'), /archived/i)
  await sidebarRow.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Unarchive session' }).click()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Hide archived', exact: true }).click()
  await sidebarRow.click()
  await page.waitForFunction(text => document.querySelector('[contenteditable="true"][role="textbox"]')?.innerText === text,
    'Unsent text in the original composer')

  // The host identifies a managed worktree even if its creation lies beyond the rewind.
  await turnButton.nth(1).click()
  await page.route('**/api/rewind/branch', async route => {
    const response = await route.fetch()
    const child = await response.json()
    await route.fulfill({ json: { ...child, archiveSkipped: 'managed-worktree' } })
  }, { times: 1 })
  await dialog.getByRole('button', { name: 'Rewind only' }).click()
  await page.getByText('The original chat uses a DSH-managed worktree', { exact: false }).waitFor()
  assert.ok(await sidebarRow.isVisible())

  await sidebarRow.click()
  await turnButton.nth(1).click()
  await page.route('**/api/rewind/branch', async route => {
    const response = await route.fetch()
    const child = await response.json()
    await route.fulfill({ json: { ...child, warning: 'workspace-attach-failed' } })
  }, { times: 1 })
  await dialog.getByRole('button', { name: 'Rewind only' }).click()
  await page.getByText('This branch opened, but DSH could not add it', { exact: false }).waitFor()
  assert.ok(await sidebarRow.isVisible())

  // The real DSH host rejects archiving a running original. It finishes after the driver returns.
  const activeRow = page.locator('[data-row-key="session:' + active + '"]')
  await activeRow.click()
  await turnButton.first().click()
  await dialog.getByRole('button', { name: 'Rewind only' }).click()
  await page.getByText('The original chat still has work in progress.', { exact: false }).waitFor()
  assert.ok(await activeRow.isVisible())
  assert.deepEqual(errors, [])
  process.stdout.write(JSON.stringify({ branch }))
} finally {
  await browser.close()
}
