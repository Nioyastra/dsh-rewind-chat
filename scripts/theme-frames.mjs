// DSH fixture and optional Playwright installation are shared with browser-test.py.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { latestSubmission } from '../lib/latest.js'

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
  // Test-only transport, backed by real synthetic DSH event IDs. This fixture never mutates history.
  const points = Object.fromEntries(Object.entries(config.events).map(([sid, events]) => [sid, latestSubmission(events)]))
  await page.evaluate(points => {
    const transport = window.__DSH_TRANSPORT__?.fetch ? window.__DSH_TRANSPORT__ : window
    const original = transport.fetch.bind(transport)
    transport.fetch = async (url, options) => {
      if (url !== 'api/rewind/latest' && url !== 'api/rewind/commit') return original(url, options)
      const payload = JSON.parse(options.body)
      if (url.endsWith('/latest')) return Response.json({ supported: true, point: points[payload.sessionId] ?? null })
      await new Promise(resolve => setTimeout(resolve, 125))
      return Response.json({ sessionId: payload.sessionId, requestId: payload.requestId })
    }
  }, points)
  await page.locator('[data-row-key="session:' + config.other + '"]').click()
  await row.click()
  await page.waitForFunction(dark => document.body.hasAttribute('data-ds-dark-theme') === dark,
    config.scheme === 'dark', { timeout: 5000 })
  const cdp = await page.context().newCDPSession(page)
  const form = page.getByRole('form', { name: /^(Edit your last message|编辑最后一条消息)$/ })
  const button = page.getByRole('button', { name: /^(Rewind|回溯)$/ })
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
      const record = { frames: 0, schemes: [], panelHeights: [], duration: [], stop: false }
      window.__rewindMeasurement = record
      const tick = () => {
        if (record.stop) return
        record.frames++
        const sel = document.querySelector('.chat-rewind-editor, [role="dialog"]')
        const theme = document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
        const scheme = theme + '/' + getComputedStyle(document.documentElement).colorScheme
        if (!record.schemes.includes(scheme)) record.schemes.push(scheme)
        if (sel) {
          const s = getComputedStyle(sel)
          record.duration.push(Number(s.opacity))
          record.panelHeights.push(Math.round(sel.getBoundingClientRect().height))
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
      const { frames, schemes, panelHeights, duration } = r
      delete window.__rewindMeasurement
      let worstOpposite = 0
      let outsideMin = 255
      let outsideMax = 0
      let leftMin = 255
      let leftMax = 0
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
        let leftSum = 0
        let leftSamples = 0
        // Sample the outside bands of the full window and ignore antialiased borders.
        for (let y = 8; y < canvas.height - 8; y += 3) {
          for (let x = 8; x < canvas.width - 8; x += 3) {
            if (x > canvas.width * .12 && x < canvas.width * .88) continue
            const i = (y * canvas.width + x) * 4
            const luma = .2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2]
            sum += luma
            if (x <= canvas.width * .12) {
              leftSum += luma
              leftSamples++
            }
            if (dark ? luma > 180 : luma < 70) opposite++
            samples++
          }
        }
        leftMin = Math.min(leftMin, leftSum / leftSamples)
        leftMax = Math.max(leftMax, leftSum / leftSamples)
        outsideMin = Math.min(outsideMin, sum / samples)
        outsideMax = Math.max(outsideMax, sum / samples)
        worstOpposite = Math.max(worstOpposite, opposite / samples)
        bitmap.close()
      }
      return { frames, screenshots: images.length, schemes, meanSidebarLumaRange: [leftMin, leftMax].map(Math.round),
        meanOuterLumaRange: [outsideMin, outsideMax].map(Math.round),
        maxOppositePercent: +(100 * worstOpposite).toFixed(1),
        panelOpacityMin: duration.length ? +Math.min(...duration).toFixed(2) : null,
        panelHeights: [...new Set(panelHeights)] }
    }, { images, dark: config.scheme === 'dark' })
    console.log(JSON.stringify({ surface: desktop ? 'Desktop' : 'Web', theme: config.scheme, name, ...stats }))
    assert.ok(stats.screenshots, name + ' has no compositor samples')
    assert.deepEqual(stats.schemes, [config.scheme + '/' + config.scheme])
    assert.ok(stats.maxOppositePercent < 50, name + ' displayed the opposite palette across most outer pixels')
    figures.push({ name, ...stats })
  }

  await button.waitFor()
  await sample('fixture-inline-open', async () => {
    await button.click()
    await form.waitFor()
  })
  assert.equal(await page.getByRole('dialog').count(), 0)
  const field = form.getByRole('textbox')
  await sample('fixture-inline-cancel', async () => {
    await field.fill('An unsent revision')
    await field.press('Escape')
    await form.waitFor({ state: 'hidden' })
  })
  await button.click()
  await field.fill('Revised synthetic message')
  await sample('fixture-inline-submit', async () => {
    await form.getByRole('button', { name: /^(Send again|重新发送)$/ }).click()
    await form.waitFor({ state: 'hidden' })
    assert.equal(await page.getByText(/Submitted. Waiting for this chat to update.|已提交，正在等待当前对话更新。/).count(), 0)
  })
  // Measure the dimmed native dialog last so its closing frames cannot be
  // attributed to a subsequent rewind interaction.
  await row.click({ button: 'right' })
  const rename = page.getByRole('menuitem', { name: /^(Rename session|Rename|重命名会话|重命名)$/ })
  await sample('native-rename-open', async () => {
    await rename.click()
    await page.getByRole('dialog').waitFor()
  })
  await page.keyboard.press('Escape')
  assert.equal(extraPages, 0, 'Rewind opened an extra window')
  assert.equal(mainNavigations, 0, 'Rewind replaced the app document')
  assert.deepEqual(errors, [])
  if (!config.measure) {
    for (const figure of figures.filter(item => item.name.startsWith('fixture-'))) {
      // The inline form reflows the chat on the right. The left sidebar remains stationary.
      const [low, high] = figure.meanSidebarLumaRange
      assert.ok(high - low <= 5, figure.name + ' repainted the stationary sidebar')
      if (figure.name.endsWith('-open')) {
        assert.equal(figure.panelOpacityMin, 1, 'The inline editor faded during opening')
        assert.equal(figure.panelHeights.length, 1, 'The inline editor jumped during opening')
      }
    }
  }
} finally {
  await browser.close()
}
