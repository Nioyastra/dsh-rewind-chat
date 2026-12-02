// Install through the same desktop controls that accept the marketplace tarball.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const [port, tarball] = process.argv.slice(2)
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port)
let page
try {
  for (let i = 0; i < 300 && !page; i++) {
    page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('dsh-app://app/'))
    if (!page) await delay(100)
  }
  assert.ok(page, 'Expected the isolated DSH Desktop window')
  page.setDefaultTimeout(20000)
  await page.getByRole('button', { name: /^(Continue|继续)$/ }).click({ timeout: 2000 }).catch(() => {})
  await page.getByRole('button', { name: /^(Plugins|插件)$/ }).click()
  await page.getByRole('button', { name: /^(Add plugin|添加插件)$/i }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: /^(Package name or address|包名或地址)$/i }).fill(tarball)
  await dialog.getByRole('button', { name: /^(Install|安装)$/ }).click()
  await dialog.locator('[data-install-phase="done"], [data-install-phase="failed"], [role="alert"]').first().waitFor({ timeout: 65000 })
  assert.ok(await dialog.locator('[data-install-phase="done"]').count(), await dialog.innerText())
  const enable = dialog.getByRole('button', { name: /^(Enable now|立即启用)$/i })
  if (await enable.isVisible()) await enable.click()
  else await dialog.getByRole('button', { name: /^(Done|完成)$/ }).click()
  // DSH closes this wizard only after its asynchronous activation finishes.
  await page.locator('[data-install-phase="done"]').waitFor({ state: 'hidden' })
  console.log('PASS installed and enabled the candidate from Plugins → Add plugin in DSH Desktop')
} catch (error) {
  if (page) console.error((await page.locator('body').innerText()).slice(-1800))
  throw error
} finally {
  await browser.close()
}
