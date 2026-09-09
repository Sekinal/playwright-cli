// @ts-check
// Genuine Playwright BiDi attachment adapter. Upstream internals are version gated.
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('playwright-core/lib/coreBundle');

const supportedVersion = '1.61.1';
const initializations = new Set();

/** Validate a native loopback endpoint without DNS resolution or credentials.
 * @param {string} endpoint
 * @returns {string}
 */
function validateEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('Firefox BiDi requires a ws://127.0.0.1:PORT/session endpoint.'); }
  if (url.protocol !== 'ws:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.pathname !== '/session' || url.username || url.password || url.search || url.hash)
    throw new Error('Firefox BiDi endpoint must be ws://127.0.0.1:PORT/session or ws://[::1]:PORT/session, without credentials/query.');
  return url.href;
}

/** @param {string} version */
function assertSupportedVersion(version = require('playwright-core/package.json').version) {
  if (version !== supportedVersion)
    throw new Error(`Firefox BiDi attachment requires playwright-core ${supportedVersion}; found ${version}. Revalidate the adapter before upgrading.`);
}

/** Attach through real upstream Page/Browser objects, never a DOM facade.
 * @param {string} endpoint
 * @param {string} artifactsDir
 */
async function attachFirefox(endpoint, artifactsDir) {
  assertSupportedVersion();
  endpoint = validateEndpoint(endpoint);
  fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(artifactsDir).isSymbolicLink()) throw new Error('Firefox BiDi artifact directory must not be a symlink.');
  artifactsDir = fs.mkdtempSync(path.join(artifactsDir, 'firefox-bidi-'));
  const pw = core.inprocess.createInProcessPlaywright();
  const browserType = pw._connection.toImpl(pw.firefox);
  if (typeof browserType._bidiFirefox?.connectToTransport !== 'function')
    throw new Error('Pinned Playwright BiDi attachment internals are unavailable.');
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Firefox BiDi connection timed out.')), 10000); });
  const progress = { log: () => {}, race: promise => Promise.race([promise, timeout]) };
  const transport = await core.server.WebSocketTransport.connect(progress, endpoint).finally(() => clearTimeout(timer));
  let browser;
  let detachPromise;
  let sessionEstablished = false;
  const send = transport.send.bind(transport);
  transport.send = message => {
    if (message.method === 'session.new') {
      const receive = transport.onmessage;
      transport.onmessage = response => {
        if (response.id === message.id && response.type === 'success') sessionEstablished = true;
        receive(response);
      };
    }
    send(message);
  };
  const detach = () => {
    if (!detachPromise) detachPromise = performDetach();
    return detachPromise;
  };
  async function performDetach() {
    let detachTimer;
    try {
      if (sessionEstablished && browser?.isConnected()) {
        await Promise.race([
          browser._browserSession.send('session.end', {}),
          new Promise((_, reject) => { detachTimer = setTimeout(() => reject(new Error('Firefox BiDi session.end timed out; transport disconnected. Native session may require a browser restart.')), 3000); }),
        ]);
      }
    } finally {
      clearTimeout(detachTimer);
      const closeTimer = setTimeout(() => transport._ws.terminate(), 1000);
      try {
        await transport.closeAndWait();
      } finally {
        clearTimeout(closeTimer);
        core.utils.gracefullyCloseSet.delete(detach);
      }
    }
  }
  core.utils.gracefullyCloseSet.add(detach);
  const listener = { onBrowserOpen: value => { browser = value; } };
  browserType.instrumentation.addListener(listener);
  browserType.launchPersistentContext = async () => {
    if (initializations.size) throw new Error('Concurrent Firefox BiDi initialization is unsupported. Retry after the first attachment finishes.');
    initializations.add(transport);
    const attachmentTag = {};
    const contextPrototype = core.server.BrowserContext.prototype;
    const originalInitialize = contextPrototype.initialize;
    contextPrototype.initialize = function(...args) {
      if (this._browser.options.firefoxBidiAttachment === attachmentTag) {
        const originalCreate = this.doCreateNewPage;
        this.doCreateNewPage = async () => {
          this.doCreateNewPage = originalCreate;
          const { contexts } = await this._browser._browserSession.send('browsingContext.getTree', {});
          if (!contexts.length) throw new Error('Firefox BiDi attachment requires an existing tab.');
          if (!this._browser._bidiPages.has(contexts[0].context)) this._browser._onBrowsingContextCreated({ ...contexts[0], parent: null });
          return this._browser._bidiPages.get(contexts[0].context)._page;
        };
      }
      return originalInitialize.apply(this, args);
    };
    try {
      browser = await browserType._bidiFirefox.connectToTransport(transport, {
        name: 'firefox', browserType: 'firefox', isChromium: false,
        firefoxBidiAttachment: attachmentTag,
        persistent: { noDefaultViewport: true, acceptDownloads: 'accept' },
        browserProcess: { close: detach, kill: detach },
        protocolLogger: () => {}, browserLogsCollector: new core.utils.RecentLogsCollector(),
        artifactsDir, downloadsPath: artifactsDir, tracesDir: artifactsDir, originalLaunchOptions: {},
      });
    } finally {
      contextPrototype.initialize = originalInitialize;
      initializations.delete(transport);
    }
    const ownedBrowser = browser;
    const { contexts } = await browser._browserSession.send('browsingContext.getTree', {});
    const register = (info, parent = null) => {
      if (!browser._findPageForFrame(info.context)) browser._onBrowsingContextCreated({ ...info, parent });
      for (const child of info.children || []) register(child, info.context);
    };
    for (const info of contexts) register(info);
    const { realms } = await browser._browserSession.send('script.getRealms', {});
    for (const realm of realms) browser._findPageForFrame(realm.context)?._onRealmCreated(realm);
    for (const page of browser._bidiPages.values()) {
      for (const frame of page._page.frames()) {
        const state = await page._session.send('script.evaluate', { expression: 'document.readyState', target: { context: frame._id }, awaitPromise: false }).catch(error => {
          if (!/no such frame/.test(error.message)) throw error;
          return {};
        });
        if (state.result?.value === 'interactive' || state.result?.value === 'complete') page._page.frameManager.frameLifecycleEvent(frame._id, 'domcontentloaded');
        if (state.result?.value === 'complete') page._page.frameManager.frameLifecycleEvent(frame._id, 'load');
      }
    }
    await Promise.all([...browser._bidiPages.values()].map(page => page._page.waitForInitializedOrError()));
    ownedBrowser.close = detach;
    ownedBrowser._defaultContext.doClose = detach;
    return browser._defaultContext;
  };
  let initializationTimer;
  let initializationTimedOut = false;
  try {
    const context = await Promise.race([
      pw.firefox.launchPersistentContext('unused-bidi-attachment'),
      new Promise((_, reject) => {
        initializationTimer = setTimeout(() => {
          initializationTimedOut = true;
          detach().then(
            () => reject(new Error('Firefox BiDi initialization timed out.')),
            cleanupError => reject(new Error(`Firefox BiDi initialization timed out. ${cleanupError.message}`)),
          );
        }, 15000);
      }),
    ]);
    const clientBrowser = context.browser();
    if (!clientBrowser) throw new Error('Attached Firefox did not return a Playwright Browser.');
    return clientBrowser;
  } catch (error) {
    await detach();
    if (initializationTimedOut) throw new Error('Firefox BiDi initialization timed out.');
    throw error;
  } finally {
    clearTimeout(initializationTimer);
    browserType.instrumentation.removeListener(listener);
  }
}

