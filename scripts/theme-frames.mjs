// DSH fixture and optional Playwright installation are shared with browser-test.py.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const config = JSON.parse(readFileSync(0, 'utf8'))
const desktop = Boolean(config.port)
const browser = desktop
  ? await chromium.connectOverCDP('http://127.0.0.1:' + config.port)
  : await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
try {
  let page
  if (desktop) {
    const context = browser.contexts()[0]
    for (let i = 0; i < 160 && !page; i++) {
      page = context.pages().find(tab => tab.url().startsWith('dsh-app://app/'))
      if (!page) await new Promise(done => setTimeout(done, 100))
    }
    assert.ok(page, 'Missing isolated desktop app window')
  } else {
    // The operating-system hint deliberately disagrees with the explicit DSH setting.
    page = await browser.newPage({ locale: 'en-US', colorScheme: config.scheme === 'dark' ? 'light' : 'dark' })
    await page.goto(config.entry)
  }
  page.setDefaultTimeout(7000)
  const row = page.locator('[data-row-key="session:' + config.source + '"]')
  const notice = page.getByRole('button', { name: /^(Continue|继续)$/ })
  await notice.click({ timeout: 2000 }).catch(() => {})
  if (!await row.isVisible()) {
    for (const group of await page.locator('[data-row-key^="workspace:"][aria-expanded="false"]').all()) {
      if (await row.isVisible()) break
      await group.click()
    }
  }
  await row.click()
  await page.waitForFunction(dark => document.body.hasAttribute('data-ds-dark-theme') === dark,
    config.scheme === 'dark', { timeout: 5000 })
  const cdp = await page.context().newCDPSession(page)
  const dialog = page.getByRole('dialog', { name: /^(Rewind conversation|回退对话)$/ })
  const button = page.getByRole('button', { name: /^(Rewind conversation|回退对话)$/ })
  const editor = page.locator('[contenteditable="true"][role="textbox"]').last()
  const figures = []
  const errors = []
  let extraPages = 0
  let mainNavigations = 0
  page.context().on('page', () => extraPages++)
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) mainNavigations++ })
  page.on('pageerror', error => errors.push(error.message))

  // CDP collects compositor output, including the whole sidebar. Decode the downsized
  // PNGs after each interaction so pixel analysis does not slow the measurement.
  async function sample(name, operation) {
    const images = []
    const frame = async ({ data, sessionId }) => {
      images.push(data)
      await cdp.send('Page.screencastFrameAck', { sessionId })
    }
    cdp.on('Page.screencastFrame', frame)
    await page.evaluate(() => {
      const record = { frames: 0, schemes: [], dialogHeights: [], duration: [], stop: false }
      window.__rewindMeasurement = record
      const tick = () => {
        if (record.stop) return
        record.frames++
        const sel = document.querySelector('.chat-rewind-dialog, [role="dialog"]')
        const theme = document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
        const scheme = theme + '/' + getComputedStyle(document.documentElement).colorScheme
        if (!record.schemes.includes(scheme)) record.schemes.push(scheme)
        if (sel) {
          const s = getComputedStyle(sel)
          record.duration.push(Number(s.opacity))
          record.dialogHeights.push(Math.round(sel.getBoundingClientRect().height))
        }
        requestAnimationFrame(tick)
      }
      tick()
    })
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: 360, maxHeight: 270, everyNthFrame: 1 })
    await operation()
    await page.waitForTimeout(400)
    await cdp.send('Page.stopScreencast')
    cdp.off('Page.screencastFrame', frame)
    const stats = await page.evaluate(async ({ images, dark }) => {
      const r = window.__rewindMeasurement
      r.stop = true
      const { frames, schemes, dialogHeights, duration } = r
      delete window.__rewindMeasurement
      let worstOpposite = 0
      let outsideMin = 255
      let outsideMax = 0
      for (const image of images) {
        const buffer = Uint8Array.from(atob(image), c => c.charCodeAt(0))
        const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/png' }))
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d')
        ctx.drawImage(bitmap, 0, 0)
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let opposite = 0
        let samples = 0
        let sum = 0
        // Restrict this region to the outer bands, safely outside the 460px modal
        // on the real host's desktop viewport. Ignore border antialiasing.
        for (let y = 8; y < canvas.height - 8; y += 3) {
          for (let x = 8; x < canvas.width - 8; x += 3) {
            if (x > canvas.width * .12 && x < canvas.width * .88) continue
            const i = (y * canvas.width + x) * 4
            const luma = .2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2]
            sum += luma
            if (dark ? luma > 180 : luma < 70) opposite++
            samples++
          }
        }
        outsideMin = Math.min(outsideMin, sum / samples)
        outsideMax = Math.max(outsideMax, sum / samples)
        worstOpposite = Math.max(worstOpposite, opposite / samples)
        bitmap.close()
      }
      return { frames, screenshots: images.length, schemes, meanOuterLumaRange: [outsideMin, outsideMax].map(Math.round),
        maxOppositePercent: +(100 * worstOpposite).toFixed(1),
        modalOpacityMin: duration.length ? +Math.min(...duration).toFixed(2) : null,
        dialogHeights: [...new Set(dialogHeights)] }
    }, { images, dark: config.scheme === 'dark' })
    console.log(JSON.stringify({ surface: desktop ? 'Desktop' : 'Web', theme: config.scheme, name, ...stats }))
    assert.ok(stats.screenshots, name + ' has no compositor samples')
    assert.deepEqual(stats.schemes, [config.scheme + '/' + config.scheme])
    assert.ok(stats.maxOppositePercent < 50, name + ' displayed the opposite palette across most outer pixels')
    figures.push({ name, ...stats })
  }

  await row.click({ button: 'right' })
  const rename = page.getByRole('menuitem', { name: /^(Rename session|Rename|重命名会话|重命名)$/ })
  await sample('native-rename-open', async () => {
    await rename.click()
    await page.getByRole('dialog').waitFor()
  })
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window)
    window.__rewindListReads = 0
    window.fetch = async (input, init) => {
      if (typeof input === 'string' && new URL(input, location.href).pathname.endsWith('/api/rewind/list')) {
        window.__rewindListReads++
        await new Promise(done => setTimeout(done, 250))
      }
      return fetch(input, init)
    }
  })

  for (const [action, archive] of [['edit', false], ['rewind', false], ['edit', true], ['rewind', true]]) {
    if (action === 'rewind' && archive) await page.locator('[data-row-key="session:' + config.other + '"]').click()
    const label = action + (archive ? '-archive' : '-keep')
    await sample(label + '-open', async () => {
      await button.click()
      await dialog.getByRole('combobox').waitFor()
    })
    const select = dialog.getByRole('combobox')
    await sample(label + '-select', async () => {
      await select.focus()
      await page.keyboard.press('Space')
      await page.waitForTimeout(180)
      await page.keyboard.press('Home')
      await page.keyboard.press('Enter')
    })
    await select.selectOption({ index: 1 })
    await dialog.getByRole('checkbox').setChecked(archive)
    await sample(label + '-confirm', async () => {
      await dialog.getByRole('button', { name: action === 'edit' ? /^(Edit|编辑)$/ : /^(Rewind only|仅回退)$/ }).click()
      await dialog.waitFor({ state: 'hidden' })
      await editor.waitFor()
    })
    if (label === 'edit-keep') {
      await sample('new-composer-running', async () => {
        await editor.fill('theme-verification-running')
        await page.getByRole('button', { name: /^(Send message|发送消息|发送)$/ }).click()
        await page.getByRole('button', { name: /^(Stop|Stop generating|Stop response|停止|停止生成|停止响应)$/ }).first().waitFor({ timeout: 3000 })
      })
    }
    if (!archive) await sample(label + '-native-switch', () => row.click())
  }
  assert.equal(await page.evaluate(() => window.__rewindListReads), 4)
  assert.equal(extraPages, 0, 'Rewind opened an extra window')
  assert.equal(mainNavigations, 0, 'Rewind replaced the app document')
  assert.deepEqual(errors, [])
  if (!config.measure) {
    for (const figure of figures.filter(item => /-(open|confirm)$/.test(item.name) && !item.name.startsWith('native'))) {
      const [low, high] = figure.meanOuterLumaRange
      assert.ok(high - low <= 5, figure.name + ' repainted the outer window')
      if (figure.name.endsWith('-open')) {
        assert.equal(figure.modalOpacityMin, 1, 'Rewind dialog briefly exposes the content below it')
        assert.equal(figure.dialogHeights.length, 1, 'Rewind dialog jumps when the message list arrives')
      }
    }
  }
} finally {
  await browser.close()
}
