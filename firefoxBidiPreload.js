// @ts-check
// Loaded only into an explicitly opted-in attachment daemon.
if (process.argv[1]?.endsWith('/cliDaemon.js') && process.env.STEALTH_FIREFOX_BIDI_ENDPOINT) {
  const path = require('path');
  const { inprocess } = require('playwright-core/lib/coreBundle');
  const { attachFirefox, validateEndpoint, assertSupportedVersion } = require('./firefoxBidi');
  assertSupportedVersion();
  const endpoint = validateEndpoint(process.env.STEALTH_FIREFOX_BIDI_ENDPOINT);
  process.env.NODE_OPTIONS = process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS || '';
  delete process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS;
  delete process.env.STEALTH_FIREFOX_BIDI_ENDPOINT;
  const original = inprocess.playwright.chromium.connectOverCDP.bind(inprocess.playwright.chromium);
  inprocess.playwright.chromium.connectOverCDP = async (url, options) => {
    if (url !== endpoint) return original(url, options);
    return attachFirefox(endpoint, options?.artifactsDir || path.join(process.cwd(), '.playwright-cli', 'firefox-artifacts'));
  };
}
