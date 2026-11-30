/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

// @ts-check

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const providerEnvName = 'PLAYWRIGHT_CLI_BROWSER_PROVIDER';
const activeProviderEnvName = 'PLAYWRIGHT_CLI_ACTIVE_BROWSER_PROVIDER';
const configEnvName = 'PLAYWRIGHT_MCP_CONFIG';
const channelEnvName = 'PLAYWRIGHT_CLI_PATCHRIGHT_CHANNEL';
const executablePathEnvName = 'PLAYWRIGHT_CLI_PATCHRIGHT_EXECUTABLE_PATH';

/**
 * Default Chromium CLI flags that Patchright/Playwright injects in headless
 * mode. Stripping `--headless` and passing `--headless=new` guarantees Chrome's
 * full new-headless mode instead of legacy headless / headless_shell; stripping
 * `--hide-scrollbars` and `--mute-audio` avoids headless-only layout/media
 * fingerprints while keeping `--blink-settings=primaryHoverType=2,...` so
 * `(hover: hover)` and `(pointer: fine)` still match a desktop browser.
 */
const HEADLESS_IGNORE_DEFAULT_ARGS = ['--headless', '--hide-scrollbars', '--mute-audio'];

/**
 * @param {{
 *   argv?: string[],
 *   command?: string,
 *   env?: NodeJS.ProcessEnv,
 *   sessionModule: { Session?: { startDaemon?: Function } },
 *   activateProvider?: typeof activateProvider,
 * }} options
 */
async function configureBrowserProvider(options) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const command = options.command ?? firstCommand(argv);
  const state = createProviderState(command, argv, env);
  if (!state.enabled)
    return { enabled: false };

  const sessionClass = options.sessionModule.Session;
  if (!sessionClass || typeof sessionClass.startDaemon !== 'function')
    throw new Error('Unable to configure Patchright: Session.startDaemon was not found.');
  const originalStartDaemon = /** @type {typeof sessionClass.startDaemon & { __patchrightProvider?: boolean }} */ (sessionClass.startDaemon);
  if (originalStartDaemon.__patchrightProvider)
    return { enabled: true };

  await (options.activateProvider ?? activateProvider)(state, env);
  sessionClass.startDaemon = async function(/** @type {any[]} */ ...args) {
    // An explicit generated config prevents the default-path config from
    // overriding the Patchright browser settings in the daemon (issue #37).
    const cliArgs = args[1];
    if (cliArgs && !cliArgs.config)
      cliArgs.config = env[configEnvName];
    return await originalStartDaemon.apply(this, args);
  };
  const taggedDaemon = /** @type {typeof sessionClass.startDaemon & { __patchrightProvider?: boolean }} */ (sessionClass.startDaemon);
  taggedDaemon.__patchrightProvider = true;
  return { enabled: true };
}

/**
 * @param {string | undefined} command
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {{
 *   enabled: boolean,
 *   configDir?: string,
 *   headed?: boolean,
 *   hostResolverRules?: string | undefined,
 *   dnsServers?: string | undefined,
 * }}
 */
function createProviderState(command, argv, env) {
  const providerOverride = env[providerEnvName];
  if (command !== 'open')
    return { enabled: false };
  if (!providerOverride && hasExplicitBrowserConfig(argv, env))
    return { enabled: false };
  resolveProvider(providerOverride);
  return {
    enabled: true,
    configDir: createConfigDir(),
    headed: hasFlag(argv, 'headed'),
    hostResolverRules: flagValue(argv, 'host-resolver-rules'),
    dnsServers: flagValue(argv, 'dns-servers'),
  };
}

/**
 * Extract the value of a `--flag=value` or `--flag value` argument.
 * @param {string[]} argv
 * @param {string} flag
 * @returns {string | undefined}
 */
