// @ts-check
// Loaded only into an explicitly opted-in attachment daemon.
if (process.argv[1]?.endsWith('/cliDaemon.js') && process.env.STEALTH_FIREFOX_BIDI_ENDPOINT) {
  const path = require('path');
  const { inprocess, tools } = require('playwright-core/lib/coreBundle');
  const { attachFirefox, validateEndpoint, assertSupportedVersion } = require('./firefoxBidi');
  assertSupportedVersion();
  const endpoint = validateEndpoint(process.env.STEALTH_FIREFOX_BIDI_ENDPOINT);
  const preserveDownloads = process.env.STEALTH_FIREFOX_BIDI_PRESERVE_DOWNLOADS === '1';
  delete process.env.STEALTH_FIREFOX_BIDI_PRESERVE_DOWNLOADS;
  process.env.NODE_OPTIONS = process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS || '';
  delete process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS;
  delete process.env.STEALTH_FIREFOX_BIDI_ENDPOINT;
  const attachedContexts = new WeakSet();
  const originalWait = tools.Tab.prototype.waitForTimeout;
  tools.Tab.prototype.waitForTimeout = async function(time) {
    if (!attachedContexts.has(this.page.context())) return originalWait.call(this, time);
    // CLI settling is a host delay, not a page readiness condition. A timer in
    // a background/suspended document can be throttled indefinitely. Keep the
    // same delay without changing page timers, visibility or browser settings.
    await new Promise(resolve => setTimeout(resolve, time));
  };
  const original = inprocess.playwright.chromium.connectOverCDP.bind(inprocess.playwright.chromium);
  inprocess.playwright.chromium.connectOverCDP = async (url, options) => {
    if (url !== endpoint) return original(url, options);
    const browser = await attachFirefox(endpoint, options?.artifactsDir || path.join(process.cwd(), '.playwright-cli', 'firefox-artifacts'), { preserveDownloads });
    for (const context of browser.contexts()) attachedContexts.add(context);
    return browser;
  };
}
