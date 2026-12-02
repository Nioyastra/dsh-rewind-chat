// Optional integration test. A regular DSH host supplies every slot and the entire chat projection.
// The positive-path adapter fixture reads real events; its commit intentionally never changes history.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { latestSubmission } from '../lib/latest.js'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { entry, source, active, original, answer, held } = JSON.parse(readFileSync(0, 'utf8'))
const origin = new URL(entry).origin
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
try {
  const errors = []
  const page = await browser.newPage({ locale: 'en-US' })
  page.setDefaultTimeout(6500)
  page.on('pageerror', err => errors.push(err.message))
  async function rpc(method, request) {
    const response = await page.request.post(origin + '/api/' + method, {
      data: { type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } },
      headers: { Origin: origin },
    })
    assert.ok(response.ok())
    const { result } = await response.json()
    assert.ok(result.ok, JSON.stringify(result))
    return result.value
  }
  async function latest(sessionId) {
    const records = await rpc('session/events', { address: { kind: 'session', sessionId }, maxMessages: 100 })
    return latestSubmission(records.records.filter(row => row.type === 'event').map(row => row.event))
  }
  const action = page.getByRole('button', { name: 'Rewind', exact: true })
  const form = page.getByRole('form', { name: 'Edit your last message' })
  const field = form.getByRole('textbox')
  const submit = form.getByRole('button', { name: 'Send again' })
  const draft = page.locator('[contenteditable="true"][role="textbox"]').last()
  const row = id => page.locator('[data-row-key="session:' + id + '"]')
  const commits = []
  // Exercise a host without the capability even when the package also
  // supports this stock release. Real successful stock commits run separately.
  await page.route('**/api/rewind/latest', route => route.fulfill({ json: { supported: false, point: null } }))
  await page.goto(entry)
  await page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 2000 }).catch(() => {})
  await page.locator('[data-row-key^="workspace:"]').first().waitFor()
  for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
    if (await row(source).isVisible()) break
    await group.click()
  }
  await row(source).click()
  await page.getByText(answer, { exact: true }).first().waitFor()
  assert.equal(await action.count(), 0)
  console.log('PASS unsupported-host control exposes no rewind action')
  await page.unroute('**/api/rewind/latest')
  let mismatch = false
  let blocked = false
  let mixed = false
  const blockedChild = { id: 'child-fixture', name: 'planner/worker' }
  let failRefresh = false
  await page.route('**/api/rewind/latest', async route => {
    const { sessionId } = route.request().postDataJSON()
    if (failRefresh && sessionId === source)
      return route.fulfill({ status: 503, json: { error: 'Fixture refresh is offline' } })
    const point = await latest(sessionId)
    if (mismatch && sessionId === source) point.turnId = 'different-occurrence-with-identical-text'
    if (blocked && sessionId === source) Object.assign(point, { editable: false, reasonCode: 'stock-child-history' })
    if (mixed && sessionId === source) Object.assign(point, { canDraft: true, canInterrupt: false, blockedChild })
    await route.fulfill({ json: { supported: true, point } })
  })
  const replacement = 'Revised prompt\nwith a second line'
  await page.route('**/api/rewind/commit', async route => {
    const payload = route.request().postDataJSON()
    commits.push(payload)
    switch (commits.length) {
      case 1: return route.fulfill({ status: 503, json: { error: 'Fixture connection lost' } })
      case 2: return route.fulfill({ json: { sessionId: active, requestId: payload.requestId } })
      case 3: return route.fulfill({ json: { sessionId: source, requestId: randomUUID() } })
      default: return route.fulfill({ json: { sessionId: source, requestId: payload.requestId } })
    }
  })
  await row(active).click()
  await action.waitFor()
  assert.equal(await action.locator('xpath=ancestor::*[@data-clock="end"]').count(), 0)
  await action.click()
  assert.equal(await field.inputValue(), held)
  await page.keyboard.press('Escape')
  await form.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.classList.contains('chat-rewind-action'))
  await action.click()
  const privateDraft = 'Private edit for the active session'
  await field.fill(privateDraft)
  mismatch = true
  const mismatchedLookup = page.waitForResponse(r => r.url().endsWith('/api/rewind/latest') &&
    r.request().postDataJSON().sessionId === source)
  await row(source).click()
  await mismatchedLookup
  await form.waitFor({ state: 'hidden' })
  assert.equal(await action.count(), 0, 'Text equality alone cannot identify a target')
  assert.equal(commits.length, 0)
  mismatch = false
  await row(active).click()
  await action.waitFor()
  await row(source).click()
  await action.waitFor()
  assert.equal(await action.count(), 1)
  assert.equal(await page.locator('[data-turn-tail]').first().getByRole('button', { name: 'Rewind' }).count(), 0)
  const position = await action.evaluate(button => {
    const line = button.closest('[data-clock="start"]')
    if (!line?.closest('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')) return null
    const rect = element => element.getBoundingClientRect()
    const others = Array.from(line.querySelectorAll('button')).filter(item => item !== button)
    return { gap: rect(line).right - rect(button).right,
      afterActions: others.every(item => rect(item).right <= rect(button).left + 1),
      sameRow: others.every(item => Math.abs(rect(item).top + rect(item).height / 2 - rect(button).top - rect(button).height / 2) <= 1) }
  })
  assert.ok(position && position.afterActions && position.sameRow && Math.abs(position.gap) <= 1, JSON.stringify(position))
  assert.equal(await page.getByRole('dialog').count(), 0)
  await draft.fill('Unsent draft stays in the native composer.')
  await action.focus()
  await page.keyboard.press('Enter')
  assert.equal(await field.inputValue(), original)
  assert.ok(await field.evaluate(el => document.activeElement === el))
  await field.fill('Discarded edit')
  await page.keyboard.press('Escape')
  await form.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.classList.contains('chat-rewind-action'))
  assert.equal(await draft.innerText(), 'Unsent draft stays in the native composer.')
  assert.equal(commits.length, 0)
  await action.click()
  assert.equal(await field.inputValue(), original)
  await field.fill(' ')
  assert.ok(await submit.isDisabled())
  await field.fill('Revised prompt')
  await field.press('End')
  await field.press('Enter')
  await field.pressSequentially('with a second line')
  assert.equal(await field.inputValue(), replacement)
  assert.equal(commits.length, 0)
  await page.evaluate(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true }))
  await submit.click()
  await form.getByRole('alert').filter({ hasText: 'Fixture connection lost' }).waitFor()
  assert.equal(await field.inputValue(), replacement)
  await submit.click()
  await form.getByText('The host could not confirm this edit.').waitFor()
  const third = page.waitForResponse(r => r.url().endsWith('/api/rewind/commit'))
  await submit.click()
  await third
  await submit.click()
  await form.waitFor({ state: 'hidden' })
  // Acknowledgment without a projection update keeps the waiting state observable.
  assert.equal(await page.locator('[data-composer-seat] [role="status"]').count(), 0)
  assert.equal(await page.getByText('Submitted. Waiting for this chat to update.').count(), 0)
  assert.equal(await action.count(), 0)
  assert.equal(await draft.innerText(), 'Unsent draft stays in the native composer.')
  assert.ok(await page.getByText(answer, { exact: true }).first().isVisible())
  assert.equal(await page.getByText(replacement, { exact: true }).count(), 0)
  assert.equal(commits.length, 4)
  assert.ok(commits.every(c => JSON.stringify(c) === JSON.stringify(commits[0])))
  const { turnId, revision } = await latest(source)
  assert.deepEqual(commits[0], { sessionId: source, turnId, revision, requestId: commits[0].requestId, text: replacement })
  assert.match(commits[0].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  console.log('PASS fixture latest-only native right alignment (%d px), Escape, draft, retry, same-ID and receipt checks', position.gap)

  failRefresh = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const refreshError = page.getByRole('alert').filter({ hasText: 'Your edit was saved, but this chat could not refresh.' })
  await refreshError.waitFor()
  const aligned = await refreshError.evaluate(alert => {
    const notice = alert.closest('.chat-rewind-refresh').getBoundingClientRect()
    const composer = alert.closest('[data-composer-seat]').querySelector('[data-composer-card]').getBoundingClientRect()
    return Math.abs(notice.left - composer.left) <= 1 && Math.abs(notice.right - composer.right) <= 1 && notice.bottom <= composer.top
  })
  assert.ok(aligned, 'Refresh errors belong immediately above the native composer')
  failRefresh = false
  const refreshed = page.waitForResponse(r => r.url().endsWith('/api/rewind/latest') && r.ok())
  await page.getByRole('button', { name: 'Retry refresh' }).click()
  await refreshed
  await refreshError.waitFor({ state: 'hidden' })
  assert.equal(commits.length, 4, 'Retry refresh must not resubmit the saved message')
  assert.equal(await draft.innerText(), 'Unsent draft stays in the native composer.')
  console.log('PASS quiet acceptance and aligned refresh failure with read-only retry')

  await row(active).click()
  await action.click()
  assert.equal(await field.inputValue(), privateDraft)
  const queued = 'Queued while the inline editor is open'
  await rpc('session/prompt', { sessionId: active, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: queued }] })
  await form.getByText('Your latest message changed.', { exact: false }).waitFor()
  assert.equal(await field.inputValue(), privateDraft)
  assert.ok(await submit.isDisabled())
  await form.getByRole('button', { name: 'Cancel' }).click()
  await form.waitFor({ state: 'hidden' })
  assert.equal(await action.count(), 0, 'A queued target without a sent user row must never attach to the previous message or the composer')
  assert.equal(commits.length, 4)
  blocked = true
  await row(source).click()
  await action.waitFor()
  assert.ok(await action.isDisabled())
  await page.mouse.move(0, 0)
  await action.hover({ force: true })
  await page.getByRole('tooltip').filter({ hasText: 'DSH cannot determine which work to keep for every agent in this chat.' }).waitFor()
  await action.focus()
  await page.keyboard.press('Enter')
  await action.click({ force: true })
  assert.equal(await form.count(), 0)
  assert.equal(commits.length, 4, 'An ineligible user bubble cannot open or commit a rewind')
  mixed = true
  const begin = Promise.withResolvers()
  const releaseBegin = Promise.withResolvers()
  await page.route('**/api/rewind/begin', async route => {
    begin.resolve()
    await releaseBegin.promise
    await route.fulfill({ status: 409, json: { code: 'stock-child-history', blockedChild } })
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForFunction(() => document.querySelector('.chat-rewind-action')?.getAttribute('aria-description')?.includes('planner/worker'))
  await action.click()
  await begin.promise
  assert.equal(await field.inputValue(), original)
  assert.ok(await field.evaluate(el => el === document.activeElement))
  await field.fill('Private mixed-work draft')
  assert.ok(await submit.isDisabled())
  releaseBegin.resolve()
  await form.getByRole('alert').filter({ hasText: blockedChild.name }).waitFor()
  assert.equal(await field.inputValue(), 'Private mixed-work draft')
  await field.press('Escape')
  await form.waitFor({ state: 'hidden' })
  assert.equal(commits.length, 4, 'Closing the mixed-work draft did not restart the original message')
  console.log('PASS mixed-work draft opens immediately, names the blocking subagent, and never submits on refusal')
  assert.deepEqual(errors, [])
  console.log('PASS latest user bubble, queued target without a durable user bubble, and stale open editor in the live native projection')
} finally {
  await browser.close()
}