function flagValue(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${flag}`)
      return argv[i + 1];
    if (argv[i].startsWith(`--${flag}=`))
      return argv[i].slice(`--${flag}=`.length);
  }
  return undefined;
}

/**
 * Generated provider configs are scratch state for a single run, and they embed
 * the resolved launch options. Remove the directory on exit instead of leaving
 * one behind per invocation.
 */
function createConfigDir() {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-cli-browser-'));
  process.once('exit', () => {
    try {
      fs.rmSync(configDir, { recursive: true, force: true });
    } catch {
    }
  });
  return configDir;
}

/**
 * @param {string | undefined} providerOverride
 */
function resolveProvider(providerOverride) {
  if (!providerOverride || providerOverride === 'auto' || providerOverride === 'patchright')
    return 'patchright';
  throw new Error(`Unsupported browser provider '${providerOverride}': other providers were removed. Expected patchright.`);
}

/**
 * @param {ReturnType<typeof createProviderState>} state
 * @param {NodeJS.ProcessEnv} env
 */
async function activateProvider(state, env) {
  delete env.PLAYWRIGHT_MCP_BROWSER;
  delete env.PLAYWRIGHT_MCP_EXECUTABLE_PATH;
  const config = patchrightBrowserConfig(state, env);
  const configPath = path.join(state.configDir ?? createConfigDir(), 'patchright.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  env[activeProviderEnvName] = 'patchright';
  env[configEnvName] = configPath;
}

/**
 * Choose a full Chromium channel so headless mode never falls back to the
 * stripped `chromium-headless-shell` binary (which leaks `HeadlessChrome` in
 * `Sec-CH-UA` / `navigator.userAgentData.brands`, zero plugins, and missing
 * `window.chrome`). Prefers installed Google Chrome when available, otherwise
 * uses Chrome for Testing (`chrome-for-testing`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolvePatchrightChannel(env = process.env) {
  const override = env[channelEnvName]?.trim();
  if (override)
    return override;
  try {
    const { registry } = require('patchright-core/lib/coreBundle');
    const chromePath = registry.findExecutable('chrome')?.executablePath();
    if (chromePath && fs.existsSync(chromePath))
      return 'chrome';
  } catch {
  }
  return 'chrome-for-testing';
}

/**
 * Build Patchright launchOptions and a non-Headless Chrome User-Agent.
 *
 * In headless mode, overrides Patchright/Playwright's default headless CLI
 * flags (`--headless`, `--hide-scrollbars`, `--mute-audio`) with
 * `--headless=new` on a full Chrome / Chrome for Testing channel. The clean UA
 * is supplied via `contextOptions.userAgent` (rather than `--user-agent`, which
 * empties `navigator.userAgentData.getHighEntropyValues(['fullVersionList'])`).
 *
 * @param {{
 *   headed?: boolean,
 *   hostResolverRules?: string | undefined,
 *   dnsServers?: string | undefined,
 * } | undefined} state
 * @param {NodeJS.ProcessEnv} [env]
 */
function patchrightLaunchConfig(state, env = process.env) {
  const executablePathOverride = env[executablePathEnvName]?.trim();
  /** @type {Record<string, any>} */
  const launchOptions = {};
  if (executablePathOverride)
    launchOptions.executablePath = executablePathOverride;
  else
    launchOptions.channel = resolvePatchrightChannel(env);

  const args = [];
  if (!state?.headed) {
    launchOptions.ignoreDefaultArgs = [...HEADLESS_IGNORE_DEFAULT_ARGS];
    args.push('--headless=new');
  }
  args.push(...dnsLaunchArgs(state));
  if (args.length)
    launchOptions.args = args;

  const majorVersion = getChromeMajorVersion(launchOptions.channel, launchOptions.executablePath);
  return { launchOptions, userAgent: chromeUserAgent(majorVersion) };
}

/**
 * @param {ReturnType<typeof createProviderState>} state
 * @param {NodeJS.ProcessEnv} env
 */
function patchrightBrowserConfig(state, env) {
  const { launchOptions, userAgent } = patchrightLaunchConfig(state, env);
  return mergeDefaultPathConfig({
    browser: {
      browserName: 'chromium',
      launchOptions,
      contextOptions: { userAgent },
    },
  });
}

/**
 * Preserve default-path settings while keeping the provider's browser identity.
 * @param {Record<string, any>} config
 */
function mergeDefaultPathConfig(config) {
  const defaultPath = path.join(process.cwd(), '.playwright', 'cli.config.json');
  if (!fs.existsSync(defaultPath)) return config;
  let user;
  try {
    user = JSON.parse(fs.readFileSync(defaultPath, 'utf8'));
  } catch {
    throw new Error(`Unable to parse ${defaultPath}: expected valid JSON.`);
  }
  if (!user || typeof user !== 'object' || Array.isArray(user))
    throw new Error(`Invalid ${defaultPath}: expected a config object.`);
  const userLaunch = { ...user.browser?.launchOptions };
  for (const key of ['executablePath', 'args', 'channel', 'ignoreDefaultArgs'])
    delete userLaunch[key];
  writeProviderNotice(process.stderr, `Merged ${path.relative(process.cwd(), defaultPath)} into the Patchright config.`);
  return {
    ...user,
    ...config,
    browser: {
      ...user.browser,
      ...config.browser,
      launchOptions: { ...userLaunch, ...config.browser.launchOptions },
      contextOptions: { ...user.browser?.contextOptions, ...config.browser.contextOptions },
    },
  };
}

/**
 * @param {string[]} argv
 */
function firstCommand(argv) {
  return argv.find(arg => !arg.startsWith('-'));
}

/**
 * Decide whether the user explicitly configured a browser for this invocation.
 * Only real invocation-level intent (--browser, --config, PLAYWRIGHT_MCP_CONFIG)
 * skips the stealth providers. Ambient upstream environment variables such as
 * PLAYWRIGHT_MCP_BROWSER are set system-wide for other tools (e.g. playwright
 * MCP) and previously silenced provider selection entirely, launching a stock
 * headless Chromium whose UA leaks "HeadlessChrome" (issue #28). When our
 * providers activate they delete those ambient variables, so honoring them is
 * no longer needed for correctness.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 */
function hasExplicitBrowserConfig(argv, env) {
  if (env[configEnvName])
    return true;
  return hasFlag(argv, 'config') || hasFlag(argv, 'browser');
}

/**
 * @param {string[]} argv
 * @param {string} flag
 */
function hasFlag(argv, flag) {
  return argv.some(arg => arg === `--${flag}` || arg.startsWith(`--${flag}=`));
}

/**
 * @param {NodeJS.WriteStream} stderr
 * @param {string} message
 */
function writeProviderNotice(stderr, message) {
  stderr.write(`[playwright-cli] ${message}\n`);
}

/**
 * Build a platform-appropriate Chrome User-Agent string without the "Headless"
 * marker that anti-bot systems key on. Even full Chrome with `--headless=new`
 * still includes "HeadlessChrome/" in its default User-Agent, so we set an
 * explicit non-headless UA via `contextOptions.userAgent`.
 *
 * @param {string} majorVersion - Chrome major version (e.g. "149")
 * @param {string} [platform] - effective platform, or the host OS
 * @returns {string}
 */
function chromeUserAgent(majorVersion, platform = /** @type {string} */ (process.platform)) {
  // Derive the UA platform from the effective platform (`windows`/`macos`/
  // `linux` or Node `win32`/`darwin`/`linux` spellings) so UA and
  // navigator.userAgentData.platform agree (issue #56).
  let platformToken;
  if (platform === 'win32' || platform === 'windows')
    platformToken = 'Windows NT 10.0; Win64; x64';
  else if (platform === 'darwin' || platform === 'macos')
    platformToken = 'Macintosh; Intel Mac OS X 10_15_7';
  else
    platformToken = 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`;
}

