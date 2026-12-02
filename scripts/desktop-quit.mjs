// Electron implements Browser.close by calling its normal Quit operation.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + process.argv[2])
try {
  const session = await browser.newBrowserCDPSession()
  // Electron may disconnect its debugger before replying to the command.
  await Promise.race([
    new Promise(resolve => browser.once('disconnected', resolve)),
    session.send('Browser.close'),
  ])
} finally {
  if (browser.isConnected()) await browser.close()
}
