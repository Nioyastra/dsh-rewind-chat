import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { entry, cases, desktopPort } = JSON.parse(readFileSync(0, 'utf8'))
const browser = desktopPort ? await chromium.connectOverCDP('http://127.0.0.1:' + desktopPort)
  : await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
try {
  const context = desktopPort ? browser.contexts()[0] : await browser.newContext({ locale: 'en-US' })
  let native
  if (desktopPort) {
    const end = Date.now() + 15000
    while (!native && Date.now() < end) {
      native = context.pages().find(page => page.url().startsWith('dsh-app://app/'))
      if (!native) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(native, 'isolated Electron window')
  }
  for (const item of cases) {
    const parent = native ?? await context.newPage()
    const other = item.isolatedProfiles ? await browser.newContext({ locale: 'en-US' }) : context
    const child = native ?? await other.newPage()
    for (const page of new Set([parent, child])) {
      page.setDefaultTimeout(10000)
      if (!native) await page.goto(entry)
      await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 1200 }).catch(() => {})
      const row = page.locator('[data-row-key="session:' + item.parent + '"]')
      for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
        if (await row.isVisible()) break
        await group.click()
      }
      await row.click()
    }
    async function openChild() {
      const toggle = child.locator('[id="dsh-session-panel-toggle-' + item.parent + '"]')
      const trigger = toggle.or(child.locator('button:has([data-subagent-count])')).first()
      await trigger.waitFor()
      if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
      const panelRow = child.locator('[data-session-panel-section="subagents"]')
        .getByRole('button').filter({ hasText: 'Read a synthetic task' })
      await panelRow.or(child.getByRole('treeitem').filter({ hasText: 'reviewer' })).first().click()
    }
    await openChild()
    const transcript = child.locator('[data-conversation-session="' + item.worker + '"]')
    const marker = (region, text) => region.getByText(text, { exact: true }).first()
    await marker(transcript, item.bReport).waitFor()
    if (item.case === 'reused') await marker(transcript, item.aReport).waitFor()
    if (native) await parent.locator('[data-row-key="session:' + item.parent + '"]').click()
    const form = parent.getByRole('form', { name: /Edit your last message|编辑最后一条消息/ })
    await parent.getByRole('button', { name: /^(Rewind|回溯)$/ }).click()
    await form.getByRole('textbox').fill(item.amended)
    const response = !native && parent.waitForResponse(r => r.url().endsWith('/api/rewind/commit'))
    await form.getByRole('button', { name: /^(Send again|重新发送)$/ }).click()
    if (response) {
      const result = await response
      assert.equal(result.status(), 200, await result.text())
    }
    await marker(parent, item.answer).waitFor()
    if (native) await openChild()
    if (item.case === 'reused') {
      await marker(transcript, item.aReport).waitFor()
      await marker(transcript, item.bReport).waitFor({ state: 'hidden' })
      assert.equal((await transcript.innerText()).includes(item.bTask), false)
    } else {
      await marker(child, item.bReport).waitFor({ state: 'hidden' })
      assert.equal((await child.locator('body').innerText()).includes(item.bTask), false)
    }
    if (native) {
      console.log('PASS official Electron: A child reused during B, parent UI resubmission, reopened child keeps A and drops B')
      continue
    }
    console.log('PASS open', item.case, 'child forgets B without manual reload in',
      item.isolatedProfiles ? 'separate browser profiles' : 'two tabs of one profile')
    await child.close()
    if (other !== context) await other.close()
    await parent.close()
  }
} finally { await browser.close() }