/** Configure only this explicit invocation's daemon, preserving default provider.
 * @param {string[]} argv
 * @param {{Session: {startDaemon: Function}}} sessionModule
 * @returns {boolean}
 */
function configureFirefoxBidi(argv, sessionModule) {
  if (argv.includes('--help') || argv.includes('-h')) return false;
  const endpointArg = argv.find(arg => arg.startsWith('--firefox-bidi='));
  if (!endpointArg) return false;
  if (!argv.includes('--allow-whole-browser'))
    throw new Error('Firefox BiDi controls the whole browser. Explicit --allow-whole-browser is required.');
  if (argv.find(arg => !arg.startsWith('-')) !== 'attach')
    throw new Error('Use attach --firefox-bidi=ENDPOINT --allow-whole-browser to create an attached session.');
  if (argv.some(arg => /^--(?:config|browser|profile|persistent|cdp|endpoint|extension)(?:=|$)/.test(arg)))
    throw new Error('Firefox BiDi attachment cannot be combined with another browser/profile/config option.');
  const endpoint = validateEndpoint(endpointArg.slice('--firefox-bidi='.length));
  assertSupportedVersion();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stealth-firefox-bidi-'));
  const config = path.join(directory, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ browser: { browserName: 'firefox', cdpEndpoint: endpoint } }), { mode: 0o600 });
  const preload = require.resolve('./firefoxBidiPreload');
  const startDaemon = sessionModule.Session.startDaemon;
  sessionModule.Session.startDaemon = async function(...args) {
    const previousOptions = process.env.NODE_OPTIONS;
    const previousEndpoint = process.env.STEALTH_FIREFOX_BIDI_ENDPOINT;
    const previousRestore = process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS;
    process.env.STEALTH_FIREFOX_BIDI_ENDPOINT = endpoint;
    process.env.STEALTH_FIREFOX_BIDI_NODE_OPTIONS = previousOptions || '';
    process.env.NODE_OPTIONS = `${previousOptions || ''} --require ${JSON.stringify(preload)}`.trim();
    try {
      return await startDaemon.apply(this, args);
    } finally {
      for (const [key, value] of [['NODE_OPTIONS', previousOptions], ['STEALTH_FIREFOX_BIDI_ENDPOINT', previousEndpoint], ['STEALTH_FIREFOX_BIDI_NODE_OPTIONS', previousRestore]]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      sessionModule.Session.startDaemon = startDaemon;
    }
  };
  const filtered = argv.filter(arg => arg !== endpointArg && arg !== '--allow-whole-browser');
  filtered.push(`--config=${config}`);
  filtered.push(`--cdp=${endpoint}`);
  process.argv.splice(2, process.argv.length - 2, ...filtered);
  argv.splice(0, argv.length, ...filtered);
  process.on('exit', () => fs.rmSync(directory, { recursive: true, force: true }));
  return true;
}

module.exports = { attachFirefox, configureFirefoxBidi, validateEndpoint, assertSupportedVersion };