/**
 * Extract the Chrome major version from the target browser binary, falling back
 * to the Chromium version pinned by `patchright-core/browsers.json`.
 *
 * @param {string | undefined} channel
 * @param {string | undefined} executablePath
 * @returns {string}
 */
function getChromeMajorVersion(channel, executablePath) {
  try {
    let exe = executablePath;
    if (!exe && channel) {
      const { registry } = require('patchright-core/lib/coreBundle');
      const registryName = channel === 'chrome-for-testing' ? 'chromium' : channel;
      exe = registry.findExecutable(registryName)?.executablePath();
    }
    if (exe && fs.existsSync(exe)) {
      if (process.platform === 'win32') {
        const entries = fs.readdirSync(path.dirname(exe));
        const versionDir = entries.find(entry => /^\d+\.\d+\.\d+\.\d+$/.test(entry));
        if (versionDir)
          return versionDir.split('.')[0];
      } else {
        const output = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 });
        const match = output.match(/(?:Chrome(?: for Testing)?|Chromium)[/ ](\d+)\./);
        if (match)
          return match[1];
      }
    }
  } catch {
  }
  try {
    const browsersJsonPath = path.join(path.dirname(require.resolve('patchright-core/package.json')), 'browsers.json');
    const browsersJson = JSON.parse(fs.readFileSync(browsersJsonPath, 'utf8'));
    const chromium = browsersJson.browsers?.find((/** @type {any} */ entry) => entry.name === 'chromium');
    if (typeof chromium?.browserVersion === 'string')
      return chromium.browserVersion.split('.')[0];
  } catch {
  }
  return '149';
}

/**
 * Build Chromium launch args for DNS override flags. `--host-resolver-rules`
 * pins hostname→IP resolution (e.g. `MAP example.com 1.2.3.4`). There is no
 * stable Chromium flag for custom DNS servers; `--dns-servers` is accepted for
 * API compatibility but maps to `--host-resolver-rules` with an explicit
 * MAP rule.
 *
 * @param {{ hostResolverRules?: string | undefined } | undefined} state
 * @returns {string[]}
 */
function dnsLaunchArgs(state) {
  if (state?.hostResolverRules)
    return [`--host-resolver-rules=${state.hostResolverRules}`];
  return [];
}

/**
 * @param {string} provider
 * @param {(packageName: string) => string} [installedVersion]
 */
function providerVersion(provider, installedVersion = installedProviderVersion) {
  const packageName = provider === 'patchright' ? 'patchright-core' : provider;
  return installedVersion(packageName);
}

/**
 * @param {string} packageName
 */
function installedProviderVersion(packageName) {
  for (const directory of require.resolve.paths(packageName) ?? []) {
    const manifest = path.join(directory, packageName, 'package.json');
    if (!fs.existsSync(manifest))
      continue;
    const installed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (installed.name !== packageName || typeof installed.version !== 'string')
      throw new Error(`Invalid installed package manifest for '${packageName}'.`);
    return installed.version;
  }
  throw new Error(`Browser provider package '${packageName}' is not installed.`);
}

module.exports = {
  HEADLESS_IGNORE_DEFAULT_ARGS,
  configureBrowserProvider,
  chromeUserAgent,
  createProviderState,
  resolveProvider,
  resolvePatchrightChannel,
  patchrightLaunchConfig,
  hasExplicitBrowserConfig,
  providerVersion,
};
